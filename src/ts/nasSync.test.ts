import { beforeEach, test, expect, vi } from 'vitest'
import { get, writable } from 'svelte/store'
const f = vi.hoisted(() => ({ db: {} as any, request: vi.fn(), save: vi.fn(), unavailable: vi.fn(), confirm: vi.fn(), order: vi.fn(), storage: { syncTransaction: undefined as string | undefined, fetchRawChatContent: vi.fn() }, tracked: null as any, hydrate: undefined as any, recoveryWrite: vi.fn(), normalize: undefined as any }))
vi.mock('./globalApi.svelte', () => ({ forageStorage: { Init: async () => {}, realStorage: Object.assign(f.storage, { syncRequest: (...args: any[]) => f.request(...args) }) }, requestImmediateSave: (...args: any[]) => f.save(...args), checkCharOrder: () => f.order(), pendingTrackedChanges: () => f.tracked }))
vi.mock('./storage/database.svelte', () => ({ getDatabase: () => f.db, normalizeChat: (chat: any) => f.normalize ? f.normalize(chat) : chat }))
vi.mock('./storage/chatStorage', () => ({ ensureChatHydrated: async (chats: any[], index: number, id: string) => f.hydrate ? f.hydrate(chats, index, id) : chats[index] }))
vi.mock('./storage/syncRecoveryWriter', () => ({ writePartialSyncResume: (...args: any[]) => f.recoveryWrite(...args) }))
vi.mock('./alert', () => ({ alertConfirm: (...args: any[]) => f.confirm(...args) }))
vi.mock('./transfer-sync/playTransfer', () => ({ transferUnavailable: () => f.unavailable() }))
vi.mock('./stores.svelte', () => ({ selectedCharID: writable(0) }))
vi.mock('./polyfill', async () => { const rfdc = (await import('rfdc')).default({ circles: true }); return { safeStructuredClone: (v: any) => { try { return structuredClone(v) } catch { return rfdc(v) } } } })
import { applySync, retrySyncApply, recoverSync, restoreOpenDeletion, acceptOpenDeletion } from './nasSync'
import { selectedCharID } from './stores.svelte'
import { transferBusy, transferStatus, syncSaveHold, syncBusyOwned, syncApplyRecovery } from './transferState'
const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
const chatA = () => ({ id: 'A', name: 'A', message: [{ role: 'char', data: 'a' }], scriptstate: { n: 1 } }), chatB = () => ({ id: 'B', name: 'B', message: [{ role: 'char', data: 'b' }] })
function basePlan(overrides: any = {}) {
    return { transaction: 'tx', phase: 'prepared', settings: { aiModel: 'remote-model' }, pluginEnabled: { plug: false }, modules: [{ id: 'mod', name: '원격 모듈' }], plugins: [{ name: 'plug', script: '', realArg: {}, enabled: false }],
        characters: [{ chaId: 'card', fields: { chaId: 'card', name: '원격 이름', desc: '원격 설명' }, chatIds: ['B', 'A'] }], newCharacters: [], chats: [{ characterId: 'card', chat: { ...chatA(), message: [{ role: 'char', data: 'a' }, { role: 'user', data: '원격 추가' }] }, update: true, root: 'A', head: 'h' }], deletions: [], pending: [], ...overrides }
}
/** Faithful stand-in for Svelte $state: a Proxy tree, which structuredClone rejects with DataCloneError exactly like rune state. */
const stateLike = <T>(value: T): T => (value && typeof value === 'object') ? new Proxy(Array.isArray(value) ? (value as any).map(stateLike) : Object.fromEntries(Object.entries(value as any).map(([k, v]) => [k, stateLike(v)])), {}) as T : value
const liveDb = () => stateLike({ aiModel: 'local-model', textAreaSize: 7, modules: [{ id: 'local-mod', name: '로컬 모듈' }], plugins: [{ name: 'plug', script: '', realArg: {}, enabled: true }], characters: [{ chaId: 'card', name: '로컬 이름', desc: '로컬 설명', chatPage: 1, viewScreen: 'x', chats: [chatA(), chatB()] }] })
beforeEach(() => {
    f.db = liveDb()
    expect(() => structuredClone(f.db.characters[0].chats[0])).toThrow() // the fixture really behaves like proxied app state
    f.request.mockReset(); f.save.mockReset(); f.save.mockResolvedValue(undefined); f.unavailable.mockReturnValue(false); f.confirm.mockReset(); f.order.mockReset(); f.storage.syncTransaction = undefined; f.storage.fetchRawChatContent.mockReset()
    selectedCharID.set(0); transferBusy.set(false); syncSaveHold.set(false); f.tracked = null; f.hydrate = undefined; f.normalize = undefined; f.recoveryWrite.mockReset(); f.recoveryWrite.mockResolvedValue(undefined)
})
const EMPTY_TRACKED = { character: [] as string[], chat: [] as [string, string][], root: false, botPreset: false, modules: false, plugins: false, pluginCustomStorage: false }
const script = (handlers: Record<string, (init?: RequestInit) => Response | Promise<Response>>) => f.request.mockImplementation(async (path: string, init?: RequestInit) => { const h = handlers[path]; if (!h) throw new Error('unexpected ' + path); return h(init) })

test('a generic hydration failure releases only its known pre-arm plan, preserving data and ordinary saves', async () => {
    const before = JSON.stringify(f.db), finish = vi.fn((_init?: RequestInit) => reply({ state: 'rolled-back' }))
    f.hydrate = async () => { throw new Error('hydrate failed') }
    script({ '/plan': () => reply(basePlan()), '/finish': finish })
    await expect(applySync()).rejects.toThrow('hydrate failed')
    expect(finish).toHaveBeenCalledTimes(1)
    expect(JSON.parse(finish.mock.calls[0][0]!.body as string)).toMatchObject({ transaction: 'tx', confirmed: false })
    expect(f.request.mock.calls.some(([p]) => p === '/arm')).toBe(false)
    expect(JSON.stringify(f.db)).toBe(before); expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false)
})

test('a lost arm response never uses generic pre-arm cleanup to discard a possibly armed plan', async () => {
    const before = JSON.stringify(f.db), finish = vi.fn((_init?: RequestInit) => reply({ state: 'rolled-back' }))
    script({ '/plan': () => reply(basePlan()), '/arm': () => { throw new Error('arm response lost') }, '/finish': finish })
    expect((await applySync()).state).toBe('finish-pending'); expect(get(syncSaveHold)).toBe(true)
    expect(finish).not.toHaveBeenCalled(); expect(JSON.stringify(f.db)).toBe(before)
})

