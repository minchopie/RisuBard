// RisuBard 2026-12-07 「대화 NAS 백업」 client: transfer-sync/chatBackup.ts and nasSync.ts applyChatRows (the NAS sync apply steps for
// chat rows only). Same mocks as nasSync.test.ts; the live database is a Proxy tree like Svelte rune state.
import { beforeEach, test, expect, vi } from 'vitest'
import { get, writable } from 'svelte/store'
const f = vi.hoisted(() => ({ db: {} as any, request: vi.fn(), save: vi.fn(), unavailable: vi.fn(), storage: { syncTransaction: undefined as string | undefined }, tracked: null as any }))
vi.mock('./globalApi.svelte', () => ({ forageStorage: { Init: async () => {}, realStorage: Object.assign(f.storage, { syncRequest: (...args: any[]) => f.request(...args) }) }, requestImmediateSave: (...args: any[]) => f.save(...args), checkCharOrder: () => {}, pendingTrackedChanges: () => f.tracked }))
vi.mock('./storage/database.svelte', () => ({ getDatabase: () => f.db, normalizeChat: (chat: any) => ({ ...chat, normalized: true }) }))
vi.mock('./storage/chatStorage', () => ({ ensureChatHydrated: async (chats: any[], index: number) => chats[index] }))
vi.mock('./storage/syncRecoveryWriter', () => ({ writePartialSyncResume: vi.fn() }))
vi.mock('./alert', () => ({ alertConfirm: vi.fn() }))
vi.mock('./transfer-sync/playTransfer', () => ({ transferUnavailable: () => f.unavailable() }))
vi.mock('./transfer-sync/chatDeviceLabel', () => ({ thisDeviceKind: () => 'tablet', refreshChatDeviceLabelsIfShown: () => {} }))
vi.mock('./stores.svelte', () => ({ selectedCharID: writable(0) }))
vi.mock('./polyfill', async () => { const rfdc = (await import('rfdc')).default({ circles: true }); return { safeStructuredClone: (v: any) => { try { return structuredClone(v) } catch { return rfdc(v) } } } })
import { uploadChatBackup, receiveChatBackup, revertChatBackup, resumeChatBackup, setAsideChatBackup, chatBackupResultText, chatBackupLabel, chatBackupUploadText, restorePointLabel, chatBackupProgressText } from './transfer-sync/chatBackup'
import { transferBusy, syncSaveHold, chatBackupRunning } from './transfer-sync/transferState'
import { doingChat } from './process/generationState'

const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
const stateLike = <T>(value: T): T => (value && typeof value === 'object') ? new Proxy(Array.isArray(value) ? (value as any).map(stateLike) : Object.fromEntries(Object.entries(value as any).map(([k, v]) => [k, stateLike(v)])), {}) as T : value
const local = () => stateLike({ aiModel: 'local', characters: [{ chaId: 'card', name: '카드', desc: '카드 본문', chatPage: 1, chats: [{ id: 'A', name: 'A', message: [{ role: 'char', data: '이 기기 A' }] }, { id: 'B', name: 'B', message: [{ role: 'char', data: 'B' }], draftText: '초안' }] }] })
const prepared = () => ({ transaction: 'tx', kind: 'receive', summary: { replaced: 1, added: 1, unchanged: 0, notSelected: 0, missingMedia: 0, skippedCharacters: [], skippedChats: [] },
    chats: [{ characterId: 'card', action: 'replace', chat: { id: 'A', name: 'A', message: [{ role: 'char', data: 'NAS A' }, { role: 'user', data: '이어서' }] } }, { characterId: 'card', action: 'add', chat: { id: 'C', name: 'C', message: [{ role: 'char', data: 'NAS C' }] } }] })
const script = (handlers: Record<string, (init?: RequestInit) => Response | Promise<Response>>) => f.request.mockImplementation(async (path: string, init?: RequestInit) => { const h = handlers[path]; if (!h) throw new Error('unexpected ' + path); return h(init) })
const body = (init?: RequestInit) => JSON.parse(init!.body as string)
beforeEach(() => {
    f.db = local(); f.request.mockReset(); f.save.mockReset(); f.save.mockResolvedValue(undefined); f.unavailable.mockReturnValue(false); f.storage.syncTransaction = undefined; f.tracked = null
    transferBusy.set(false); syncSaveHold.set(false)
})

