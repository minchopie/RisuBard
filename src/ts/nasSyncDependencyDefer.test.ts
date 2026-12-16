import { beforeEach, test, expect, vi } from 'vitest'
import { get, writable } from 'svelte/store'
// RisuBard 1.0.2 (user, 2026-12-06 「전부 적용해보자」): a plan that changes what the open chat's request reads is applied only in a
// startup/reopen/manual window, like a plan that targets the open chat itself. Same harness as nasSync.test.ts (mocked server, no NAS).
const f = vi.hoisted(() => ({ db: {} as any, request: vi.fn(), save: vi.fn(), unavailable: vi.fn(), order: vi.fn(), storage: { syncTransaction: undefined as string | undefined, fetchRawChatContent: vi.fn() }, tracked: null as any }))
vi.mock('./globalApi.svelte', () => ({ forageStorage: { Init: async () => {}, realStorage: Object.assign(f.storage, { syncRequest: (...args: any[]) => f.request(...args) }) }, requestImmediateSave: (...args: any[]) => f.save(...args), checkCharOrder: () => f.order(), pendingTrackedChanges: () => f.tracked }))
vi.mock('./storage/database.svelte', () => ({ getDatabase: () => f.db, normalizeChat: (chat: any) => chat }))
vi.mock('./storage/chatStorage', () => ({ ensureChatHydrated: async (chats: any[], index: number) => chats[index] }))
vi.mock('./storage/syncRecoveryWriter', () => ({ writePartialSyncResume: vi.fn() }))
vi.mock('./alert', () => ({ alertConfirm: vi.fn() }))
vi.mock('./transfer-sync/playTransfer', () => ({ transferUnavailable: () => f.unavailable() }))
vi.mock('./stores.svelte', () => ({ selectedCharID: writable(0) }))
vi.mock('./polyfill', () => ({ safeStructuredClone: (v: any) => JSON.parse(JSON.stringify(v)) }))
import { applySync, activeChatDependencyHits, type SyncPlan, type SyncApplyGuard } from './nasSync'
import { selectedCharID } from './stores.svelte'
import { transferBusy, syncSaveHold } from './transferState'