test('arm comes before any mutation, the header is set before the save, selection follows ids (not indexes), in-place chat identity and local fields survive', async () => {
    const order: string[] = [], chatRef = f.db.characters[0].chats[0]
    f.db.characters[0].chats[1].draftText = '작성 중 초안'
    script({
        '/plan': () => { order.push('plan'); return reply(basePlan()) },
        '/arm': init => { order.push('arm'); expect(f.db.aiModel).toBe('local-model'); expect(f.storage.syncTransaction).toBeUndefined(); const body = JSON.parse(init!.body as string); expect(body.chats[0].chat.message).toHaveLength(2); expect(body.keptDeletions).toEqual([]); return reply({ ready: true }) },
        '/finish': () => { order.push('finish'); return reply({ state: 'applied', pending: [], keptDeletions: [] }) },
    })
    f.save.mockImplementation(async (options: any) => { order.push(options?.chats ? 'save-chats' : 'save'); if (options?.chats) { expect(f.storage.syncTransaction).toBe('tx'); expect(f.db.aiModel).toBe('remote-model'); expect(options.syncOwned).toBe(true); expect(get(syncSaveHold)).toBe(true) } else expect(get(syncSaveHold)).toBe(false) })
    const result = await applySync()
    expect(result.state).toBe('applied')
    expect(order).toEqual(['save', 'plan', 'save', 'arm', 'save-chats', 'finish'])
    const a = f.db.characters[0].chats.find((c: any) => c.id === 'A')
    expect(a).toBe(chatRef) // same object: screen bindings/draft stay attached
    expect(a.message).toHaveLength(2); expect(a.scriptstate).toEqual({ n: 1 })
    expect(f.db.characters[0].chats.map((c: any) => c.id)).toEqual(['B', 'A']) // remote order applied
    expect(f.db.characters[0].chatPage).toBe(0) // the open chat was B at index 1; it is still B at index 0
    expect(f.db.characters[0].chats.find((c: any) => c.id === 'B').draftText).toBe('작성 중 초안')
    expect(f.db.characters[0]).toMatchObject({ name: '원격 이름', viewScreen: 'x' }) // metadata applied, device-local kept
    expect(f.db.textAreaSize).toBe(7); expect(f.db.aiModel).toBe('remote-model')
    expect(f.db.modules.map((m: any) => m.id)).toEqual(['local-mod', 'mod']); expect(f.db.plugins[0].enabled).toBe(false)
    expect(f.storage.syncTransaction).toBeUndefined(); expect(get(transferBusy)).toBe(false); expect(get(syncSaveHold)).toBe(false)
})

test('a rejected save is not proof of no save: the rewind happens only after the server proves every entity untouched', async () => {
    const before = JSON.parse(JSON.stringify(f.db)) // proxied app state: compare by value
    script({ '/plan': () => reply(basePlan()), '/arm': () => reply({ ready: true }), '/finish': init => { expect(JSON.parse(init!.body as string).confirmed).toBe(false); return reply({ state: 'rolled-back', transaction: 'tx' }) } })
    f.save.mockImplementation(async (options: any) => { if (options?.chats) throw new Error('flush failed') })
    const result = await applySync()
    expect(result.state).toBe('save-failed')
    expect(JSON.parse(JSON.stringify(f.db))).toEqual(before) // exact targeted rollback: settings, modules, plugins, chats, order, chatPage
    expect(f.storage.syncTransaction).toBeUndefined(); expect(get(syncSaveHold)).toBe(false)
})

test('partial or unknown save outcome keeps the applied local state, the write gate header and the journal for recovery', async () => {
    for (const verdict of [() => reply({ error: 'partial', code: 'NAS_SYNC_PARTIAL' }, 400), () => reply({ error: 'down' }, 503)]) {
        f.db.characters[0].chats[0] = chatA(); f.db.aiModel = 'local-model'; f.storage.syncTransaction = undefined
        script({ '/plan': () => reply(basePlan()), '/arm': () => reply({ ready: true }), '/finish': verdict })
        f.save.mockImplementation(async (options: any) => { if (options?.chats) throw new Error('response lost after write') })
        const result = await applySync()
        expect(result.state).toBe('finish-pending')
        expect(f.db.aiModel).toBe('remote-model'); expect(f.db.characters[0].chats.find((c: any) => c.id === 'A').message).toHaveLength(2) // nothing rewound
        expect(f.storage.syncTransaction).toBeUndefined() // no header: the server gate now refuses ordinary saves (423 NAS_SYNC_BUSY)
        expect(get(syncSaveHold)).toBe(true) // and the local autosave loop is held until recovery settles the transaction
        syncSaveHold.set(false)
    }
    // Save succeeded but finish is unreachable: same outcome, no rewind, no reload.
    f.save.mockResolvedValue(undefined)
    script({ '/plan': () => reply(basePlan()), '/arm': () => reply({ ready: true }), '/finish': () => reply({ error: 'gone' }, 502) })
    const result = await applySync()
    expect(result.state).toBe('finish-pending'); expect(f.db.aiModel).toBe('remote-model'); expect(get(syncSaveHold)).toBe(true)
    // Startup recovery then settles it and releases the hold.
    script({ '/recovery': () => reply([{ transaction: 'tx', phase: 'saving' }]), '/finish': () => reply({ state: 'applied' }) })
    await recoverSync(); expect(get(syncSaveHold)).toBe(false)
})

test('an exception during the mutation stage is settled like a failed save: rollback only on the server verdict, otherwise hold and journal stay', async () => {
    const before = JSON.parse(JSON.stringify(f.db))
    f.order.mockImplementation(() => { throw new Error('ordering exploded') })
    // Verdict: rolled back → exact restore, hold released.
    script({ '/plan': () => reply(basePlan()), '/arm': () => reply({ ready: true }), '/finish': () => reply({ state: 'rolled-back' }) })
    expect((await applySync()).state).toBe('save-failed')
    expect(JSON.parse(JSON.stringify(f.db))).toEqual(before); expect(get(syncSaveHold)).toBe(false); expect(f.storage.syncTransaction).toBeUndefined(); expect(f.save).toHaveBeenCalledTimes(2) // the pre-plan and pre-arm drains, never the apply save
    // Verdict unknown (server unreachable) → nothing rewound, hold kept, header dropped, busy kept.
    script({ '/plan': () => reply(basePlan()), '/arm': () => reply({ ready: true }), '/finish': () => reply({ error: 'gone' }, 503) })
    expect((await applySync()).state).toBe('finish-pending')
    expect(f.db.aiModel).toBe('remote-model'); expect(get(syncSaveHold)).toBe(true); expect(f.storage.syncTransaction).toBeUndefined(); expect(get(transferBusy)).toBe(true)
    f.order.mockReset(); syncSaveHold.set(false); transferBusy.set(false)
})

test('the currently open chat is never removed by a remote deletion: it keeps its draft with inline restore state and is reported as kept', async () => {
    f.db.characters[0].chatPage = 0 // A is open
    let armed: any
    script({ '/plan': () => reply(basePlan({ chats: [], characters: [], deletions: [{ kind: 'chat', characterId: 'card', id: 'A' }, { kind: 'chat', characterId: 'card', id: 'B' }] })), '/arm': init => { armed = JSON.parse(init!.body as string); return reply({ ready: true }) }, '/finish': () => reply({ state: 'applied', pending: [], keptDeletions: armed.keptDeletions }) })
    const result = await applySync()
    expect(result.state).toBe('applied-pending')
    expect(get(transferStatus)).toBe('일부 적용 완료 · 확인할 변경이 남아 있어요.')
    expect(armed.keptDeletions).toEqual([{ kind: 'chat', characterId: 'card', id: 'A' }])
    expect(f.db.characters[0].chats.map((c: any) => c.id)).toEqual(['A'])
    expect(f.db.characters[0].chats[0].risuSyncDeleted).toEqual({ transaction: 'tx', restorable: true })
    expect(f.db.characters[0].chatPage).toBe(0)
})

test('selected character survives insertion before it, and the busy gate refuses to start', async () => {
    f.db.characters.unshift({ chaId: 'other', name: '다른', chatPage: 0, chats: [] }); selectedCharID.set(1)
    script({ '/plan': () => reply(basePlan({ chats: [], characters: [], newCharacters: [{ chaId: 'new', name: '새 캐릭터', chatIds: [] }] })), '/arm': () => reply({ ready: true }), '/finish': () => reply({ state: 'applied', pending: [], keptDeletions: [] }) })
    expect((await applySync()).state).toBe('applied')
    expect(f.db.characters[get(selectedCharID)].chaId).toBe('card')
    f.unavailable.mockReturnValue(true)
    expect((await applySync()).state).toBe('busy'); expect(f.request).toHaveBeenCalledTimes(3)
})

test('startup recovery fails closed on a transient read error, bypasses only a legacy server without the endpoint', async () => {
    let attempts = 0
    script({ '/recovery': () => { attempts++; return reply({ error: 'boom' }, 503) } })
    await expect(recoverSync()).rejects.toThrow(/복구 상태를 확인할 수 없어요/); expect(attempts).toBe(3)
    script({ '/recovery': () => reply({ error: 'not found' }, 404) })
    await expect(recoverSync()).resolves.toBeUndefined()
})