test('receive: prepare, then arm before any change; the same chat is replaced in place, a new one is added, saved under the transaction, finished', async () => {
    const order: string[] = [], chatRef = f.db.characters[0].chats[0]
    script({
        '/chat-backup/prepare': init => { order.push('prepare'); expect(body(init)).toEqual({ name: 'n.risuchats', targets: { card: 'card' } }); return reply(prepared()) },
        '/chat-backup/arm': init => { order.push('arm'); expect(f.db.characters[0].chats[0].message[0].data).toBe('이 기기 A'); expect(body(init).chats.map((r: any) => [r.characterId, r.chat.id, r.chat.normalized])).toEqual([['card', 'A', true], ['card', 'C', true]]); return reply({ ready: true }) },
        '/finish': init => { order.push('finish'); expect(body(init)).toEqual({ transaction: 'tx', confirmed: true }); return reply({ state: 'applied', chats: 2 }) },
    })
    f.save.mockImplementation(async (options: any) => { order.push(options?.chats ? 'save-chats' : 'save'); if (options?.chats) { expect(options).toMatchObject({ syncOwned: true, chats: [['card', 'A'], ['card', 'C']] }); expect(f.storage.syncTransaction).toBe('tx'); expect(get(syncSaveHold)).toBe(true) } })
    const outcome = await receiveChatBackup('n.risuchats', { card: 'card' })
    expect(outcome).toMatchObject({ state: 'applied', summary: { replaced: 1, added: 1 } })
    expect(order).toEqual(['save', 'prepare', 'save', 'arm', 'save-chats', 'finish'])
    const chats = f.db.characters[0].chats
    expect(chats[0]).toBe(chatRef) // the open chat object stays bound
    expect(chats.map((c: any) => [c.id, c.message[0].data])).toEqual([['A', 'NAS A'], ['B', 'B'], ['C', 'NAS C']])
    expect(chats[1].draftText).toBe('초안') // a chat the backup does not have is untouched
    expect(f.db.characters[0]).toMatchObject({ name: '카드', desc: '카드 본문', chatPage: 1 }); expect(f.db.aiModel).toBe('local') // card and settings untouched
    expect(f.storage.syncTransaction).toBeUndefined(); expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false)
})

test('Codex R1: a planned chat edited while arming releases the armed apply by the server verdict; nothing is changed', async () => {
    const finish = vi.fn((init?: RequestInit) => { expect(body(init).confirmed).toBe(false); return reply({ state: 'rolled-back' }) })
    script({ '/chat-backup/prepare': () => reply(prepared()), '/chat-backup/arm': () => { f.tracked = { character: [], chat: [['card', 'A']], root: false, botPreset: false, modules: false, plugins: false, pluginCustomStorage: false }; return reply({ ready: true }) }, '/finish': finish })
    expect(await receiveChatBackup('n.risuchats')).toMatchObject({ state: 'deferred' })
    expect(finish).toHaveBeenCalledTimes(1); expect(f.db.characters[0].chats[0].message[0].data).toBe('이 기기 A'); expect(f.db.characters[0].chats).toHaveLength(2)
    expect(f.save.mock.calls.some(([options]) => options?.chats)).toBe(false)
    expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false); expect(f.storage.syncTransaction).toBeUndefined()
})

test('a failed save is rewound only after the server proves nothing was saved', async () => {
    const before = JSON.stringify(f.db)
    script({ '/chat-backup/prepare': () => reply(prepared()), '/chat-backup/arm': () => reply({ ready: true }), '/finish': init => { expect(body(init).confirmed).toBe(false); return reply({ state: 'rolled-back' }) } })
    f.save.mockImplementation(async (options: any) => { if (options?.chats) throw new Error('disk full') })
    expect(await receiveChatBackup('n.risuchats')).toMatchObject({ state: 'save-failed' })
    expect(JSON.stringify(f.db)).toBe(before)
    expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false)
})

test('an unknown outcome keeps the save hold and the busy state for startup recovery; a lost arm response never releases', async () => {
    script({ '/chat-backup/prepare': () => reply(prepared()), '/chat-backup/arm': () => reply({ ready: true }), '/finish': () => reply({ error: 'down' }, 503) })
    expect(await receiveChatBackup('n.risuchats')).toMatchObject({ state: 'finish-pending' })
    expect(get(syncSaveHold)).toBe(true); expect(get(transferBusy)).toBe(true); expect(f.storage.syncTransaction).toBeUndefined()
    transferBusy.set(false); syncSaveHold.set(false); f.db = local()
    const finish = vi.fn(() => reply({ state: 'rolled-back' }))
    script({ '/chat-backup/prepare': () => reply(prepared()), '/chat-backup/arm': () => { throw new Error('arm response lost') }, '/finish': finish })
    expect(await receiveChatBackup('n.risuchats')).toMatchObject({ state: 'finish-pending' })
    expect(finish).not.toHaveBeenCalled(); expect(get(syncSaveHold)).toBe(true)
    expect(f.db.characters[0].chats[0].message[0].data).toBe('이 기기 A')
})