const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
const plan = (overrides: Partial<SyncPlan> = {}): SyncPlan => ({ transaction: 'tx', phase: 'prepared', settings: {}, pluginEnabled: null, modules: [], plugins: [], characters: [], newCharacters: [], chats: [], deletions: [], pending: [], ...overrides })
/** Open chat = card/B (chatPage 1). Runtime module set for it: globalMod, intMod, chatMod, charMod, personaMod + embMod (persona p0). */
const database = () => ({
    aiModel: 'local', enabledModules: ['globalMod', 'nsKey'], moduleIntergration: 'intMod, ', selectedPersona: 0,
    personas: [{ id: 'p0', name: '나', embeddedModule: { id: 'embMod' } }, { id: 'p1', name: '다른 나' }], personaEnabledModules: { p0: ['personaMod'], p1: ['p1Mod'] },
    modules: [...['globalMod', 'intMod', 'chatMod', 'charMod', 'personaMod', 'p1Mod', 'idleMod', 'cpMod'].map(id => ({ id, name: id })), { id: 'nsMod', namespace: 'nsKey', name: 'nsMod' }],
    plugins: [{ name: 'on', script: 'a', enabled: true }, { name: 'off', script: 'b', enabled: false }],
    characters: [
        { chaId: 'card', name: '카드', desc: '로컬', modules: ['charMod'], chatPage: 1, chats: [{ id: 'A', message: [] }, { id: 'B', message: [], modules: ['chatMod'] }] },
        { chaId: 'other', name: '다른 카드', desc: '로컬', chatPage: 0, chats: [{ id: 'C', message: [] }] },
    ],
})
const calls = () => f.request.mock.calls.map(([path]) => path)
function serve(p: SyncPlan) {
    f.request.mockImplementation(async (path: string) => {
        if (path === '/plan') return reply(p)
        if (path === '/arm') return reply({ ready: true })
        if (path === '/finish') return reply({ state: 'applied', pending: [], keptDeletions: [] })
        throw new Error('unexpected ' + path)
    })
}
/** Server stand-in for a deferral: /plan answers, an unconfirmed /finish releases the prepared plan; anything else is a test failure. */
function serveRelease(p: SyncPlan) {
    f.request.mockImplementation(async (path: string) => {
        if (path === '/plan') return reply(p)
        if (path === '/finish') return reply({ state: 'rolled-back' })
        throw new Error('unexpected ' + path)
    })
}
const run = (window: SyncApplyGuard['window'] | null) => applySync(true, undefined, window ? { window, interacted: () => false } : undefined)
beforeEach(() => {
    f.db = database(); f.request.mockReset(); f.save.mockReset(); f.save.mockResolvedValue(undefined); f.unavailable.mockReturnValue(false); f.order.mockReset(); f.tracked = null; f.storage.syncTransaction = undefined
    selectedCharID.set(0); transferBusy.set(false); syncSaveHold.set(false)
})
const DEPENDENT: [string, () => SyncPlan, string[]][] = [
    ['open card fields', () => plan({ characters: [{ chaId: 'card', fields: { chaId: 'card', name: '카드', desc: '원격' }, chatIds: ['A', 'B'] }] }), ['character:card']],
    ['prompt preset (botPresets)', () => plan({ settings: { botPresets: [{ id: 'x' }], botPresetsId: 0 } }), ['settings:botPresets', 'settings:botPresetsId']],
    ['promptSettings', () => plan({ settings: { promptSettings: { argonStableLoreBeforeHistory: false } } }), ['settings:promptSettings']],
    ['toggle presets', () => plan({ settings: { togglePresets: [], customFlags: [], enableCustomFlags: false } }), ['settings:togglePresets', 'settings:customFlags', 'settings:enableCustomFlags']],
    ['toggle values (own root)', () => plan({ settings: { globalChatVariables: { toggle_x: '1' } } }), ['settings:globalChatVariables']],
    ['personas', () => plan({ settings: { personas: [], selectedPersona: 0 } }), ['settings:personas', 'settings:selectedPersona']],
    ['provider / model presets', () => plan({ settings: { aiModel: 'remote', modelPresets: [] } }), ['settings:aiModel', 'settings:modelPresets']],
    ['unknown key (conservative)', () => plan({ settings: { someFutureKey: 1 } }), ['settings:someFutureKey']],
    ['character order (plugins may read it)', () => plan({ settings: { characterOrder: ['other', 'card'] } }), ['settings:characterOrder']],
    ['lorebook / plugin storage', () => plan({ settings: { loreBook: [], pluginCustomStorage: {} } }), ['settings:loreBook', 'settings:pluginCustomStorage']],
    ['global module', () => plan({ modules: [{ id: 'globalMod', name: 'g2' }] }), ['module:globalMod']],
    ['integration module', () => plan({ modules: [{ id: 'intMod', name: 'i2' }] }), ['module:intMod']],
    ['chat module', () => plan({ modules: [{ id: 'chatMod', name: 'c2' }] }), ['module:chatMod']],
    ['card module', () => plan({ modules: [{ id: 'charMod', name: 'c2' }] }), ['module:charMod']],
    ['persona-enabled module', () => plan({ modules: [{ id: 'personaMod', name: 'p2' }] }), ['module:personaMod']],
    ['persona embedded module id', () => plan({ modules: [{ id: 'embMod', name: 'e2' }] }), ['module:embMod']],
    ['active module deleted', () => plan({ deletions: [{ kind: 'module', id: 'globalMod' }] }), ['module:globalMod']],
    ['module activated by namespace (getModuleByIds)', () => plan({ modules: [{ id: 'nsMod', namespace: 'nsKey', name: 'n2' }] }), ['module:nsMod']],
    ['module whose local copy is activated by namespace, deleted', () => plan({ deletions: [{ kind: 'module', id: 'nsMod' }] }), ['module:nsMod']],
    ['enabled plugin code', () => plan({ plugins: [{ name: 'on', script: 'a2', enabled: true }] }), ['plugin:on']],
    ['plugin switched on (record + flag)', () => plan({ plugins: [{ name: 'off', script: 'b', enabled: true }], pluginEnabled: { on: true, off: true } }), ['plugin:off', 'pluginEnabled:off']],
    ['plugin switched off (flag only)', () => plan({ pluginEnabled: { on: false, off: false } }), ['pluginEnabled:on']],
    ['enabled plugin deleted', () => plan({ deletions: [{ kind: 'plugin', id: 'on' }] }), ['plugin:on']],
]
const NEUTRAL: [string, () => SyncPlan][] = [
    ['another card', () => plan({ characters: [{ chaId: 'other', fields: { chaId: 'other', name: '다른 카드', desc: '원격' }, chatIds: ['C'] }] })],
    ['a new card', () => plan({ newCharacters: [{ chaId: 'new', name: '새 카드', chats: [], chatPage: 0, chatIds: [] } as any] })],
    ['another chat continued elsewhere', () => plan({ chats: [{ characterId: 'other', chat: { id: 'C', message: [{ role: 'user', data: '원격' }] } as any, update: true, root: 'C', head: 'h' }] })],
    ['a sibling chat of the open card', () => plan({ chats: [{ characterId: 'card', chat: { id: 'A', message: [{ role: 'user', data: '원격' }] } as any, update: true, root: 'A', head: 'h' }] })],
    ['an inactive module', () => plan({ modules: [{ id: 'idleMod', name: 'idle2' }, { id: 'p1Mod', name: 'p1' }] })],
    ['a disabled plugin', () => plan({ plugins: [{ name: 'off', script: 'b2', enabled: false }], pluginEnabled: { on: true, off: false } })],
    ['request-neutral settings', () => plan({ settings: { appSkins: [], messageSound: true, customSounds: [], bardPainterStyles: [], personaBuilderPromptPresets: [] } })],
    ['another card deleted / an inactive module deleted / a disabled plugin deleted', () => plan({ deletions: [{ kind: 'character', id: 'other' }, { kind: 'module', id: 'idleMod' }, { kind: 'plugin', id: 'off' }] })],
]