test('startup recovery finishes pending plans before anything else and holds only on explicit confirmation', async () => {
    const calls: string[] = []
    script({ '/recovery': () => reply([{ transaction: 'tx', phase: 'saving' }]), '/finish': () => { calls.push('finish'); return reply({ error: 'Saved state does not match the prepared sync apply; recovery retained' }, 400) }, '/hold': init => { calls.push('hold'); expect(JSON.parse(init!.body as string)).toEqual({ transaction: 'tx', confirmed: true }); return reply({ state: 'recovery-held' }) } })
    f.confirm.mockResolvedValue(false)
    await expect(recoverSync()).rejects.toThrow(/recovery retained/)
    f.confirm.mockResolvedValue(true)
    await recoverSync()
    expect(calls).toEqual(['finish', 'finish', 'hold'])
    expect(f.storage.syncTransaction).toBeUndefined(); expect(get(transferBusy)).toBe(false)
})

test('an edit the user makes while /plan is pending is preserved: the plan is abandoned before any mutation, released only on the rollback verdict, and the edit stays queued for the next ordinary save (Codex 21)', async () => {
    const calls: string[] = []
    script({
        '/plan': () => { f.db.characters[0].chats[0].message.push({ role: 'user', data: '기다리는 동안 입력' }); f.tracked = { ...EMPTY_TRACKED, chat: [['card', 'A']], character: ['card'] }; calls.push('plan'); return reply(basePlan()) },
        '/arm': () => { calls.push('arm'); return reply({ ready: true }) },
        '/finish': init => { calls.push('finish'); expect(JSON.parse(init!.body as string)).toEqual({ transaction: 'tx', confirmed: false }); return reply({ state: 'rolled-back', transaction: 'tx' }) },
    })
    const result = await applySync()
    expect(result).toMatchObject({ state: 'deferred', transaction: 'tx', deferred: ['chat:card/A', 'character:card'] })
    expect(calls).toEqual(['plan', 'finish'])
    expect(f.db.characters[0].chats[0].message.map((m: any) => m.data)).toEqual(['a', '기다리는 동안 입력']); expect(f.db.aiModel).toBe('local-model'); expect(f.db.characters[0].name).toBe('로컬 이름')
    expect(f.save).toHaveBeenCalledTimes(1) // only the pre-plan drain: the edit is left to the ordinary save queue, never saved under the sync header
    expect(f.tracked.chat).toEqual([['card', 'A']]) // still tracked, not consumed
    expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false); expect(f.storage.syncTransaction).toBeUndefined()
})

test('edits during hydration or while arming are caught at the apply boundary; an edit the plan does not touch does not defer', async () => {
    f.hydrate = async (chats: any[], index: number) => { chats[index].message.push({ role: 'user', data: '하이드레이션 중 입력' }); f.tracked = { ...EMPTY_TRACKED, chat: [['card', 'A']] }; return chats[index] }
    script({ '/plan': () => reply(basePlan()), '/arm': () => { throw new Error('must not arm') }, '/finish': () => reply({ state: 'rolled-back' }) })
    expect((await applySync()).state).toBe('deferred'); expect(f.db.characters[0].chats[0].message).toHaveLength(2); expect(f.db.aiModel).toBe('local-model')
    f.hydrate = undefined; f.tracked = null
    // While arming (the first check passed): still nothing mutated; the verdict releases the gate.
    script({ '/plan': () => reply(basePlan()), '/arm': () => { f.db.characters[0].chats[0].message.push({ role: 'user', data: '암 중 입력' }); f.tracked = { ...EMPTY_TRACKED, chat: [['card', 'A']] }; return reply({ ready: true }) }, '/finish': init => { expect(JSON.parse(init!.body as string).confirmed).toBe(false); return reply({ state: 'rolled-back' }) } })
    expect((await applySync()).state).toBe('deferred'); expect(f.db.aiModel).toBe('local-model'); expect(f.db.characters[0].chats[0].message).toHaveLength(3)
    expect(f.save).toHaveBeenCalledTimes(3); expect(f.storage.syncTransaction).toBeUndefined(); expect(get(syncSaveHold)).toBe(false) // two drains + no apply save
    // A tracked edit of another chat: the apply proceeds (that chat is not written by the plan).
    f.tracked = { ...EMPTY_TRACKED, chat: [['card', 'B']] }
    script({ '/plan': () => reply(basePlan()), '/arm': () => reply({ ready: true }), '/finish': () => reply({ state: 'applied', pending: [], keptDeletions: [] }) })
    expect((await applySync()).state).toBe('applied'); expect(f.db.aiModel).toBe('remote-model')
})

test('a replan verdict from arm abandons the plan; an unreachable release after arming is an unknown outcome (hold kept) that recovery with nothing pending settles, releasing only sync-owned busy state (Codex 20/21)', async () => {
    script({ '/plan': () => reply(basePlan()), '/arm': () => reply({ error: 'changed after prepare', code: 'NAS_SYNC_REPLAN' }, 409), '/finish': () => reply({ state: 'rolled-back' }) })
    expect(await applySync()).toMatchObject({ state: 'deferred', deferred: ['baseline-changed'] }); expect(f.db.aiModel).toBe('local-model'); expect(get(syncSaveHold)).toBe(false)
    script({ '/plan': () => reply(basePlan()), '/arm': () => { f.tracked = { ...EMPTY_TRACKED, chat: [['card', 'A']] }; return reply({ ready: true }) }, '/finish': () => reply({ error: 'gone' }, 503) })
    expect((await applySync()).state).toBe('finish-pending'); expect(f.db.aiModel).toBe('local-model'); expect(get(syncSaveHold)).toBe(true); expect(get(transferBusy)).toBe(true)
    script({ '/recovery': () => reply([]) }) // the server settled it meanwhile (e.g. the release did land)
    await recoverSync(); expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false)
    // Busy state owned by a manual transfer is left alone by recovery.
    transferBusy.set(true); script({ '/recovery': () => reply([]) }); await recoverSync(); expect(get(transferBusy)).toBe(true); transferBusy.set(false)
})

test('the kept-deletion actions (banner/panel) are refused while generation, import, transfer or an apply runs, own the busy state while they run, and mutate the open chat only after the server call (Codex 29)', async () => {
    f.db.characters[0].chats[0].risuSyncDeleted = { transaction: 'tx', restorable: true }
    f.unavailable.mockReturnValue(true) // generation/import/transfer/apply running
    await expect(restoreOpenDeletion('card', 'A')).rejects.toThrow(/진행 중인 작업/); await expect(acceptOpenDeletion('card', 'A')).rejects.toThrow(/진행 중인 작업/)
    expect(f.request).not.toHaveBeenCalled(); expect(f.db.characters[0].chats).toHaveLength(2); expect(f.db.characters[0].chats[0].risuSyncDeleted).toBeTruthy()
    f.unavailable.mockReturnValue(false)
    let busyDuring = false
    script({ '/open-deletion/restore': () => { busyDuring = get(transferBusy); return reply({ restored: [{ root: 'A' }], state: 'live' }) } })
    expect(await restoreOpenDeletion('card', 'A')).toMatchObject({ state: 'live' })
    expect(busyDuring).toBe(true); expect(get(transferBusy)).toBe(false) // owned during, released after
    expect(f.db.characters[0].chats[0].risuSyncDeleted).toBeUndefined(); expect(f.save).toHaveBeenCalledTimes(2) // publish-before and persist-after saves
    // Accept: server first, then the local removal; a server refusal leaves the chat in place.
    f.db.characters[0].chats[1].risuSyncDeleted = { transaction: 'tx', restorable: true }; f.save.mockClear()
    script({ '/open-deletion/accept': () => reply({ error: 'refused' }, 400) })
    await expect(acceptOpenDeletion('card', 'B')).rejects.toThrow('refused'); expect(f.db.characters[0].chats.map((c: any) => c.id)).toEqual(['A', 'B']); expect(get(transferBusy)).toBe(false)
    script({ '/open-deletion/accept': () => reply({ accepted: 'B' }) })
    await acceptOpenDeletion('card', 'B'); expect(f.db.characters[0].chats.map((c: any) => c.id)).toEqual(['A']); expect(f.db.characters[0].chatPage).toBe(0); expect(f.save).toHaveBeenCalledTimes(1)
})

