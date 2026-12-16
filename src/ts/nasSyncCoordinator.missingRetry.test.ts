// Coordinator lifecycle on fake timers with the REAL save-settled store and the real hold/busy stores. Non-interrupting contract:
// publish/pull in the background (even while generating), snapshot only when settled and not generating, apply ONLY in a safe window
// opened by a lifecycle event (startup / foreground / chat open / manual) whose interaction epoch is captured at the event and voided
// by any later pointer/keyboard/input; timer, save, send and reconnect cycles never apply. Received work waits durably and is applied
// when the chat is (re)opened — also when that event arrives while a cycle is running (kept with its own epoch, never renewed).
import { beforeEach, afterEach, test, expect, vi } from 'vitest'
import { get, writable } from 'svelte/store'
import { readFileSync } from 'node:fs'
const f = vi.hoisted(() => ({ unavailable: vi.fn(() => false), activity: vi.fn(() => false), addLog: vi.fn(), clearMissingMedia: vi.fn(async (_id: string, _signal?: AbortSignal) => ({ cleared: true })), alert: { type: 'none' }, chat: 'card/chat', selected: null as any }))
vi.mock('./log', () => ({ addLog: f.addLog }))
vi.mock('./transfer-sync/playTransfer', () => ({ transferUnavailable: () => f.unavailable() }))
vi.mock('./transfer-sync/nasSync', () => ({ activityBlocksSync: () => f.activity(), retrySyncApply: vi.fn(), applySync: vi.fn(), pullSync: vi.fn(), publishSync: vi.fn(), snapshotSync: vi.fn(), syncStatus: vi.fn(), clearMissingSyncMedia: f.clearMissingMedia, reportSyncNetwork: vi.fn(async () => {}), pendingRootsSync: vi.fn(), releaseSyncPlan: vi.fn(), activeChatSignature: () => f.chat }))
vi.mock('./platform', () => ({ isNodeServer: true }))
vi.mock('./stores.svelte', () => { const selectedCharID = writable(0); f.selected = selectedCharID; return { alertStore: writable(f.alert), selectedCharID } })
import { createSyncCoordinator, DEFAULT_CADENCE } from './nasSyncCoordinator'
import { missingMediaRetryFromStorage, MISSING_MEDIA_RETRY_KEY } from './transfer-sync/nasSyncCoordinator'
import { canonicalSaveSettled, transferBusy, transferStatus, syncSaveHold } from './transferState'

/** The real apply's admission contract, modelled on the stores: hold+busy are set at arm and released on a pre-arm abort/failure; once
 *  "armed" they are released only by its own verdict (never by the coordinator). `guard.interacted()` is consulted like the product does. */