test('released without any change: the server answered REPLAN, another task started, or a planned chat was edited meanwhile', async () => {
    const finish = vi.fn((init?: RequestInit) => { expect(body(init).confirmed).toBe(false); return reply({ state: 'rolled-back' }) })
    script({ '/chat-backup/prepare': () => reply(prepared()), '/chat-backup/arm': () => reply({ error: '바뀌었어요', code: 'CHAT_BACKUP_REPLAN' }, 409), '/finish': finish })
    expect(await receiveChatBackup('n.risuchats')).toMatchObject({ state: 'deferred' })
    expect(finish).toHaveBeenCalledTimes(1); expect(get(syncSaveHold)).toBe(false); expect(get(transferBusy)).toBe(false)
    f.tracked = { character: [], chat: [['card', 'A']], root: false, botPreset: false, modules: false, plugins: false, pluginCustomStorage: false }
    f.request.mockClear()
    script({ '/chat-backup/prepare': () => reply(prepared()), '/finish': finish })
    expect(await receiveChatBackup('n.risuchats')).toMatchObject({ state: 'deferred' })
    expect(f.request.mock.calls.some(([path]) => path === '/chat-backup/arm')).toBe(false)
    f.tracked = null
    transferBusy.set(true) // another transfer or sync apply is running
    await expect(receiveChatBackup('n.risuchats')).rejects.toThrow(/끝난 뒤/)
    await expect(uploadChatBackup()).rejects.toThrow(/끝난 뒤/)
    transferBusy.set(false); doingChat.set(true) // a generation is running
    await expect(uploadChatBackup()).rejects.toThrow(/끝난 뒤/)
    doingChat.set(false)
    expect(f.db.characters[0].chats[0].message[0].data).toBe('이 기기 A')
})

test('Codex R2: a leftover generation/Wiki mark on another chat does not block; on a planned chat it holds the rows back without any change', async () => {
    f.db.characters[0].chats[1].risuBardWikiReboot = true // chat B, not in the backup rows
    script({ '/chat-backup/upload': () => reply({ name: 'x.risuchats', createdAt: 1 }) })
    expect(await uploadChatBackup()).toMatchObject({ name: 'x.risuchats' })
    script({ '/chat-backup/prepare': () => reply(prepared()), '/chat-backup/arm': () => reply({ ready: true }), '/finish': () => reply({ state: 'applied' }) })
    expect(await receiveChatBackup('n.risuchats')).toMatchObject({ state: 'applied' })
    f.db = local(); f.db.characters[0].chats[0].isStreaming = true // chat A is one of the rows
    const finish = vi.fn(() => reply({ state: 'rolled-back' }))
    f.request.mockClear()
    script({ '/chat-backup/prepare': () => reply(prepared()), '/finish': finish })
    expect(await receiveChatBackup('n.risuchats')).toMatchObject({ state: 'deferred' })
    expect(f.request.mock.calls.some(([path]) => path === '/chat-backup/arm')).toBe(false); expect(finish).toHaveBeenCalledTimes(1)
    expect(f.db.characters[0].chats[0].message[0].data).toBe('이 기기 A')
})

test('upload sends only this device kind; an empty plan applies nothing; revert uses the same apply', async () => {
    script({ '/chat-backup/upload': init => { expect(body(init)).toEqual({ device: { kind: 'tablet' } }); return reply({ name: 'x.risuchats', createdAt: 1 }) } })
    expect(await uploadChatBackup()).toEqual({ name: 'x.risuchats', createdAt: 1 })
    expect(f.save).toHaveBeenCalledWith({ flushServer: 'canonical', rejectOnFailure: true })
    script({ '/chat-backup/prepare': () => reply({ empty: true, summary: { replaced: 0, added: 0, unchanged: 3, notSelected: 0, missingMedia: 0, skippedCharacters: [], skippedChats: [] } }) })
    expect(await receiveChatBackup('n.risuchats')).toMatchObject({ state: 'empty' })
    expect(f.request.mock.calls.some(([path]) => path === '/chat-backup/arm')).toBe(false)
    script({ '/chat-backup/revert': init => { expect(body(init)).toEqual({ id: 'rp' }); return reply({ ...prepared(), chats: [prepared().chats[0]] }) }, '/chat-backup/arm': () => reply({ ready: true }), '/finish': () => reply({ state: 'applied' }) })
    expect(await revertChatBackup('rp')).toMatchObject({ state: 'applied' })
})