test('planned theme presets keep this device\'s layout fields (merged before arm, so the echo and the saved entries agree); synced fields come from the plan', async () => {
    f.db.themePresets = [{ name: '로컬', font: 'l', zoomsize: 7, iconsize: 3, textAreaSize: 12 }, { name: '둘째', zoomsize: 9 }] as any
    let echoed: any
    script({
        '/plan': () => reply({ ...basePlan(), settings: { ...basePlan().settings, themePresets: [{ name: '원격', font: 'r', lineHeight: 1.6 }, { name: '둘째', font: 'q' }, { name: '셋째' }] } }),
        '/arm': init => { echoed = JSON.parse(init!.body as string).settings.themePresets; return reply({ ready: true }) },
        '/finish': () => reply({ state: 'applied', pending: [], keptDeletions: [] }),
    })
    expect((await applySync()).state).toBe('applied')
    const expected = [{ name: '원격', font: 'r', lineHeight: 1.6, zoomsize: 7, iconsize: 3, textAreaSize: 12 }, { name: '둘째', font: 'q', zoomsize: 9 }, { name: '셋째' }]
    expect(echoed).toEqual(expected)
    expect(JSON.parse(JSON.stringify(f.db.themePresets))).toEqual(expected)
})

test('the pre-arm stage keeps the app usable: no app-wide busy during drain/plan/hydration, busy only from arm to the verdict (sync-owned); with the real transferUnavailable (which counts the hold) a plan still arms; a foreign transfer that started during the plan wait defers it and keeps its own busy', async () => {
    // Production transferUnavailable() includes get(syncSaveHold): the apply's own hold must never count as a foreign activity.
    f.unavailable.mockImplementation(() => get(transferBusy) || get(syncSaveHold))
    const busyAt: Record<string, boolean> = {}
    script({
        '/plan': () => { busyAt.plan = get(transferBusy); busyAt.holdAtPlan = get(syncSaveHold); return reply(basePlan()) },
        '/arm': () => { busyAt.arm = get(transferBusy); busyAt.armOwned = get(syncBusyOwned); return reply({ ready: true }) },
        '/finish': () => reply({ state: 'applied', pending: [], keptDeletions: [] }),
    })
    expect((await applySync()).state).toBe('applied')
    expect(busyAt).toEqual({ plan: false, holdAtPlan: false, arm: true, armOwned: true }) // no hold while the plan is prepared; hold + busy start at arm; expect(get(transferBusy)).toBe(false); expect(get(syncBusyOwned)).toBe(false); expect(get(syncSaveHold)).toBe(false)
    // A manual transfer begins while the plan is pending (it sets transferBusy itself): the plan is abandoned before any mutation,
    // released on the server, and the transfer's busy flag is left exactly as it was.
    f.request.mockReset(); let finished = false
    script({ '/plan': () => { transferBusy.set(true); return reply(basePlan()) }, '/finish': () => { finished = true; return reply({ state: 'rolled-back' }) } })
    const deferred = await applySync()
    expect(deferred.state).toBe('deferred'); expect(finished).toBe(true); expect(get(transferBusy)).toBe(true); expect(get(syncBusyOwned)).toBe(false); expect(get(syncSaveHold)).toBe(false)
    transferBusy.set(false); f.unavailable.mockReturnValue(false)
})

test('pause/disable during the pre-plan drain cancels the apply before anything is held: the flush receives the signal, no plan is requested, hold and busy stay released', async () => {
    const controller = new AbortController()
    let flushSignal: AbortSignal | undefined
    f.save.mockImplementation(async (options: any) => { flushSignal = options?.flushSignal; controller.abort() })
    script({ '/plan': () => { throw new Error('must not be called') } })
    await expect(applySync(true, controller.signal)).rejects.toThrow('sync apply cancelled')
    expect(flushSignal).toBe(controller.signal)
    expect(f.request).not.toHaveBeenCalledWith('/plan', expect.anything())
    expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false); expect(get(syncBusyOwned)).toBe(false)
})

test('startup recovery with nothing pending releases an own busy together with its owned flag, so a later manual transfer never shows the NAS pause control', async () => {
    const { recoverSync: recover } = await import('./nasSync')
    // Drive the same path the product takes: a finish-pending apply (unreachable finish) leaves busy held and owned, then recovery runs.
    script({ '/plan': () => reply(basePlan()), '/arm': () => reply({ ready: true }), '/finish': () => { throw Object.assign(new Error('unreachable'), { status: 503 }) } })
    expect((await applySync()).state).toBe('finish-pending'); expect(get(transferBusy)).toBe(true); expect(get(syncBusyOwned)).toBe(true)
    f.request.mockReset(); script({ '/recovery': () => reply([]) })
    await recover()
    expect(get(transferBusy)).toBe(false); expect(get(syncBusyOwned)).toBe(false); expect(get(syncSaveHold)).toBe(false)
    transferBusy.set(true) // an unrelated manual transfer afterwards: busy without the NAS pause control
    expect(get(syncBusyOwned)).toBe(false); transferBusy.set(false)
})

test('startup recovery confirmation is reachable: the own busy (inert overlay) is released while asking and the save hold stays; busy returns for the hold and everything is released afterwards; declining fails closed; a manual transfer\'s busy is never released (live .77 tablet)', async () => {
    const seen: any[] = []
    const snapshot = (at: string) => seen.push({ at, busy: get(transferBusy), owned: get(syncBusyOwned), hold: get(syncSaveHold) })
    script({ '/recovery': () => reply([{ transaction: 'tx', phase: 'saving' }]), '/finish': () => reply({ error: 'Part of the sync apply may have been saved; recovery retained', code: 'NAS_SYNC_PARTIAL' }, 400), '/hold': () => { snapshot('hold'); return reply({ state: 'recovery-held' }) } })
    f.confirm.mockImplementation(async () => { snapshot('confirm'); return true })
    await recoverSync()
    expect(seen).toEqual([{ at: 'confirm', busy: false, owned: false, hold: true }, { at: 'hold', busy: true, owned: true, hold: true }])
    expect(get(transferBusy)).toBe(false); expect(get(syncBusyOwned)).toBe(false); expect(get(syncSaveHold)).toBe(false)
    // Declined: the error propagates (startup stops), the save hold stays (fail closed), the own busy is released with its owned flag.
    f.confirm.mockResolvedValue(false)
    await expect(recoverSync()).rejects.toThrow(/recovery retained/)
    expect(get(syncSaveHold)).toBe(true); expect(get(transferBusy)).toBe(false); expect(get(syncBusyOwned)).toBe(false)
    syncSaveHold.set(false)
    // A manual transfer's busy (not own) is left exactly as it was throughout.
    seen.length = 0; transferBusy.set(true); f.confirm.mockImplementation(async () => { snapshot('confirm'); return true })
    await recoverSync()
    expect(seen).toEqual([{ at: 'confirm', busy: true, owned: false, hold: true }, { at: 'hold', busy: true, owned: false, hold: true }])
    expect(get(transferBusy)).toBe(true); expect(get(syncBusyOwned)).toBe(false); expect(get(syncSaveHold)).toBe(false); transferBusy.set(false)
})