test.each(DEPENDENT)('dependency of the open chat: %s → deferred in a foreground window, nothing armed or mutated, the plan released', async (_name, make, hits) => {
    const p = make()
    expect(activeChatDependencyHits(p).sort()).toEqual([...hits].sort())
    serveRelease(p)
    const before = JSON.stringify(f.db)
    const result = await run('foreground')
    expect(result.state).toBe('deferred-active-chat'); expect(result.deferred).toEqual(['active-chat'])
    expect(calls()).toEqual(['/plan', '/finish'])
    expect(JSON.parse(f.request.mock.calls[1][1].body)).toMatchObject({ transaction: 'tx', confirmed: false }) // released (prepared → rolled back on the server)
    expect(JSON.stringify(f.db)).toBe(before); expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false)
})

test.each(DEPENDENT)('dependency of the open chat: %s → applied in startup, reopen and manual windows and without a guard', async (_name, make) => {
    for (const window of ['startup', 'reopen', 'manual', null] as const) {
        f.db = database(); f.request.mockReset(); serve(make())
        const result = await run(window)
        expect(result.state).toBe('applied'); expect(calls()).toEqual(['/plan', '/arm', '/finish'])
    }
})

test.each(NEUTRAL)('not a dependency of the open chat: %s → applied in a foreground window as before', async (_name, make) => {
    const p = make()
    expect(activeChatDependencyHits(p)).toEqual([])
    serve(p)
    const result = await run('foreground')
    expect(result.state).toBe('applied'); expect(calls()).toEqual(['/plan', '/arm', '/finish'])
})
test('no chat open (no character selected, or a character without chats): nothing counts and a dependency plan applies in a foreground window as before', async () => {
    const p = plan({ settings: { botPresets: [], promptSettings: {} }, modules: [{ id: 'globalMod', name: 'g2' }], plugins: [{ name: 'on', script: 'a2', enabled: true }] })
    selectedCharID.set(-1)
    expect(activeChatDependencyHits(p)).toEqual([])
    serve(p); expect((await run('foreground')).state).toBe('applied')
    f.db = database(); f.db.characters[0].chats = []; f.request.mockReset(); selectedCharID.set(0)
    expect(activeChatDependencyHits(p)).toEqual([])
    serve(p); expect((await run('foreground')).state).toBe('applied')
})

test('the open chat follows the selection: the other card open → its own card counts, the first card does not', () => {
    selectedCharID.set(1)
    expect(activeChatDependencyHits(plan({ characters: [{ chaId: 'card', fields: {}, chatIds: [] }] }))).toEqual([])
    expect(activeChatDependencyHits(plan({ characters: [{ chaId: 'other', fields: {}, chatIds: [] }] }))).toEqual(['character:other'])
    expect(activeChatDependencyHits(plan({ modules: [{ id: 'chatMod' }, { id: 'charMod' }, { id: 'globalMod' }] }))).toEqual(['module:globalMod']) // card/B's own modules are not this chat's
})