test('Codex R7: the upload and a receive/revert (preparation through apply) mark chatBackupRunning, cleared however they end', async () => {
    chatBackupRunning.set(false)
    const seen: boolean[] = []
    script({ '/chat-backup/upload': () => { seen.push(get(chatBackupRunning)); return reply({ name: 'x.risuchats', createdAt: 1 }) } })
    await uploadChatBackup(); expect(get(chatBackupRunning)).toBe(false)
    script({ '/chat-backup/prepare': () => { seen.push(get(chatBackupRunning)); return reply(prepared()) }, '/chat-backup/arm': () => { seen.push(get(chatBackupRunning)); return reply({ ready: true }) }, '/finish': () => reply({ state: 'applied' }) })
    expect(await receiveChatBackup('n.risuchats')).toMatchObject({ state: 'applied' }); expect(get(chatBackupRunning)).toBe(false)
    script({ '/chat-backup/upload': () => { seen.push(get(chatBackupRunning)); throw new Error('network') } })
    await expect(uploadChatBackup()).rejects.toThrow('network'); expect(get(chatBackupRunning)).toBe(false)
    expect(seen).toEqual([true, true, true, true])
    chatBackupRunning.set(true) // a second one is refused while one runs
    await expect(uploadChatBackup()).rejects.toThrow(/끝난 뒤/); await expect(revertChatBackup('rp')).rejects.toThrow(/끝난 뒤/)
    expect(get(chatBackupRunning)).toBe(true); chatBackupRunning.set(false)
})
test('Codex R8: 「이어서 마무리」 and 「마무리하지 않고 정리」 also mark chatBackupRunning (one at a time), cleared however they end', async () => {
    chatBackupRunning.set(false)
    const seen: boolean[] = []
    script({ '/chat-backup/resume': () => { seen.push(get(chatBackupRunning)); return reply({ state: 'applied' }) }, '/chat-backup/abandon': () => { seen.push(get(chatBackupRunning)); throw new Error('network') } })
    expect(await resumeChatBackup('tx')).toEqual({ state: 'applied' }); expect(get(chatBackupRunning)).toBe(false)
    await expect(setAsideChatBackup('tx')).rejects.toThrow('network'); expect(get(chatBackupRunning)).toBe(false)
    expect(seen).toEqual([true, true])
    chatBackupRunning.set(true)
    await expect(resumeChatBackup('tx')).rejects.toThrow(/끝난 뒤/); expect(get(chatBackupRunning)).toBe(true)
    chatBackupRunning.set(false)
})
test('texts: list row, result summary with skips and missing pictures, restore point, progress', () => {
    expect(chatBackupLabel({ name: 'n', createdAt: Date.parse('2026-12-07T09:30:00Z'), device: { kind: 'tablet', name: '' }, characterCount: 3, chatCount: 12, bytes: 45_200_000 })).toMatch(/^태블릿 · .+ · 캐릭터 3 · 대화 12 · 45\.2 MB$/)
    expect(chatBackupLabel({ name: 'bad.risuchats', createdAt: null, damaged: true })).toBe('읽을 수 없는 백업 · bad.risuchats')
    expect(chatBackupLabel({ name: 'half.risuchats', createdAt: null, damaged: true, incomplete: true })).toContain('목록 정보가 없는 파일')
    expect(chatBackupUploadText({ name: 'n', createdAt: 1, device: { kind: 'pc', name: '' }, characterCount: 1, chatCount: 1, bytes: 1, skipped: [{ chaId: 'A', chatId: 'old', name: '옛 대화', reason: 'play-context' }] })).toContain('올리지 않은 대화 1개: 옛 대화(예전 방식으로 가져온 플레이 세트 대화')
    const text = chatBackupResultText({ state: 'applied', summary: { replaced: 2, added: 1, unchanged: 4, notSelected: 0, missingMedia: 3, skippedCharacters: [{ chaId: 'X', name: '없는 카드', chats: 2 }], skippedChats: [{ characterId: 'A', chatId: 'z', reason: 'other-character' }, { characterId: 'A', chatId: 'y', name: '진행 중', reason: 'busy' }] } } as any)
    expect(text).toContain('받기 완료 · 교체 2 · 추가 1 · 그대로 4 · 건너뜀 4')
    expect(text).toContain('건너뜀 · 생성·Wiki 정리 중으로 저장된 대화: 진행 중')
    expect(text).toContain('없는 카드(대화 2)'); expect(text).toContain('그림 3개'); expect(text).toContain('받기 전 백업')
    expect(chatBackupResultText({ state: 'finish-pending' } as any)).toContain('앱을 다시 열면')
    // ver8: which character of this device each backup character went to
    const received = chatBackupResultText({ state: 'applied', summary: { replaced: 0, added: 1, unchanged: 1, notSelected: 1, missingMedia: 0, skippedCharacters: [], skippedChats: [],
        received: [{ chaId: 'S', name: '마물 ver5', target: 'T', targetName: '마물 ver5 (태블릿)', chats: 1 }, { chaId: 'A', name: '카드 A', target: 'A', targetName: '카드 A', chats: 1 }] } } as any)
    expect(received).toContain('받은 캐릭터: 마물 ver5 → 이 기기의 마물 ver5 (태블릿) (대화 1)')
    expect(received).toContain('받은 캐릭터: 카드 A (같은 캐릭터 · 대화 1)')
    expect(received).toContain('고르지 않음 1')
    expect(chatBackupResultText({ state: 'applied', summary: { replaced: 0, added: 1, unchanged: 0, notSelected: 0, missingMedia: 0, skippedCharacters: [], skippedChats: [{ characterId: 'S', chatId: 'c', name: '복사본', reason: 'twice' }], unlinked: 2 } } as any))
        .toMatch(/기억 파일 2개는 받은 카드에 없는 로어를 가리켜요[\s\S]*같은 대화가 이 백업 안에 두 번 있음\(앞의 것만 받음\): 복사본|같은 대화가 이 백업 안에 두 번 있음\(앞의 것만 받음\): 복사본[\s\S]*기억 파일 2개는/)
    expect(restorePointLabel({ id: 'r', kind: 'receive', createdAt: 1, state: 'reverted', replaced: 2, added: 1, source: { device: { kind: 'pc', name: 'DESK' }, createdAt: 1 }, chats: [] })).toMatch(/PC \(DESK\) .* 백업 받기 전 · 바뀐 대화 2 · 추가된 대화 1 · 되돌림$/)
    expect(chatBackupProgressText({ stage: 'upload', bytes: 5_000_000, bytesTotal: 10_000_000, items: 0, itemsTotal: null })).toBe('NAS에 올리는 중 50% (5.0 MB / 10.0 MB)')
    expect(chatBackupProgressText({ stage: 'collect', bytes: 0, bytesTotal: null, items: 3, itemsTotal: 9 })).toBe('대화 모으는 중 3/9')
    expect(chatBackupProgressText(null)).toBeNull()
})