test('no hold during the plan wait: while /plan stalls the save hold is OFF and ordinary saves may persist; typing (tracked edit) during the stall abandons the plan before any mutation (DB object untouched), the hold is never taken', async () => {
    let releasePlan: ((r: Response) => void) | null = null
    const holdSeen: boolean[] = [], finished: any[] = []
    script({
        '/plan': () => new Promise<Response>(r => { releasePlan = r }),
        '/finish': init => { finished.push(JSON.parse(init!.body as string)); return reply({ state: 'rolled-back' }) },
    })
    const before = structuredClone(JSON.parse(JSON.stringify(f.db))), chatRef = f.db.characters[0].chats[0]
    // 1.0.2 (2026-12-06): a reopen window — in a foreground window this plan (it changes the open card, settings and a plugin flag) is now
    // released earlier as a dependency of the open chat; the tracked-edit release under test happens after that guard.
    const running = applySync(true, undefined, { window: 'reopen', interacted: () => false })
    await new Promise(r => setTimeout(r, 0)); holdSeen.push(get(syncSaveHold)) // plan request is in flight
    expect(holdSeen).toEqual([false]); expect(get(transferBusy)).toBe(false)
    f.tracked = { ...EMPTY_TRACKED, chat: [['card', 'A']] } // the user typed in the open chat while the plan stalled
    releasePlan!(reply(basePlan()))
    const outcome = await running
    expect(outcome.state).toBe('deferred'); expect(finished).toEqual([{ transaction: 'tx', confirmed: false }]) // released, not armed
    expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false); expect(f.save).not.toHaveBeenCalledWith(expect.objectContaining({ syncOwned: true }))
    expect(JSON.parse(JSON.stringify(f.db))).toEqual(before); expect(f.db.characters[0].chats[0]).toBe(chatRef) // nothing mutated, same objects
})

test('safe-window guard: an interaction reported after the plan returns releases it (no hold, no busy, no mutation); a plan that targets the chat on screen is released in a foreground window and applied in a reopen window', async () => {
    let interacted = false
    f.db.characters[0].chatPage = 0 // the chat on screen is A (the plan's chat row), fixed before the baseline is taken
    script({ '/plan': () => reply(basePlan()), '/finish': () => reply({ state: 'rolled-back' }) })
    const before = JSON.parse(JSON.stringify(f.db))
    // 1. interaction after the plan answer
    f.request.mockImplementationOnce(async () => { interacted = true; return reply(basePlan()) }) // the user touches the app exactly when /plan answers
    const a = await applySync(true, undefined, { window: 'foreground', interacted: () => interacted })
    expect(a.state).toBe('deferred'); expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false); expect(JSON.parse(JSON.stringify(f.db))).toEqual(before)
    // 2. the plan's real targets include the open chat (open chat A: chatPage 0): foreground → deferred-active-chat, nothing mutated
    interacted = false
    const b = await applySync(true, undefined, { window: 'foreground', interacted: () => false })
    expect(b.state).toBe('deferred-active-chat'); expect(get(syncSaveHold)).toBe(false); expect(JSON.parse(JSON.stringify(f.db))).toEqual(before)
    // 3. the same plan in a reopen window is applied (arm → save → finish), the hold is taken only for the armed stage
    const order: string[] = []
    script({
        '/plan': () => reply(basePlan()),
        '/arm': () => { order.push('arm:' + get(syncSaveHold)); return reply({ ready: true }) },
        '/finish': () => { order.push('finish'); return reply({ state: 'applied', pending: [], keptDeletions: [] }) },
    })
    f.save.mockImplementation(async (options: any) => { order.push(options?.syncOwned ? 'save-owned:' + get(syncSaveHold) : 'drain:' + get(syncSaveHold)) })
    const c = await applySync(true, undefined, { window: 'reopen', interacted: () => false })
    expect(c.state).toBe('applied'); expect(order).toEqual(['drain:false', 'drain:false', 'arm:true', 'save-owned:true', 'finish']) // two drains (before plan, before arm), hold only from arm
    expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false); expect(f.db.aiModel).toBe('remote-model')
})

test('selection change during the plan wait (the user opened another chat) releases the plan prepared for the previous view', async () => {
    let releasePlan: ((r: Response) => void) | null = null
    script({ '/plan': () => new Promise<Response>(r => { releasePlan = r }), '/finish': () => reply({ state: 'rolled-back' }) })
    const running = applySync(true, undefined, { window: 'reopen', interacted: () => false })
    await new Promise(r => setTimeout(r, 0))
    f.db.characters[0].chatPage = 0 // the user switched from chat B to chat A while the plan was pending
    releasePlan!(reply(basePlan()))
    const outcome = await running
    expect(outcome.state).toBe('deferred'); expect(get(syncSaveHold)).toBe(false); expect(f.db.aiModel).toBe('local-model')
})

test('pending memory differences are not reported as latest and never acquire a write hold', async () => {
    script({ '/plan': () => reply({ empty: true, pending: [{ reason: 'same-messages' }] }) })
    const result = await applySync(); expect(result.state).toBe('review-needed'); expect(get(syncSaveHold)).toBe(false)
    expect(f.request.mock.calls.some(([path]: any[]) => path === '/arm')).toBe(false)
})

test('client preparation starts only after the unlocked server plan wait returns', async () => {
    let release!: (response: Response) => void
    const planReady = vi.fn(() => {
        expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false)
    })
    script({ '/plan': () => new Promise<Response>(r => { release = r }), '/arm': () => reply({ ready: true }), '/finish': () => reply({ state: 'applied' }) })
    const running = applySync(true, undefined, { window: 'manual', interacted: () => false, planReady })
    await new Promise(r => setTimeout(r, 0))
    expect(planReady).not.toHaveBeenCalled()
    expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false)
    release(reply(basePlan()))
    expect((await running).state).toBe('applied')
    expect(planReady).toHaveBeenCalledTimes(1)
})

test('a deadline while hydrating releases the prepared plan and returns deferred without arming', async () => {
    const controller = new AbortController(), before = JSON.stringify(f.db)
    f.hydrate = async () => { controller.abort(new Error('sync apply deadline')) }
    const finish = vi.fn(() => reply({ state: 'rolled-back' }))
    script({ '/plan': () => reply(basePlan()), '/finish': finish })
    expect((await applySync(true, controller.signal, { window: 'manual', interacted: () => false })).state).toBe('deferred')
    expect(finish).toHaveBeenCalledTimes(1)
    expect(f.request.mock.calls.some(([p]) => p === '/arm')).toBe(false)
    expect(JSON.stringify(f.db)).toBe(before)
    expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false)
})


test('in-app retry verifies the same unfinished save, keeps partial outcomes held, and never opens a dialog or reimports', async () => {
    script({ '/plan': () => reply(basePlan()), '/arm': () => reply({ ready: true }), '/finish': () => reply({ error: 'partial', code: 'NAS_SYNC_PARTIAL' }, 400) })
    expect((await applySync()).state).toBe('finish-pending')
    const appliedDb = JSON.stringify(f.db), saveCalls = f.save.mock.calls.length
    expect(get(syncApplyRecovery)).toBe('pending')
    expect((await retrySyncApply()).state).toBe('finish-pending')
    expect(get(syncSaveHold)).toBe(true); expect(get(transferBusy)).toBe(true); expect(JSON.stringify(f.db)).toBe(appliedDb)
    let finish!: (value: Response) => void
    script({ '/finish': init => { expect(JSON.parse(init!.body as string)).toEqual({ transaction: 'tx', confirmed: false }); return new Promise(r => { finish = r }) } })
    const first = retrySyncApply()
    while (!finish) await Promise.resolve()
    expect(get(syncApplyRecovery)).toBe('running'); expect((await retrySyncApply()).state).toBe('busy')
    finish(reply({ state: 'applied', pending: [{}], keptDeletions: [] }))
    expect((await first).state).toBe('applied-pending')
    expect(get(syncApplyRecovery)).toBeNull(); expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false)
    expect(f.save).toHaveBeenCalledTimes(saveCalls); expect(f.confirm).not.toHaveBeenCalled(); expect(JSON.stringify(f.db)).toBe(appliedDb)
})