test('persona resolution: a chat-bound persona replaces the selected one; a bound persona missing here counts every persona (conservative)', () => {
    f.db.characters[0].chats[1].bindedPersona = 'p1'
    expect(activeChatDependencyHits(plan({ modules: [{ id: 'p1Mod' }, { id: 'personaMod' }, { id: 'embMod' }] }))).toEqual(['module:p1Mod'])
    f.db.characters[0].chats[1].bindedPersona = 'gone'
    expect(activeChatDependencyHits(plan({ modules: [{ id: 'p1Mod' }, { id: 'personaMod' }, { id: 'embMod' }, { id: 'idleMod' }] })).sort()).toEqual(['module:embMod', 'module:p1Mod', 'module:personaMod'])
})

test('a chat bound to a card-scoped persona (personaScopes.ts resolvePersonaById looks there first): its modules count, the global selection does not', () => {
    f.db.characters[0].personas = [{ id: 'cp', name: 'own', embeddedModule: { id: 'cpEmb' } }]; f.db.personaEnabledModules.cp = ['cpMod']
    f.db.characters[0].chats[1].bindedPersona = 'cp'
    expect(activeChatDependencyHits(plan({ modules: [{ id: 'cpMod' }, { id: 'cpEmb' }, { id: 'personaMod' }, { id: 'embMod' }] })).sort()).toEqual(['module:cpEmb', 'module:cpMod'])
})

test('group chat (conservative): a member card of an open group counts like the open card', () => {
    f.db.characters.push({ chaId: 'group', type: 'group', characters: ['other'], chatPage: 0, chats: [{ id: 'G', message: [] }] }); selectedCharID.set(2)
    expect(activeChatDependencyHits(plan({ characters: [{ chaId: 'other', fields: {}, chatIds: [] }, { chaId: 'card', fields: {}, chatIds: [] }] }))).toEqual(['character:other'])
    expect(activeChatDependencyHits(plan({ deletions: [{ kind: 'character', id: 'other' }] }))).toEqual(['character:other'])
})

test('a mixed plan waits as a unit: an unrelated chat bundled with a dependency change is deferred with it (the plan is applied whole)', async () => {
    const p = plan({ settings: { promptSettings: {} }, chats: [{ characterId: 'other', chat: { id: 'C', message: [{ role: 'user', data: '원격' }] } as any, update: true, root: 'C', head: 'h' }] })
    serveRelease(p)
    expect((await run('foreground')).state).toBe('deferred-active-chat')
    expect(f.db.characters[1].chats[0].message).toEqual([])
})

test('no starvation inside the apply: the deferred plan stays on the server, the next foreground window defers it again and the next reopen window applies it (as the open-chat rule)', async () => {
    const p = plan({ settings: { promptSettings: { argonStableLoreBeforeHistory: false } }, characters: [{ chaId: 'card', fields: { chaId: 'card', name: '카드', desc: '원격' }, chatIds: ['A', 'B'] }] })
    let prepared = 0
    f.request.mockImplementation(async (path: string, init?: RequestInit) => {
        if (path === '/plan') { prepared += 1; return reply(p) }
        if (path === '/arm') return reply({ ready: true })
        if (path === '/finish') return reply(JSON.parse(init!.body as string).confirmed ? { state: 'applied', pending: [], keptDeletions: [] } : { state: 'rolled-back' })
        throw new Error('unexpected ' + path)
    })
    expect((await run('foreground')).state).toBe('deferred-active-chat')
    expect((await run('foreground')).state).toBe('deferred-active-chat')
    expect(f.db.characters[0].desc).toBe('로컬'); expect(f.db.promptSettings).toBeUndefined()
    const applied = await run('reopen')
    expect(applied.state).toBe('applied'); expect(prepared).toBe(3)
    expect(f.db.characters[0].desc).toBe('원격'); expect(f.db.promptSettings).toEqual({ argonStableLoreBeforeHistory: false })
    expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false)
})

test('the existing open-chat rule is unchanged and still checked first (its own message)', async () => {
    const p = plan({ chats: [{ characterId: 'card', chat: { id: 'B', message: [{ role: 'user', data: '원격' }] } as any, update: true, root: 'B', head: 'h' }], settings: { promptSettings: {} } })
    serveRelease(p)
    const result = await run('foreground')
    expect(result.state).toBe('deferred-active-chat'); expect(result.error).toContain('열어 둔 대화에 받은 변경이 있어')
    serveRelease(plan({ settings: { promptSettings: {} } }))
    expect((await run('foreground')).error).toContain('열어 둔 대화가 쓰는 설정(카드·프리셋·모듈·플러그인·토글 등)에 받은 변경이 있어')
})