function applyModel(calls: string[], behaviour: { hang?: boolean; armed?: boolean; result?: any; touchesActiveChat?: boolean } = {}, guards: any[] = []) {
    return vi.fn(async (_auto: boolean, signal?: AbortSignal, guard?: any) => {
        calls.push('apply'); guards.push(guard)
        guard?.planReady?.()
        if (behaviour.hang) {
            try { await new Promise<void>((_resolve, reject) => { if (signal?.aborted) return reject(signal.reason); signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted'))) }) }
            catch (error) {
                if (behaviour.armed) { transferBusy.set(true); syncSaveHold.set(true); return { state: 'finish-pending' } } // armed: keeps its hold; settles through finish/recovery
                throw error // the product apply's pre-arm failure path: nothing was held
            }
        }
        if (guard?.interacted()) return { state: 'deferred', deferred: ['activity'] } // the product releases the plan when the user interacted
        if (behaviour.touchesActiveChat && guard && !['startup', 'reopen', 'manual'].includes(guard.window)) return { state: 'deferred-active-chat' }
        transferBusy.set(true); syncSaveHold.set(true); syncSaveHold.set(false); transferBusy.set(false) // the armed stage, instantaneous here
        return behaviour.result ?? { state: 'applied' }
    })
}
const STATUS = () => ({ enabled: true, role: 'authority', vault: { origin: null, missing: false } })
function harness(overrides: any = {}) {
    const calls: string[] = [], guards: any[] = []
    const step = (name: string, value: () => any, delay = () => 0) => vi.fn(async (signal?: AbortSignal) => { calls.push(name); const d = delay(); if (d) await new Promise(r => setTimeout(r, d)); if (signal?.aborted) throw signal.reason; return value() })
    let pending = 0
    const io = { status: step('status', STATUS), snapshot: step('snapshot', () => ({ committed: null })), publish: step('publish', () => ({ stored: [], failed: [] })), pull: step('pull', () => ({ admitted: [] })), pendingRoots: step('preview', () => ({ roots: Array.from({ length: pending }, (_, i) => ({ domain: 'play', type: 'chat', root: 'r' + i })), plan: null })), apply: applyModel(calls, {}, guards) }
    let visible = true, online = true, interactions = 0
    const c = createSyncCoordinator({ ...io, visible: () => visible, online: () => online, supported: () => true, interactions: () => interactions, ...overrides })
    return { c, calls, guards, io, step, setVisible: (v: boolean) => { visible = v }, setOnline: (v: boolean) => { online = v }, interact: () => { interactions += 1 }, setPending: (n: number) => { pending = n } }
}
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
beforeEach(() => { vi.useFakeTimers(); f.clearMissingMedia.mockReset(); canonicalSaveSettled.set(0); transferBusy.set(false); syncSaveHold.set(false); f.unavailable.mockReturnValue(false); f.activity.mockReturnValue(false); f.alert.type = 'none'; f.chat = 'card/chat'; f.selected.set(0) })
afterEach(() => { vi.useRealTimers() })

// 2026-12-06 perf candidate: missingMediaRetryMs (default off). Copied harness above is the one of nasSyncCoordinator.test.ts.
const missing = () => Object.assign(new Error('빠진 그림'), { code: 'SNAPSHOT_MISSING', detail: { missingFiles: 1, logged: true } })
async function runFor(h: ReturnType<typeof harness>, ms: number) { for (let t = 0; t < ms; t += 5_000) { await vi.advanceTimersByTimeAsync(5_000); await flush() } }

test('default (no option): a missing picture is retried on the 5 s..5 min backoff, as before', async () => {
    const h = harness({ cadence: DEFAULT_CADENCE }); await h.c.start(); await flush()
    h.io.snapshot.mockImplementation(async () => { throw missing() })
    h.io.snapshot.mockClear()
    expect(await h.c.retryNow()).toBe('missing-media')
    await runFor(h, 30 * 60_000)
    // 5 s, 15 s, 60 s, then every 300 s for ~30 min: well over 5 automatic snapshots
    expect(h.io.snapshot.mock.calls.length).toBeGreaterThanOrEqual(6)
    h.c.stop()
})

test('missingMediaRetryMs: the automatic retry after a missing picture waits that long', async () => {
    const h = harness({ cadence: DEFAULT_CADENCE, missingMediaRetryMs: 60 * 60_000 }); await h.c.start(); await flush()
    h.io.snapshot.mockImplementation(async () => { throw missing() })
    h.io.snapshot.mockClear()
    expect(await h.c.retryNow()).toBe('missing-media')
    expect(h.c.state.nextAt - Date.now()).toBeGreaterThanOrEqual(60 * 60_000 - 1)
    await runFor(h, 30 * 60_000)
    expect(h.io.snapshot).toHaveBeenCalledTimes(1) // only the manual one
    await runFor(h, 35 * 60_000)
    expect(h.io.snapshot.mock.calls.length).toBe(2) // the hourly retry
    h.c.stop()
})

test('missingMediaRetryMs does not touch other failures (offline/network keeps the short backoff)', async () => {
    const h = harness({ cadence: DEFAULT_CADENCE, missingMediaRetryMs: 60 * 60_000 }); await h.c.start(); await flush()
    h.io.snapshot.mockImplementation(async () => { throw Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' }) })
    h.io.snapshot.mockClear()
    expect(await h.c.retryNow()).toBe('offline')
    expect(h.c.state.nextAt - Date.now()).toBeLessThanOrEqual(5_000)
    h.c.stop()
})

test('manual retry still runs immediately with the option on', async () => {
    const h = harness({ cadence: DEFAULT_CADENCE, missingMediaRetryMs: 60 * 60_000 }); await h.c.start(); await flush()
    h.io.snapshot.mockImplementation(async () => { throw missing() })
    h.io.snapshot.mockClear()
    expect(await h.c.retryNow()).toBe('missing-media')
    expect(await h.c.retryNow()).toBe('missing-media')
    expect(h.io.snapshot).toHaveBeenCalledTimes(2)
    h.c.stop()
})

test('missingMediaRetryFromStorage reads only a sane device-local value', () => {
    const store = (v: string | null) => ({ getItem: (k: string) => (k === MISSING_MEDIA_RETRY_KEY ? v : null) })
    expect(missingMediaRetryFromStorage(store(null))).toBeUndefined()
    expect(missingMediaRetryFromStorage(store('abc'))).toBeUndefined()
    expect(missingMediaRetryFromStorage(store('1000'))).toBeUndefined()
    expect(missingMediaRetryFromStorage(store(String(25 * 60 * 60_000)))).toBeUndefined()
    expect(missingMediaRetryFromStorage(store('3600000'))).toBe(3_600_000)
    expect(missingMediaRetryFromStorage(undefined)).toBeUndefined()
})