test('retry restores this client snapshot only on a proven rollback, including a lost arm response with no mutation', async () => {
    const before = JSON.stringify(f.db)
    for (const lostArm of [false, true]) {
        script({ '/plan': () => reply(basePlan()), '/arm': () => { if (lostArm) throw new Error('lost arm'); return reply({ ready: true }) }, '/finish': () => reply({ error: 'partial', code: 'NAS_SYNC_PARTIAL' }, 400) })
        expect((await applySync()).state).toBe('finish-pending')
        script({ '/finish': () => reply({ state: 'rolled-back' }) })
        expect((await retrySyncApply()).state).toBe('save-failed')
        expect(JSON.stringify(f.db)).toBe(before); expect(get(syncSaveHold)).toBe(false); expect(get(syncApplyRecovery)).toBeNull()
    }
    expect(f.confirm).not.toHaveBeenCalled()
})


test('a lost rollback receipt unlocks only a client that never mutated; mutated state requires canonical startup recovery', async () => {
    const before = JSON.stringify(f.db)
    script({ '/plan': () => reply(basePlan()), '/arm': () => { throw new Error('lost arm') } })
    expect((await applySync()).state).toBe('finish-pending')
    script({ '/finish': () => reply({ state: 'idle' }) })
    expect((await retrySyncApply()).state).toBe('save-failed')
    expect(get(syncSaveHold)).toBe(false); expect(JSON.stringify(f.db)).toBe(before)
    script({ '/plan': () => reply(basePlan()), '/arm': () => reply({ ready: true }), '/finish': () => reply({ state: 'idle' }) })
    expect((await applySync()).state).toBe('finish-pending')
    const mutated = JSON.stringify(f.db)
    const retry = await retrySyncApply()
    expect(retry.state).toBe('finish-pending'); expect(retry.error).toContain('앱을 다시 열어')
    expect(get(syncSaveHold)).toBe(true); expect(JSON.stringify(f.db)).toBe(mutated); expect(f.confirm).not.toHaveBeenCalled()
})


test('a card-only plan explicitly persists an off-screen character and a new card without a chat', async () => {
    f.db.characters.push({ chaId: 'off-screen', name: 'Before', chatPage: 0, chats: [] })
    const originalSelected = f.db.characters[0]
    const plan = { ...basePlan(), settings: {}, pluginEnabled: null, modules: [], plugins: [], chats: [], deletions: [],
        characters: [{ chaId: 'off-screen', fields: { name: 'After', bardLore: { schemaVersion: 2, metadata: { synthetic: {} } }, reloadKeys: 2 }, chatIds: [] }],
        newCharacters: [{ chaId: 'new-card', name: 'New', chats: [], chatIds: [] }] }
    script({ '/plan': () => reply(plan), '/arm': () => reply({ ready: true }), '/finish': () => reply({ state: 'applied', pending: [], keptDeletions: [] }) })
    expect((await applySync()).state).toBe('applied')
    const ownSave = f.save.mock.calls.find(([options]) => (options as any)?.syncOwned)?.[0] as any
    expect(ownSave.characters).toEqual(['off-screen', 'new-card'])
    expect(ownSave.chats).toEqual([])
    expect(f.db.characters[0]).toBe(originalSelected)
    expect(f.db.characters.find((c: any) => c.chaId === 'off-screen')).toMatchObject({ name: 'After', reloadKeys: 2 })
})

async function partialFixture() {
    const { hashLocalJson } = await import('../../shared/play-set/protocol')
    const fields = { chaId: 'off-screen', name: 'Preserved', bardLore: { schemaVersion: 2, metadata: { synthetic: { name: 'kept' } } }, reloadKeys: 12 }
    f.db.characters.push({ chaId: 'off-screen', name: 'Preserved', chats: [], chatPage: 0 })
    f.db.aiModel = 'already-persisted'
    const plan = basePlan({ phase: 'saving', settings: { aiModel: 'already-persisted' }, pluginEnabled: null, modules: [], plugins: [], chats: [], characters: [{ chaId: 'off-screen', fields, chatIds: [] }] })
    const detail = { resumable: true, units: [
        { kind: 'setting', id: 'aiModel', state: 'expected', expectedHash: await hashLocalJson(plan.settings.aiModel), currentHash: await hashLocalJson(plan.settings.aiModel), beforeHash: null },
        { kind: 'character', id: 'off-screen', state: 'before', fields: Object.keys(fields), expectedHash: await hashLocalJson(fields), currentHash: await hashLocalJson({ chaId: 'off-screen', name: 'Preserved', chatPage: 0 }), beforeHash: 'baseline' },
    ] }
    return { plan, detail, fields }
}

test('startup resumes only missing off-screen metadata through the real writer boundary and strict original finish, without hold/dialog/rearm', async () => {
    const { plan, detail, fields } = await partialFixture()
    const selected = f.db.characters[0], beforeChats = JSON.stringify(selected.chats), order: string[] = []
    let finished = 0
    script({ '/recovery': () => reply([{ transaction: 'tx', phase: 'saving' }]), '/plan': () => reply(plan),
        '/finish': init => { order.push('finish'); expect(JSON.parse(init!.body as string).transaction).toBe('tx'); return ++finished === 1 ? reply({ code: 'NAS_SYNC_PARTIAL', error: 'partial', detail }, 400) : reply({ state: 'applied' }) } })
    f.recoveryWrite.mockImplementation(async (scope: any) => {
        order.push('write'); expect(scope).toEqual({ transaction: 'tx', characters: ['off-screen'], chats: [] })
        expect(f.storage.syncTransaction).toBe('tx'); expect(get(syncSaveHold)).toBe(true)
        expect(f.db.characters[1]).toMatchObject(fields)
    })
    await recoverSync()
    expect(order).toEqual(['finish', 'write', 'finish']); expect(f.confirm).not.toHaveBeenCalled(); expect(f.save).not.toHaveBeenCalled()
    expect(f.db.characters[0]).toBe(selected); expect(JSON.stringify(selected.chats)).toBe(beforeChats)
    expect(f.db.aiModel).toBe('already-persisted'); expect(get(syncSaveHold)).toBe(false); expect(f.storage.syncTransaction).toBeUndefined()
    expect(f.request.mock.calls.some(([p]) => p === '/arm' || p === '/hold')).toBe(false)
})

test.each(['material', 'fields', 'neither', 'deletion', 'transaction', 'writer', 'finish'])('partial recovery %s failure keeps the original hold and journal path without false completion', async mode => {
    const { plan, detail } = await partialFixture(), before = JSON.stringify(f.db)
    if (mode === 'material') plan.characters[0].fields.reloadKeys = 999
    if (mode === 'fields') detail.units[1].fields!.push('not-original')
    if (mode === 'neither') { detail.resumable = false; detail.units[1].state = 'other' }
    if (mode === 'deletion') detail.units[1].kind = 'deletion'
    if (mode === 'transaction') plan.transaction = 'other'
    if (mode === 'writer') f.recoveryWrite.mockRejectedValue(new Error('write failed'))
    f.confirm.mockResolvedValue(false)
    let finishes = 0
    script({ '/recovery': () => reply([{ transaction: 'tx', phase: 'saving' }]), '/plan': () => reply(plan),
        '/finish': () => ++finishes === 1 || mode === 'finish' ? reply({ code: 'NAS_SYNC_PARTIAL', error: 'partial', detail }, 400) : reply({ state: 'applied' }) })
    await expect(recoverSync()).rejects.toThrow()
    expect(get(syncSaveHold)).toBe(true); expect(f.storage.syncTransaction).toBeUndefined()
    expect(f.request.mock.calls.some(([p]) => p === '/arm' || p === '/hold')).toBe(false)
    if (mode !== 'finish') expect(JSON.stringify(f.db)).toBe(before)
})