// 2026-12-11 (ver9): 「대화 NAS에 올리기」 removes this device's older backups; the result line says what happened to them.
test('ver9: the upload line says how many older backups of this device were removed, failed to be removed, kept (a receive uses them) or why none were', () => {
    const base = { name: 'n', createdAt: 1, device: { kind: 'pc' as const, name: 'DESKTOP' }, characterCount: 1, chatCount: 2, bytes: 1 }
    const text = chatBackupUploadText({ ...base, prune: { removed: ['a', 'b'], failed: ['c'], kept: ['d'] } } as any)
    expect(text.split('\n')[0]).toMatch(/^올렸어요 · PC \(DESKTOP\) · .+ · 예전 백업 2개 정리 · 정리 실패 1개$/)
    expect(text).toContain('정리하지 못한 예전 백업은 목록에서 「NAS에서 지우기」로 지울 수 있어요')
    expect(text).toContain('받는 중이거나 마무리하지 못한 받기가 쓰는 예전 백업 1개는 남겨 뒀어요')
    expect(chatBackupUploadText({ ...base, prune: { removed: [], failed: [], kept: [] } } as any)).not.toContain('정리')
    expect(chatBackupUploadText({ ...base, prune: { removed: ['a'], failed: [], kept: [] } } as any)).toMatch(/ · 예전 백업 1개 정리$/)
    expect(chatBackupUploadText({ ...base, prune: { removed: [], failed: [], kept: [], stopped: 'verify' } } as any)).toContain('올린 백업을 NAS에서 다시 확인하지 못해 예전 백업은 지우지 않았어요')
    expect(chatBackupUploadText({ ...base, prune: { removed: [], failed: [], kept: [], stopped: 'list' } } as any)).toContain('NAS 목록을 읽지 못해 예전 백업은 정리하지 못했어요')
    expect(chatBackupUploadText({ ...base, prune: { removed: [], failed: [], kept: [], unsure: ['x'] } } as any)).toContain('예전 판이 올린 백업 1개는 이 기기 것인지 확인할 수 없어 남겨 뒀어요') // Codex R1
    expect(chatBackupUploadText(base as any)).toBe(`올렸어요 · ${chatBackupLabel(base as any)}`) // a reply without prune: as before
})