test('live retry saves already-applied missing metadata through the running save runtime; no startup writer or replacement', async () => {
    const { plan, detail } = await partialFixture()
    plan.phase = 'prepared'
    script({ '/plan': () => reply(plan), '/arm': () => reply({ ready: true }), '/finish': () => reply({ code: 'NAS_SYNC_PARTIAL', error: 'partial', detail }, 400) })
    expect((await applySync()).state).toBe('finish-pending')
    const ref = f.db.characters[1], applied = JSON.stringify(f.db)
    plan.phase = 'saving'; let finishes = 0
    script({ '/plan': () => reply(plan), '/finish': () => ++finishes === 1 ? reply({ code: 'NAS_SYNC_PARTIAL', error: 'partial', detail }, 400) : reply({ state: 'applied' }) })
    expect((await retrySyncApply()).state).toBe('applied')
    expect(f.db.characters[1]).toBe(ref); expect(JSON.stringify(f.db)).toBe(applied); expect(f.recoveryWrite).not.toHaveBeenCalled()
    expect(f.save).toHaveBeenLastCalledWith(expect.objectContaining({ characters: ['off-screen'], chats: [], syncOwned: true, flushServer: 'canonical' }))
    expect(get(syncSaveHold)).toBe(false)
})

test('live retry refuses newer off-screen unsaved edits even when the selected-character tracker missed them', async () => {
    const { plan, detail } = await partialFixture()
    plan.phase = 'prepared'
    script({ '/plan': () => reply(plan), '/arm': () => reply({ ready: true }), '/finish': () => reply({ code: 'NAS_SYNC_PARTIAL', error: 'partial', detail }, 400) })
    expect((await applySync()).state).toBe('finish-pending')
    f.db.characters[1].reloadKeys = 777; f.tracked = null
    const before = JSON.stringify(f.db), saves = f.save.mock.calls.length
    plan.phase = 'saving'
    expect((await retrySyncApply()).state).toBe('finish-pending')
    expect(JSON.stringify(f.db)).toBe(before); expect(f.save).toHaveBeenCalledTimes(saves)
    expect(get(syncSaveHold)).toBe(true); expect(f.recoveryWrite).not.toHaveBeenCalled(); expect(f.confirm).not.toHaveBeenCalled()
})

test.each(['unchanged', 'already-applied', 'third-name', 'third-extra-key', 'third-settings'])('startup fresh baseline %s is checked before writing or advancing completion', async mode => {
    const { plan, detail } = await partialFixture(), raw = JSON.parse(JSON.stringify(f.db))
    if (mode === 'already-applied') Object.assign(raw.characters[1], plan.characters[0].fields)
    if (mode === 'third-name') raw.characters[1].name = 'new canonical edit'
    if (mode === 'third-extra-key') raw.characters[1].newUnsavedField = 'must not remove'
    if (mode === 'third-settings') raw.aiModel = 'must not overwrite'
    const rawBefore = JSON.stringify(raw), rejected = mode.startsWith('third-')
    let finishes = 0
    script({ '/recovery': () => reply([{ transaction: 'tx', phase: 'saving' }]), '/plan': () => reply(plan),
        '/finish': () => ++finishes === 1 ? reply({ code: 'NAS_SYNC_PARTIAL', error: 'partial', detail }, 400) : reply({ state: 'applied' }) })
    f.recoveryWrite.mockImplementation(async (_scope: any, validate: (db: any) => Promise<void>) => { await validate(raw) })
    f.confirm.mockResolvedValue(false)
    if (rejected) {
        await expect(recoverSync()).rejects.toThrow('canonical data changed')
        expect(get(syncSaveHold)).toBe(true); expect(finishes).toBe(1)
    } else { await recoverSync(); expect(get(syncSaveHold)).toBe(false); expect(finishes).toBe(2) }
    expect(JSON.stringify(raw)).toBe(rawBefore); expect(f.storage.syncTransaction).toBeUndefined()
})

test('startup does not replace an edit that arrives during plan materialization', async () => {
    const { plan, detail } = await partialFixture()
    f.confirm.mockResolvedValue(false)
    script({ '/recovery': () => reply([{ transaction: 'tx', phase: 'saving' }]),
        '/plan': () => { f.db.characters[1].name = 'local edit during await'; return reply(plan) },
        '/finish': () => reply({ code: 'NAS_SYNC_PARTIAL', error: 'partial', detail }, 400) })
    await expect(recoverSync()).rejects.toThrow('state changed')
    expect(f.db.characters[1].name).toBe('local edit during await'); expect(f.recoveryWrite).not.toHaveBeenCalled()
    expect(get(syncSaveHold)).toBe(true)
})

test('startup refuses a theme whose local layout cannot reproduce the originally armed hash', async () => {
    const { hashLocalJson } = await import('../../shared/play-set/protocol'), { plan, detail } = await partialFixture()
    plan.characters = []; plan.settings = { themePresets: [{ name: 'theme', zoomsize: 100 }] }
    f.db.themePresets = [{ name: 'theme', zoomsize: 135 }]
    detail.units = [{ kind: 'setting', id: 'themePresets', state: 'before', expectedHash: await hashLocalJson(plan.settings.themePresets), beforeHash: null, currentHash: null }] as any
    f.confirm.mockResolvedValue(false)
    script({ '/recovery': () => reply([{ transaction: 'tx', phase: 'saving' }]), '/plan': () => reply(plan), '/finish': () => reply({ code: 'NAS_SYNC_PARTIAL', error: 'partial', detail }, 400) })
    await expect(recoverSync()).rejects.toThrow('does not match the armed version')
    expect(f.recoveryWrite).not.toHaveBeenCalled(); expect(f.db.themePresets[0].zoomsize).toBe(135); expect(get(syncSaveHold)).toBe(true)
})

test('startup chat reconstruction compares the JSON arm echo, dropping transient undefined fields without removing chat state', async () => {
    const { hashLocalJson } = await import('../../shared/play-set/protocol'), { plan, detail } = await partialFixture()
    plan.characters = []; const chat = { ...chatA(), scriptstate: { n: 2 }, memoryData: { data: 'kept memory' } }
    plan.chats = [{ characterId: 'card', chat, update: true, root: 'A', head: 'h' }]
    detail.units = [{ kind: 'chat', id: 'A', characterId: 'card', state: 'before', fields: Object.keys(chat), expectedHash: await hashLocalJson(chat), currentHash: await hashLocalJson(chatA()), beforeHash: await hashLocalJson(chatA()) }] as any
    f.normalize = (value: any) => ({ ...value, risuBardWikiReboot: undefined, activeStreamingDisplayOptimizationMode: undefined })
    let finishes = 0
    script({ '/recovery': () => reply([{ transaction: 'tx', phase: 'saving' }]), '/plan': () => reply(plan),
        '/finish': () => ++finishes === 1 ? reply({ code: 'NAS_SYNC_PARTIAL', error: 'partial', detail }, 400) : reply({ state: 'applied' }) })
    const ref = f.db.characters[0].chats[0]
    await recoverSync()
    expect(f.db.characters[0].chats[0]).toBe(ref); expect(ref.scriptstate.n).toBe(2); expect(ref.memoryData.data).toBe('kept memory')
    expect(f.recoveryWrite).toHaveBeenCalledWith(expect.objectContaining({ chats: [['card', 'A']] }), expect.any(Function))
    expect(f.confirm).not.toHaveBeenCalled(); expect(get(syncSaveHold)).toBe(false)
})

test('live chat retry retains undefined runtime fields and nested values while checking the exact original JSON echo', async () => {
    const { hashLocalJson } = await import('../../shared/play-set/protocol'), { plan, detail } = await partialFixture()
    plan.characters = []; plan.phase = 'prepared'
    const chat = { ...chatA(), scriptstate: { n: 2 } }
    plan.chats = [{ characterId: 'card', chat, update: true, root: 'A', head: 'h' }]
    detail.units = [{ kind: 'chat', id: 'A', characterId: 'card', state: 'before', fields: Object.keys(chat), expectedHash: await hashLocalJson(chat), currentHash: await hashLocalJson(chatA()), beforeHash: await hashLocalJson(chatA()) }] as any
    f.normalize = (value: any) => ({ ...value, risuBardWikiReboot: undefined, activeStreamingDisplayOptimizationMode: undefined })
    script({ '/plan': () => reply(plan), '/arm': () => reply({ ready: true }), '/finish': () => reply({ code: 'NAS_SYNC_PARTIAL', error: 'partial', detail }, 400) })
    expect((await applySync()).state).toBe('finish-pending')
    f.db.characters[0].chats[0].scriptstate.transient = undefined
    plan.phase = 'saving'; let finishes = 0
    script({ '/plan': () => reply(plan), '/finish': () => ++finishes === 1 ? reply({ code: 'NAS_SYNC_PARTIAL', error: 'partial', detail }, 400) : reply({ state: 'applied' }) })
    expect((await retrySyncApply()).state).toBe('applied')
    expect(f.save).toHaveBeenLastCalledWith(expect.objectContaining({ chats: [['card', 'A']], syncOwned: true }))
    expect(f.db.characters[0].chats[0].scriptstate.n).toBe(2); expect(f.recoveryWrite).not.toHaveBeenCalled()
})

test('startup validates the raw legacy chat body before saving; normalizing missing default fields cannot change its canonical hash', async () => {
    const { hashLocalJson } = await import('../../shared/play-set/protocol'), { plan, detail } = await partialFixture()
    const legacy = { id: 'A', name: 'A', message: [{ role: 'char', data: 'old legacy body' }] }
    const expected = { ...legacy, note: '', localLore: [], scriptstate: { n: 2 } }
    plan.characters = []; plan.chats = [{ characterId: 'card', chat: expected, update: true, root: 'A', head: 'h' }]
    detail.units = [{ kind: 'chat', id: 'A', characterId: 'card', state: 'before', fields: Object.keys(expected), expectedHash: await hashLocalJson(expected), currentHash: await hashLocalJson(legacy), beforeHash: await hashLocalJson(legacy) }] as any
    const raw = { characters: [{ chaId: 'card', chats: [{ id: 'A', name: 'A', _stub: true }] }] }
    f.storage.fetchRawChatContent.mockResolvedValue(legacy)
    f.recoveryWrite.mockImplementation(async (_scope: any, validate: (db: any) => Promise<void>) => { await validate(raw) })
    let finishes = 0
    script({ '/recovery': () => reply([{ transaction: 'tx', phase: 'saving' }]), '/plan': () => reply(plan),
        '/finish': () => ++finishes === 1 ? reply({ code: 'NAS_SYNC_PARTIAL', error: 'partial', detail }, 400) : reply({ state: 'applied' }) })
    await recoverSync()
    expect(f.storage.fetchRawChatContent).toHaveBeenCalledWith('card', 0, 'A'); expect(f.confirm).not.toHaveBeenCalled()
    expect(f.db.characters[0].chats[0].scriptstate.n).toBe(2); expect(get(syncSaveHold)).toBe(false)
})

test('startup pre-write rejection restores memory before a user holds recovery, so opening the app cannot autosave an uncommitted plan', async () => {
    const { plan, detail } = await partialFixture(), before = JSON.stringify(f.db), selected = f.db.characters[0]
    f.recoveryWrite.mockRejectedValue(Object.assign(new Error('validation failed before write'), { persisted: false }))
    f.confirm.mockResolvedValue(true)
    const hold = vi.fn(() => { expect(JSON.stringify(f.db)).toBe(before); return reply({ held: true }) })
    script({ '/recovery': () => reply([{ transaction: 'tx', phase: 'saving' }]), '/plan': () => reply(plan),
        '/finish': () => reply({ code: 'NAS_SYNC_PARTIAL', error: 'partial', detail }, 400), '/hold': hold })
    await recoverSync()
    expect(JSON.stringify(f.db)).toBe(before); expect(f.db.characters[0]).toBe(selected)
    expect(hold).toHaveBeenCalledOnce(); expect(f.save).not.toHaveBeenCalled()
    expect(get(syncSaveHold)).toBe(false); expect(f.storage.syncTransaction).toBeUndefined()
})

test('startup uncertain write keeps applied memory and the original hold rather than rewinding a possibly persisted change', async () => {
    const { plan, detail, fields } = await partialFixture()
    f.recoveryWrite.mockRejectedValue(Object.assign(new Error('patch response lost'), { persisted: true }))
    f.confirm.mockResolvedValue(false)
    script({ '/recovery': () => reply([{ transaction: 'tx', phase: 'saving' }]), '/plan': () => reply(plan),
        '/finish': () => reply({ code: 'NAS_SYNC_PARTIAL', error: 'partial', detail }, 400) })
    await expect(recoverSync()).rejects.toThrow('patch response lost')
    expect(f.db.characters[1]).toMatchObject(fields); expect(get(syncSaveHold)).toBe(true)
    expect(f.storage.syncTransaction).toBeUndefined(); expect(f.request.mock.calls.some(([p]) => p === '/hold' || p === '/arm')).toBe(false)
})


test('a deleted chat persists while its off-screen character is pending and absent from metadata updates', async () => {
    f.db.characters.push({ chaId: 'pending-card', name: '로컬 수정 보존', desc: '대기 중인 메타데이터', chatPage: 0,
        chats: [{ id: 'deleted-chat', name: '지울 대화', message: [{ role: 'char', data: '삭제 전 본문' }] },
            { id: 'retained-chat', name: '남길 대화', draftText: '보존할 초안', message: [{ role: 'user', data: '보존할 본문' }] }] })
    const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))
    const before = clone(f.db), saved = clone(f.db)
    const pending = [{ key: 'library\ncharacter\npending-card', reason: 'local-edit' }]
    const plan = basePlan({ settings: {}, pluginEnabled: null, modules: [], plugins: [], characters: [], chats: [],
        deletions: [{ kind: 'chat', characterId: 'pending-card', id: 'deleted-chat' }], pending })
    // Immediate saves persist only explicitly tracked characters; merely mutating an off-screen chat list does not track its owner.
    f.save.mockImplementation(async (options: any) => {
        if (!options?.syncOwned) return
        for (const id of options.characters ?? []) {
            const index = saved.characters.findIndex((c: any) => c.chaId === id)
            saved.characters[index] = clone(f.db.characters.find((c: any) => c.chaId === id))
        }
    })
    script({ '/plan': () => reply(plan), '/arm': () => reply({ ready: true }), '/finish': () => {
        const exists = saved.characters[1].chats.some((c: any) => c.id === 'deleted-chat')
        return exists ? reply({ error: 'Part of the sync apply may have been saved; recovery retained', code: 'NAS_SYNC_PARTIAL' }, 400)
            : reply({ state: 'applied', pending, keptDeletions: [] })
    } })
    const result = await applySync()
    expect(result.state).toBe('applied-pending')
    expect(result.pending).toEqual(pending)
    expect(saved.characters[1].chats.map((c: any) => c.id)).toEqual(['retained-chat'])
    expect(saved.characters[1]).toEqual({ ...before.characters[1], chats: [before.characters[1].chats[1]] })
    expect(saved.characters[0]).toEqual(before.characters[0])
    expect(get(selectedCharID)).toBe(0)
    expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false)
    expect(f.storage.syncTransaction).toBeUndefined()
})
