// 2026-12-16 (1.1.3-ver1): native 1.1.3 story-tree save slots (schema 3: SAVE_FILES + SAVE_MESSAGES, no chat.bin; Story Tree manifest fields)
// across the private transfer modules, next to the v1/v2 slots they already carried. Wire format stays the 1.0.2 slot: the manifest keeps the
// exact 1.0.2 key set (the 1.0.2 parser, compiled here from its Git blob, rejects anything else) and Story Tree fields ride in SAVE_TREE.
// Stock risubard-memory-save(-store).ts write and read the slots; nothing here reaches a NAS or a device.
import { test, expect } from 'vitest'
import { createRequire } from 'node:module'
import { stripTypeScriptTypes } from 'node:module'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, readFile, writeFile, readdir, cp } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, basename, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { snapshotPlaySet } from '../../shared/play-set/snapshot'
import { validateManifest, workspacePath } from '../../shared/play-set/protocol'
import { remapBardRecord, remapBardChat } from '../../shared/play-set/bardIdentity'
import { resolveMemoryWorkspace } from './risubard-memory-workspace'
import { memorySaveWorkspaceId, createMemorySaveSlot, listMemorySaveSlots, readMemorySaveChat, prepareMemorySaveLoad, updateMemorySaveSlotMeta } from './risubard-memory-save'
import { SAVE_FILES, SAVE_MESSAGES, parseSavedFiles, parseSavedChatMessages, saveStoreDirectory } from './risubard-memory-save-store'
import { encodeMemorySaveChat, decodeMemorySaveChat } from '../../src/ts/risubard/memorySaveCodec'

const require = createRequire(import.meta.url)
const { capturePlaySetMemory, attachPlaySetMemory, playSetMemoryMaterials } = require('./transfer-sync/play-set-memory.cjs')
const { writePlaySetArchive, openPlaySetArchive } = require('./transfer-sync/play-set-archive.cjs')
const { relinkWorkspace } = require('./transfer-sync/play-set-relink.cjs')
const { SAVE_TREE, TREE_KEYS, slotStorePages, absorbSlotTrees, foldSlotTrees } = require('./transfer-sync/slot-compat.cjs')
const storeModule = require('./risubard-memory-save-store.ts')

/** The 1.0.2-ver9 manifest parser every pre-1.1.3 peer runs, verbatim (LF line ends): commit 213bcc0a6a4ef9b5defbb028001e2183253190c3,
 *  server/node/risubard-memory-save.ts (blob 87fce1a7d29c98ce7c471d2b0f0d97b93cf49e95), the text from `function required(` up to
 *  `export function memorySaveWorkspaceId(` followed by the text from `function isRecord(` up to `function summaryOf(`. */
const LEGACY_PARSER_SOURCE = `function required(value: unknown, label: string, maximum = 1_024): string {
    if (typeof value !== 'string'
        || value.trim().length === 0
        || value.length > maximum) {
        throw new Error(\`\${label} must be a non-empty bounded string\`)
    }
    return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseEventPreview(value: unknown): MemorySaveEventPreview {
    if (!isRecord(value)
        || Object.keys(value).length !== 2
        || typeof value.title !== 'string'
        || value.title.trim().length === 0
        || value.title.length > 512
        || typeof value.excerpt !== 'string'
        || value.excerpt.length > 1_000) {
        throw new Error('Invalid memory save event preview')
    }
    return { title: value.title, excerpt: value.excerpt }
}

export function parseMemorySaveManifest(value: unknown): StoredMemorySaveManifest {
    if (!isRecord(value)) throw new Error('Invalid memory save manifest')
    const hasEvent = value.latestEvent !== undefined
    const hasLatestMessageId = value.latestMessageId !== undefined
    const keys = [
        'schemaVersion', 'saveId', 'sourceChatId', 'sourceChatName',
        'createdAt', 'turnCount',
        ...(hasLatestMessageId ? ['latestMessageId'] : []),
        ...(hasEvent ? ['latestEvent'] : []),
    ]
    if (Object.keys(value).length !== keys.length
        || !keys.every((key) => Object.hasOwn(value, key))
        || (value.schemaVersion !== 1 && value.schemaVersion !== 2)
        || typeof value.saveId !== 'string'
        || typeof value.sourceChatId !== 'string'
        || typeof value.sourceChatName !== 'string'
        || typeof value.createdAt !== 'string'
        || !Number.isFinite(Date.parse(value.createdAt))
        || !Number.isSafeInteger(value.turnCount)
        || (value.turnCount as number) < 0) {
        throw new Error('Invalid memory save manifest')
    }
    return {
        schemaVersion: value.schemaVersion as 1 | 2,
        saveId: required(value.saveId, 'saved saveId'),
        sourceChatId: required(value.sourceChatId, 'saved sourceChatId'),
        sourceChatName: required(value.sourceChatName, 'saved chat name', 512),
        createdAt: value.createdAt,
        turnCount: value.turnCount as number,
        ...(hasLatestMessageId ? {
            latestMessageId: required(
                value.latestMessageId,
                'saved latest message ID'
            ),
        } : {}),
        ...(hasEvent ? { latestEvent: parseEventPreview(value.latestEvent) } : {}),
    }
}

`
const LEGACY_PARSER_SHA256 = 'fac16eb2be6b5a9465547eca29b2d127655b2626f390aca5aba23955a012dec4'
const legacyParse: (value: unknown) => unknown = new Function(stripTypeScriptTypes(LEGACY_PARSER_SOURCE.replace(/\bexport function /g, 'function ')) + '\nreturn parseMemorySaveManifest')()

test('the inline 1.0.2 parser fixture is the exact source slice (hash; and byte-equal to the Git blob wherever that commit is present)', () => {
    expect(createHash('sha256').update(LEGACY_PARSER_SOURCE).digest('hex')).toBe(LEGACY_PARSER_SHA256)
    // Strictness of the fixture: the two 1.0.2 shapes pass as they are; an inline Story Tree key or schema 3 is refused.
    const v1 = { schemaVersion: 1, saveId: 's', sourceChatId: 'c', sourceChatName: 'n', createdAt: '2026-12-16T00:00:00Z', turnCount: 0 }
    const v2 = { ...v1, schemaVersion: 2, latestMessageId: 'm', latestEvent: { title: 't', excerpt: 'e' } }
    expect(legacyParse(v1)).toEqual(v1); expect(legacyParse(v2)).toEqual(v2)
    expect(() => legacyParse({ ...v2, parentSaveId: 'p' })).toThrow('Invalid memory save manifest')
    expect(() => legacyParse({ ...v2, schemaVersion: 3 })).toThrow('Invalid memory save manifest')
    let text: string | null = null
    try { text = execFileSync('git', ['-C', join(__dirname, '..', '..'), 'show', '213bcc0a6a4ef9b5defbb028001e2183253190c3:server/node/risubard-memory-save.ts'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\r\n/g, '\n') }
    catch { /* a clean target checkout without the 1.0.2 history: the recorded hash above is the provenance */ }
    if (text === null) return
    const grab = (start: string, end: string) => { const first = text!.indexOf(start); return text!.slice(first, text!.indexOf(end, first + start.length)) }
    expect(grab('function required(', 'export function memorySaveWorkspaceId(') + grab('function isRecord(', 'function summaryOf(')).toBe(LEGACY_PARSER_SOURCE)
})

const slotChat = (text: string) => ({ id: 'chat', name: '슬롯 채팅', note: '', localLore: [], scriptstate: { day: 7 }, message: [{ role: 'char', data: text }, { role: 'user', data: '둘째 말' }] })
const slotDir = (data: string, saveId: string, characterId = 'card') => resolveMemoryWorkspace(data, characterId, memorySaveWorkspaceId(saveId)).directory
const names = async (dir: string) => (await readdir(dir)).sort()
const blob = (store: string, hash: string) => join(store, hash.slice(0, 2), hash)
const WIRE = ['chat.bin', SAVE_FILES, SAVE_TREE, 'risubard-save.json'] // sorted wire file order of a slot with Story Tree fields
const TREE_ROOT = { nodeName: '성문 앞', nodeRole: 'checkpoint', nodeTag: 'main', memo: '첫 분기', isMainPath: true }
const TREE_LEAF = { parentSaveId: 'root', nodeRole: 'auto_tip', nodeTag: 'branch' }

async function fixture(t: { onTestFinished: (fn: () => Promise<void>) => void }) {
    const root = await mkdtemp(join(tmpdir(), 'bard-slot-compat-'))
    t.onTestFinished(() => rm(root, { recursive: true, force: true }))
    const data = join(root, 'data'), temporaryDirectory = join(root, 'temporary')
    await mkdir(data); await mkdir(temporaryDirectory)
    const workspace = resolveMemoryWorkspace(data, 'card', 'chat').directory
    await mkdir(join(workspace, 'wiki', 'events'), { recursive: true })
    await writeFile(join(workspace, 'wiki', 'events', '001.md'), '## 합성 사건\n\n그는 문을 열었다.')
    const common = { userDataDirectory: data, characterId: 'card', sourceChatId: 'chat', turnCount: 2, createdAt: '2026-12-16T00:00:00.000Z' }
    const input = { userDataDirectory: data, characterId: 'card', chatIds: ['chat'], temporaryDirectory }
    return { root, data, temporaryDirectory, workspace, common, input }
}
/** A story-tree root and its child node, both stock schema 3, with every optional manifest field set. */
async function storyTree(data: string, common: any) {
    await createMemorySaveSlot({ ...common, saveId: 'root', storageSchema: 3, sourceChatName: '루트 저장', latestMessageId: 'm1', latestEvent: { title: '성문', excerpt: '문이 열렸다' },
        ...TREE_ROOT, chatBytes: encodeMemorySaveChat(slotChat('루트 본문') as any) })
    await createMemorySaveSlot({ ...common, saveId: 'leaf', storageSchema: 3, sourceChatName: '잎 저장', ...TREE_LEAF, chatBytes: encodeMemorySaveChat(slotChat('잎 본문') as any) })
    for (const id of ['root', 'leaf']) expect(await names(slotDir(data, id))).toEqual([SAVE_FILES, SAVE_MESSAGES, 'risubard-save.json'])
}
const slotOf = (capture: any, saveId: string) => capture.workspaces[0].slots.find((slot: any) => slot.sourceId === saveId)
const fileOf = (slot: any, path: string) => slot.files.find((file: any) => file.path === path)
const blockText = async (capture: any, block: any) => readFile(capture.blocks.get(block.entry), 'utf8')
const split = (manifest: any) => { const tree: any = {}, rest: any = {}; for (const [k, v] of Object.entries(manifest)) (TREE_KEYS.includes(k) ? tree : rest)[k] = v; return { tree, rest } }

/** Archive → relinked copy installed into `receiver`, the way play-set-service / NAS / chat-backup install it (relink, cp, pages). */
async function installFromArchive(root: string, archive: any, receiver: string, identities: any, destinationChatId: string, workspace = archive.manifest.bard[0]) {
    const staging = join(root, `staging-${Math.random().toString(36).slice(2)}`)
    const result = await relinkWorkspace({ archive, workspace, directory: staging, identities, destinationChatId })
    await cp(result.current, resolveMemoryWorkspace(receiver, identities.characters.get('card') ?? 'card', destinationChatId).directory, { recursive: true, force: true })
    for (const slot of result.slots) {
        const target = slotDir(receiver, slot.saveId, identities.characters.get('card') ?? 'card')
        await cp(slot.directory, target, { recursive: true }); await cp(join(staging, 'pages'), saveStoreDirectory(target), { recursive: true })
    }
    return result
}
async function exportArchive(root: string, data: string, temporaryDirectory: string, characterId: string, chatId: string) {
    const capture = await capturePlaySetMemory({ userDataDirectory: data, characterId, chatIds: [chatId], temporaryDirectory })
    const chat = { id: chatId, name: '합성 채팅', note: '', localLore: [], message: [{ role: 'char', data: '보존 검사' }] }
    const snapshot = await snapshotPlaySet({ database: { characters: [{ chaId: characterId, name: '합성 캐릭터', chats: [chat] }] }, origin: 'source',
        cold: async () => null, asset: async () => null, inlay: async () => null, chatMaterials: (c, ch) => playSetMemoryMaterials(capture, c, ch) },
        { characterId, chatIds: [chatId], primaryChatId: chatId, setId: 'set-' + chatId, characterChatsOnly: true })
    const attached = await attachPlaySetMemory(snapshot, capture)
    validateManifest(attached.manifest)
    const archive = await openPlaySetArchive(await writePlaySetArchive(attached, temporaryDirectory), temporaryDirectory)
    return { capture, archive }
}

test('a schema-3 story-tree slot is exported as the 1.0.2 wire slot: chat.bin, Wiki page list, a manifest the 1.0.2 parser accepts, Story Tree fields in SAVE_TREE; the slot on disk stays schema 3', async t => {
    const { data, common, input } = await fixture(t)
    await storyTree(data, common)
    const before = Object.fromEntries(await Promise.all(['root', 'leaf'].map(async id => [id, await readFile(join(slotDir(data, id), 'risubard-save.json'), 'utf8')])))
    const capture = await capturePlaySetMemory(input)
    try {
        for (const id of ['root', 'leaf']) {
            const slot = slotOf(capture, id), disk = JSON.parse(before[id]), { tree, rest } = split(disk)
            expect(slot.files.map((file: any) => file.path)).toEqual(WIRE)
            const manifest = JSON.parse(await blockText(capture, fileOf(slot, 'risubard-save.json')))
            expect(manifest).toEqual({ ...rest, schemaVersion: 2 }) // the 1.0.2 key set, nothing more
            expect(legacyParse(manifest)).toEqual(manifest) // the real 1.0.2 parser accepts the emitted manifest ...
            expect(() => legacyParse({ ...manifest, ...tree })).toThrow('Invalid memory save manifest') // ... and would reject the Story Tree fields inline
            expect(() => legacyParse({ ...manifest, schemaVersion: 3 })).toThrow('Invalid memory save manifest')
            const sidecar = JSON.parse(await blockText(capture, fileOf(slot, SAVE_TREE)))
            expect(sidecar).toEqual({ schemaVersion: 1, originSaveId: id, ...tree }); expect(Object.keys(tree).length).toBeGreaterThan(0)
            expect(() => workspacePath(SAVE_TREE)).not.toThrow() // an allowed extra slot path for every peer's validateBard / copyFiles
            expect(decodeMemorySaveChat(await readFile(capture.blocks.get(fileOf(slot, 'chat.bin').entry)))).toEqual(slotChat(id === 'root' ? '루트 본문' : '잎 본문'))
            const listed = parseSavedFiles(await blockText(capture, fileOf(slot, SAVE_FILES)))
            expect(slot.pages.map((page: any) => page.hash).sort()).toEqual([...new Set(listed.map(entry => entry.hash))].sort())
            expect(listed.some(entry => entry.path === 'wiki/events/001.md')).toBe(true)
        }
        expect(JSON.parse(await blockText(capture, fileOf(slotOf(capture, 'leaf'), SAVE_TREE)))).toEqual({ schemaVersion: 1, originSaveId: 'leaf', ...TREE_LEAF })
        expect(JSON.parse(await blockText(capture, fileOf(slotOf(capture, 'root'), SAVE_TREE)))).toEqual({ schemaVersion: 1, originSaveId: 'root', ...TREE_ROOT })
        expect(JSON.parse(await blockText(capture, fileOf(slotOf(capture, 'root'), 'risubard-save.json')))).toMatchObject({ latestMessageId: 'm1', latestEvent: { title: '성문', excerpt: '문이 열렸다' } })
        // The source slot is untouched: still schema 3, no chat.bin, no sidecar, still loadable by the stock reader.
        for (const id of ['root', 'leaf']) {
            expect(await names(slotDir(data, id))).toEqual([SAVE_FILES, SAVE_MESSAGES, 'risubard-save.json'])
            expect(await readFile(join(slotDir(data, id), 'risubard-save.json'), 'utf8')).toBe(before[id])
        }
        expect(decodeMemorySaveChat(await readMemorySaveChat({ userDataDirectory: data, characterId: 'card', saveId: 'leaf' }))).toEqual(slotChat('잎 본문'))
    } finally { await capture.cleanup() }
})

test('1.1.3 receive folds SAVE_TREE back into a schema-2 slot the stock loader surfaces (parent link relinked), and re-export carries it on again', async t => {
    const { root, data, temporaryDirectory, common } = await fixture(t)
    await storyTree(data, common)
    const first = await exportArchive(root, data, temporaryDirectory, 'card', 'chat')
    const second = join(root, 'second'), third = join(root, 'third')
    try {
        const ids = { characters: new Map([['card', 'card']]), chats: new Map([['chat', 'chat2']]), slots: new Map([['root', 'r2'], ['leaf', 'l2']]), sources: new Map(), inlays: new Map(), assets: new Map(), hashes: new Map() }
        await installFromArchive(root, first.archive, second, ids, 'chat2')
        for (const id of ['r2', 'l2']) expect(await names(slotDir(second, id))).toEqual(['chat.bin', SAVE_FILES, 'risubard-save.json']) // sidecar consumed, 1.0.2 slot shape
        const slots = await listMemorySaveSlots({ userDataDirectory: second, characterId: 'card', sourceChatId: 'chat2' })
        expect(slots.map(slot => [slot.saveId, slot.parentSaveId ?? null, slot.nodeRole, slot.nodeTag]).sort()).toEqual([['l2', 'r2', 'auto_tip', 'branch'], ['r2', null, 'checkpoint', 'main']])
        expect(slots.find(slot => slot.saveId === 'r2')).toMatchObject({ ...TREE_ROOT, latestMessageId: 'm1', latestEvent: { title: '성문', excerpt: '문이 열렸다' } })
        expect(JSON.parse(await readFile(join(slotDir(second, 'l2'), 'risubard-save.json'), 'utf8'))).toMatchObject({ schemaVersion: 2, saveId: 'l2', sourceChatId: 'chat2', parentSaveId: 'r2' })
        const loaded = await prepareMemorySaveLoad({ userDataDirectory: second, characterId: 'card', saveId: 'l2', destinationChatId: 'load-destination' })
        expect(decodeMemorySaveChat(loaded.chatBytes)).toEqual({ ...slotChat('잎 본문'), id: 'chat2' })
        // Re-export from the receiver: the schema-2 slot with Story Tree fields is split the same way, then relinks once more.
        const again = await exportArchive(root, second, temporaryDirectory, 'card', 'chat2')
        try {
            const leaf = slotOf(again.capture, 'l2')
            expect(leaf.files.map((file: any) => file.path)).toEqual(WIRE)
            const manifest = JSON.parse(await blockText(again.capture, fileOf(leaf, 'risubard-save.json')))
            expect(legacyParse(manifest)).toEqual(manifest); expect(manifest).not.toHaveProperty('parentSaveId')
            expect(JSON.parse(await blockText(again.capture, fileOf(leaf, SAVE_TREE)))).toEqual({ schemaVersion: 1, originSaveId: 'l2', parentSaveId: 'r2', nodeRole: 'auto_tip', nodeTag: 'branch' })
            const ids3 = { ...ids, chats: new Map([['chat2', 'chat3']]), slots: new Map([['r2', 'r3'], ['l2', 'l3']]) }
            await installFromArchive(root, again.archive, third, ids3, 'chat3')
            const chain = await listMemorySaveSlots({ userDataDirectory: third, characterId: 'card', sourceChatId: 'chat3' })
            expect(chain.map(slot => [slot.saveId, slot.parentSaveId ?? null, slot.nodeRole, slot.nodeTag, slot.isMainPath ?? null]).sort()).toEqual([['l3', 'r3', 'auto_tip', 'branch', null], ['r3', null, 'checkpoint', 'main', true]])
        } finally { await again.archive.close(); await again.capture.cleanup() }
    } finally { await first.archive.close(); await first.capture.cleanup() }
})

test('a parent that did not travel is dropped on receive (stock never stores a dangling parent); the chat\'s active node follows the slot map or is dropped like a deleted node', async t => {
    const { root, data, temporaryDirectory, common } = await fixture(t)
    await storyTree(data, common)
    const { capture, archive } = await exportArchive(root, data, temporaryDirectory, 'card', 'chat')
    try {
        const leafOnly = { ...archive.manifest.bard[0], slots: archive.manifest.bard[0].slots.filter((slot: any) => slot.sourceId === 'leaf') }
        const ids = { characters: new Map([['card', 'card']]), chats: new Map([['chat', 'chat2']]), slots: new Map([['leaf', 'lx']]), sources: new Map(), inlays: new Map(), assets: new Map(), hashes: new Map() }
        const receiver = join(root, 'receiver')
        await installFromArchive(root, archive, receiver, ids, 'chat2', leafOnly)
        const [slot] = await listMemorySaveSlots({ userDataDirectory: receiver, characterId: 'card', sourceChatId: 'chat2' })
        expect(slot).toMatchObject({ saveId: 'lx', nodeRole: 'auto_tip', nodeTag: 'branch' }); expect(slot).not.toHaveProperty('parentSaveId')
    } finally { await archive.close(); await capture.cleanup() }
    const map = { characters: new Map(), chats: new Map([['chat', 'chat2']]), slots: new Map([['root', 'r2'], ['leaf', 'l2']]), sources: new Map(), inlays: new Map(), assets: new Map(), hashes: new Map() }
    expect(remapBardRecord({ schemaVersion: 2, saveId: 'leaf', parentSaveId: 'root' } as any, map)).toEqual({ schemaVersion: 2, saveId: 'l2', parentSaveId: 'r2' })
    const chat = { id: 'chat', message: [], risuBardActiveSaveId: 'leaf', risuBardActiveSaveFingerprint: '2:a:b', risuBardActiveSaveEphemeral: true }
    expect(remapBardChat(chat as any, map)).toEqual({ id: 'chat2', message: [], risuBardActiveSaveId: 'l2', risuBardActiveSaveFingerprint: '2:a:b', risuBardActiveSaveEphemeral: true })
    expect(remapBardChat({ ...chat, risuBardActiveSaveId: 'gone' } as any, map)).toEqual({ id: 'chat2', message: [] })
    expect(remapBardChat({ id: 'chat', message: [] } as any, map)).toEqual({ id: 'chat2', message: [] })
})

test('schema-1 and schema-2 slots without Story Tree fields are exported byte-identical as before; a schema-2 slot with them gets the same split', async t => {
    const { data, common, input } = await fixture(t)
    await createMemorySaveSlot({ ...common, saveId: 'two', sourceChatName: 'v2 저장', chatBytes: encodeMemorySaveChat(slotChat('v2 본문') as any) })
    await createMemorySaveSlot({ ...common, saveId: 'twotree', sourceChatName: 'v2 노드', nodeRole: 'checkpoint', memo: '메모', chatBytes: encodeMemorySaveChat(slotChat('v2 노드 본문') as any) })
    const one = slotDir(data, 'one'); await mkdir(join(one, 'wiki', 'events'), { recursive: true })
    const oneManifest = JSON.stringify({ schemaVersion: 1, saveId: 'one', sourceChatId: 'chat', sourceChatName: 'v1 저장', createdAt: common.createdAt, turnCount: 1 })
    await writeFile(join(one, 'risubard-save.json'), oneManifest); await writeFile(join(one, 'chat.bin'), encodeMemorySaveChat(slotChat('v1 본문') as any))
    await writeFile(join(one, 'wiki', 'events', '001.md'), '## v1 사건\n\n슬롯 안의 위키 사본')
    const capture = await capturePlaySetMemory(input)
    try {
        const v1 = slotOf(capture, 'one'), v2 = slotOf(capture, 'two'), v2tree = slotOf(capture, 'twotree')
        expect(v1.files.map((file: any) => file.path)).toEqual(['chat.bin', 'risubard-save.json', 'wiki/events/001.md']); expect(v1.pages).toEqual([])
        expect(await blockText(capture, fileOf(v1, 'risubard-save.json'))).toBe(oneManifest)
        expect(decodeMemorySaveChat(await readFile(capture.blocks.get(fileOf(v1, 'chat.bin').entry)))).toEqual(slotChat('v1 본문'))
        expect(v2.files.map((file: any) => file.path)).toEqual(['chat.bin', SAVE_FILES, 'risubard-save.json'])
        expect(await blockText(capture, fileOf(v2, 'risubard-save.json'))).toBe(await readFile(join(slotDir(data, 'two'), 'risubard-save.json'), 'utf8'))
        expect(v2.pages.map((page: any) => page.hash).sort()).toEqual([...new Set(parseSavedFiles(await readFile(join(slotDir(data, 'two'), SAVE_FILES), 'utf8')).map(entry => entry.hash))].sort())
        expect(v2tree.files.map((file: any) => file.path)).toEqual(WIRE)
        const manifest = JSON.parse(await blockText(capture, fileOf(v2tree, 'risubard-save.json')))
        expect(legacyParse(manifest)).toEqual(manifest); expect(manifest.schemaVersion).toBe(2)
        expect(JSON.parse(await blockText(capture, fileOf(v2tree, SAVE_TREE)))).toEqual({ schemaVersion: 1, originSaveId: 'twotree', nodeRole: 'checkpoint', memo: '메모' })
        // chat.bin is the slot's own chat.bin (sanitized copy), not reassembled: the exported bytes decode to exactly what is on disk.
        const exported = decodeMemorySaveChat(await readFile(capture.blocks.get(fileOf(v2tree, 'chat.bin').entry)))
        expect(exported).toEqual(slotChat('v2 노드 본문'))
        expect(exported).toEqual(decodeMemorySaveChat(await readFile(join(slotDir(data, 'twotree'), 'chat.bin'))))
    } finally { await capture.cleanup() }
})

test('a schema-3 slot whose chat page is missing or damaged, or whose page list is unreadable, is refused by name and nothing is exported', async t => {
    for (const damage of ['missing', 'damaged', 'list'] as const) {
        const { data, common, input } = await fixture(t)
        await storyTree(data, common)
        const dir = slotDir(data, 'leaf'), store = saveStoreDirectory(dir)
        const list = parseSavedChatMessages(await readFile(join(dir, SAVE_MESSAGES), 'utf8'))
        if (damage === 'missing') await rm(blob(store, list.messages[1].hash))
        else if (damage === 'damaged') await writeFile(blob(store, list.shell.hash), Buffer.from('x'.repeat(list.shell.size)))
        else await writeFile(join(dir, SAVE_MESSAGES), '{"schemaVersion":1,"shell":{}}')
        await expect(capturePlaySetMemory(input)).rejects.toThrow({ missing: /Memory save leaf: Missing memory save chat page [0-9a-f]{2}\/[0-9a-f]{64}/, damaged: /Memory save leaf: Memory save chat shell is damaged/, list: /Memory save leaf: Invalid memory save chat message list/ }[damage])
        expect(await readdir(input.temporaryDirectory)).toEqual([]) // the capture cleaned up after itself
    }
})

test('a received SAVE_TREE is validated by the stock parser before it touches the manifest; a malformed one refuses the slot', async t => {
    const { data, common } = await fixture(t)
    await createMemorySaveSlot({ ...common, saveId: 'two', sourceChatName: 'v2 저장', chatBytes: encodeMemorySaveChat(slotChat('v2 본문') as any) })
    await createMemorySaveSlot({ ...common, saveId: 'sib', sourceChatName: 'v2 형제', chatBytes: encodeMemorySaveChat(slotChat('형제 본문') as any) })
    const dir = slotDir(data, 'two'), sib = slotDir(data, 'sib'), manifest = await readFile(join(dir, 'risubard-save.json'), 'utf8'), sibManifest = await readFile(join(sib, 'risubard-save.json'), 'utf8')
    const both = [dir, sib], untouched = async () => { expect(await readFile(join(dir, 'risubard-save.json'), 'utf8')).toBe(manifest); expect(await readFile(join(sib, 'risubard-save.json'), 'utf8')).toBe(sibManifest) }
    expect(await absorbSlotTrees(both)).toBe(0) // nothing to fold
    for (const [text, error] of [['{"schemaVersion":2,"nodeRole":"checkpoint"}', 'Invalid memory save tree metadata'], ['{"schemaVersion":1,"saveId":"other"}', 'Invalid memory save tree metadata'],
        ['{"schemaVersion":1,"originSaveId":""}', 'Invalid memory save tree metadata'], ['{"schemaVersion":1,"nodeRole":"bogus"}', 'Invalid memory save nodeRole'],
        ['{"schemaVersion":1,"memo":"' + 'x'.repeat(501) + '"}', 'Invalid memory save memo'], ['{"schemaVersion":1,"parentSaveId":"two"}', 'Invalid memory save tree metadata'] /* self */,
        // A parent that is not text is refused by the stock check, not dropped like a parent that did not travel.
        ['{"schemaVersion":1,"parentSaveId":42}', 'parentSaveId must be a non-empty bounded string'], ['{"schemaVersion":1,"parentSaveId":null}', 'parentSaveId must be a non-empty bounded string'],
        ['{"schemaVersion":1,"parentSaveId":" "}', 'parentSaveId must be a non-empty bounded string']]) {
        await writeFile(join(dir, SAVE_TREE), text)
        await expect(absorbSlotTrees(both)).rejects.toThrow(error)
        await untouched(); expect(existsSync(join(dir, SAVE_TREE))).toBe(true)
    }
    // Two siblings naming each other: a cycle refuses the whole set; nothing is written to either.
    await writeFile(join(dir, SAVE_TREE), '{"schemaVersion":1,"parentSaveId":"sib"}'); await writeFile(join(sib, SAVE_TREE), '{"schemaVersion":1,"parentSaveId":"two"}')
    await expect(absorbSlotTrees(both)).rejects.toThrow('Invalid memory save tree metadata'); await untouched()
    await rm(join(sib, SAVE_TREE))
    // Over the byte bound (refused before it is parsed), not a regular file, or a tree key already inline beside the sidecar.
    await writeFile(join(dir, SAVE_TREE), '{"schemaVersion":1,"memo":"' + ' '.repeat(64 * 1024) + '"}')
    await expect(absorbSlotTrees(both)).rejects.toThrow('Invalid memory save tree metadata')
    await rm(join(dir, SAVE_TREE)); await mkdir(join(dir, SAVE_TREE))
    await expect(absorbSlotTrees(both)).rejects.toThrow('Invalid memory save tree metadata')
    await rm(join(dir, SAVE_TREE), { recursive: true })
    await writeFile(join(dir, 'risubard-save.json'), JSON.stringify({ ...JSON.parse(manifest), nodeTag: 'side' }))
    await writeFile(join(dir, SAVE_TREE), '{"schemaVersion":1,"nodeTag":"ending"}')
    await expect(absorbSlotTrees(both)).rejects.toThrow('Invalid memory save tree metadata')
    await writeFile(join(dir, 'risubard-save.json'), manifest)
    // A parent outside this chat's own slot set (another chat's slot, or one that did not travel) is dropped; a sibling parent is kept.
    await writeFile(join(dir, SAVE_TREE), JSON.stringify({ schemaVersion: 1, parentSaveId: 'other-chat-slot', nodeTag: 'ending' }))
    await writeFile(join(sib, SAVE_TREE), JSON.stringify({ schemaVersion: 1, parentSaveId: 'two' }))
    expect(await absorbSlotTrees(both)).toBe(2)
    expect(existsSync(join(dir, SAVE_TREE)) || existsSync(join(sib, SAVE_TREE))).toBe(false)
    expect(JSON.parse(await readFile(join(dir, 'risubard-save.json'), 'utf8'))).toEqual({ ...JSON.parse(manifest), nodeTag: 'ending' })
    expect(JSON.parse(await readFile(join(sib, 'risubard-save.json'), 'utf8'))).toEqual({ ...JSON.parse(sibManifest), parentSaveId: 'two' })
    // Origin alias: a parent named by an ID a 1.0.2 relay renumbered resolves to the unique sibling that carried it; an ambiguous alias is dropped.
    const wire = (saveId: string) => ({ schemaVersion: 2, saveId, sourceChatId: 'c', sourceChatName: 'n', createdAt: common.createdAt, turnCount: 0 })
    const folded = foldSlotTrees([{ saveId: 'new-root', manifest: wire('new-root'), tree: '{"schemaVersion":1,"originSaveId":"root","nodeTag":"main"}' },
        { saveId: 'new-leaf', manifest: wire('new-leaf'), tree: '{"schemaVersion":1,"originSaveId":"leaf","parentSaveId":"root"}' }])
    expect(folded.get('new-leaf').parentSaveId).toBe('new-root')
    const ambiguous = foldSlotTrees([{ saveId: 'a', manifest: wire('a'), tree: '{"schemaVersion":1,"originSaveId":"root"}' }, { saveId: 'b', manifest: wire('b'), tree: '{"schemaVersion":1,"originSaveId":"root"}' },
        { saveId: 'c', manifest: wire('c'), tree: '{"schemaVersion":1,"parentSaveId":"root"}' }])
    expect(ambiguous.get('c')).not.toHaveProperty('parentSaveId')
})

test('stock metadata edits without a schema bump (schema 1/2) leave in the strict 1.0.2 shape; a 1.0.2 receiver and outbound relink keep SAVE_TREE as a file and forward it; a 1.1.3 receiver folds it back', async t => {
    const { root, data, temporaryDirectory, common } = await fixture(t)
    const one = slotDir(data, 'one'); await mkdir(one, { recursive: true })
    await writeFile(join(one, 'risubard-save.json'), JSON.stringify({ schemaVersion: 1, saveId: 'one', sourceChatId: 'chat', sourceChatName: 'v1', nodeName: '', createdAt: common.createdAt, turnCount: 1, nodeRole: 'checkpoint' }))
    await writeFile(join(one, 'chat.bin'), encodeMemorySaveChat(slotChat('v1 본문') as any))
    await createMemorySaveSlot({ ...common, saveId: 'two', sourceChatName: 'v2 저장', chatBytes: encodeMemorySaveChat(slotChat('v2 본문') as any) })
    await updateMemorySaveSlotMeta({ userDataDirectory: data, characterId: 'card', saveId: 'two', name: '새 이름', nodeTag: 'side', parentSaveId: 'one' })
    const disk = JSON.parse(await readFile(join(slotDir(data, 'two'), 'risubard-save.json'), 'utf8'))
    expect(disk).toMatchObject({ schemaVersion: 2, nodeName: '새 이름', sourceChatName: '새 이름', nodeTag: 'side', parentSaveId: 'one' }) // stock: no schema bump
    expect(() => legacyParse(disk)).toThrow('Invalid memory save manifest') // what a 1.0.2 peer would refuse if it were sent inline
    const first = await exportArchive(root, data, temporaryDirectory, 'card', 'chat')
    try {
        for (const [id, schemaVersion, tree] of [['two', 2, { nodeName: '새 이름', nodeTag: 'side', parentSaveId: 'one' }], ['one', 1, { nodeName: '', nodeRole: 'checkpoint' }]] as const) {
            const slot = slotOf(first.capture, id), manifest = JSON.parse(await blockText(first.capture, fileOf(slot, 'risubard-save.json')))
            expect(legacyParse(manifest)).toEqual(manifest); expect(manifest.schemaVersion).toBe(schemaVersion)
            expect(JSON.parse(await blockText(first.capture, fileOf(slot, SAVE_TREE)))).toEqual({ schemaVersion: 1, originSaveId: id, ...tree })
        }
        // A 1.0.2 receiver renumbers the slots (play-set receive) and copies SAVE_TREE as a plain JSON file. Its remapBardRecord (213bcc0
        // shared/play-set/bardIdentity.ts) rewrites only `saveId`/chat/character keys, none of the sidecar's keys, so the sidecar keeps the
        // exported text: emulated here by relinking without folding and restoring each sidecar to its exported content.
        const ids = { characters: new Map([['card', 'card']]), chats: new Map([['chat', 'chat2']]), slots: new Map([['two', 't2'], ['one', 'o2']]), sources: new Map(), inlays: new Map(), assets: new Map(), hashes: new Map() }
        const legacy = join(root, 'legacy'), stage = join(root, 'stage-legacy'), origin = new Map([['t2', 'two'], ['o2', 'one']])
        const staged = await relinkWorkspace({ archive: first.archive, workspace: first.archive.manifest.bard[0], directory: stage, identities: ids, destinationChatId: 'chat2', absorbTree: false })
        await cp(staged.current, resolveMemoryWorkspace(legacy, 'card', 'chat2').directory, { recursive: true })
        for (const slot of staged.slots) {
            const manifest = JSON.parse(await readFile(join(slot.directory, 'risubard-save.json'), 'utf8'))
            expect(legacyParse(manifest)).toEqual(manifest); expect(existsSync(join(slot.directory, SAVE_TREE))).toBe(true)
            await writeFile(join(slot.directory, SAVE_TREE), JSON.stringify(JSON.parse(await blockText(first.capture, fileOf(slotOf(first.capture, origin.get(slot.saveId)!), SAVE_TREE)))))
            await cp(slot.directory, slotDir(legacy, slot.saveId), { recursive: true }); await cp(join(stage, 'pages'), saveStoreDirectory(slotDir(legacy, slot.saveId)), { recursive: true })
        }
        expect(JSON.parse(await readFile(join(slotDir(legacy, 't2'), SAVE_TREE), 'utf8'))).toMatchObject({ originSaveId: 'two', parentSaveId: 'one' }) // stale IDs after the relay
        const sidecar = await readFile(join(slotDir(legacy, 't2'), SAVE_TREE), 'utf8')
        const forward = await exportArchive(root, legacy, temporaryDirectory, 'card', 'chat2') // forwarded as it is: strict manifest, sidecar bytes kept
        try {
            expect(await blockText(forward.capture, fileOf(slotOf(forward.capture, 't2'), SAVE_TREE))).toBe(sidecar)
            const third = join(root, 'third'), ids3 = { ...ids, chats: new Map([['chat2', 'chat3']]), slots: new Map([['t2', 't3'], ['o2', 'o3']]) }
            await installFromArchive(root, forward.archive, third, ids3, 'chat3')
            const slots = await listMemorySaveSlots({ userDataDirectory: third, characterId: 'card', sourceChatId: 'chat3' })
            expect(slots.find(slot => slot.saveId === 't3')).toMatchObject({ nodeName: '새 이름', sourceChatName: '새 이름', nodeTag: 'side', parentSaveId: 'o3' }) // relinked through the origin alias
            expect(slots.find(slot => slot.saveId === 'o3')).toMatchObject({ nodeName: '', nodeRole: 'checkpoint' })
            expect(JSON.parse(await readFile(join(slotDir(third, 't3'), 'risubard-save.json'), 'utf8')).schemaVersion).toBe(2)
        } finally { await forward.archive.close(); await forward.capture.cleanup() }
    } finally { await first.archive.close(); await first.capture.cleanup() }
})

test('a parent without any Story Tree field that a sibling names carries its ID alone in SAVE_TREE: the link survives a 1.0.2 relay that renumbers the slots; a slot nobody names is exported as before', async t => {
    const { root, data, temporaryDirectory, common } = await fixture(t)
    for (const [saveId, text] of [['plain', '부모 본문'], ['other', '무관 본문'], ['child', '자식 본문']]) await createMemorySaveSlot({ ...common, saveId, sourceChatName: saveId, chatBytes: encodeMemorySaveChat(slotChat(text) as any) })
    await updateMemorySaveSlotMeta({ userDataDirectory: data, characterId: 'card', saveId: 'child', parentSaveId: 'plain' })
    const plainDisk = await readFile(join(slotDir(data, 'plain'), 'risubard-save.json'), 'utf8'), PLAIN = ['chat.bin', SAVE_FILES, 'risubard-save.json']
    expect(split(JSON.parse(plainDisk)).tree).toEqual({}) // stock left the parent without a tree field: no sidecar of its own
    const first = await exportArchive(root, data, temporaryDirectory, 'card', 'chat')
    try {
        const plain = slotOf(first.capture, 'plain')
        expect(plain.files.map((file: any) => file.path)).toEqual(WIRE)
        expect(await blockText(first.capture, fileOf(plain, 'risubard-save.json'))).toBe(plainDisk) // its manifest is the disk bytes, still the 1.0.2 shape
        expect(legacyParse(JSON.parse(plainDisk))).toEqual(JSON.parse(plainDisk))
        expect(JSON.parse(await blockText(first.capture, fileOf(plain, SAVE_TREE)))).toEqual({ schemaVersion: 1, originSaveId: 'plain' })
        expect(JSON.parse(await blockText(first.capture, fileOf(slotOf(first.capture, 'child'), SAVE_TREE)))).toEqual({ schemaVersion: 1, originSaveId: 'child', parentSaveId: 'plain' })
        expect(slotOf(first.capture, 'other').files.map((file: any) => file.path)).toEqual(PLAIN) // nobody names it: no extra file
        expect(await names(slotDir(data, 'plain'))).toEqual(PLAIN) // only the export copy has the alias
        const ids = { characters: new Map([['card', 'card']]), chats: new Map([['chat', 'chat2']]), slots: new Map([['plain', 'p2'], ['other', 'x2'], ['child', 'c2']]), sources: new Map(), inlays: new Map(), assets: new Map(), hashes: new Map() }
        // 1.1.3 → 1.1.3: the link follows the slot map; the alias is consumed and the parent's manifest keeps no tree field.
        const second = join(root, 'second')
        await installFromArchive(root, first.archive, second, ids, 'chat2')
        expect((await listMemorySaveSlots({ userDataDirectory: second, characterId: 'card', sourceChatId: 'chat2' })).map(slot => [slot.saveId, slot.parentSaveId ?? null]).sort()).toEqual([['c2', 'p2'], ['p2', null], ['x2', null]])
        for (const id of ['p2', 'x2', 'c2']) expect(await names(slotDir(second, id))).toEqual(PLAIN)
        expect(split(JSON.parse(await readFile(join(slotDir(second, 'p2'), 'risubard-save.json'), 'utf8'))).tree).toEqual({})
        // A 1.0.2 receiver renumbers the slots and copies each SAVE_TREE unread (emulated as in the test above: relink without folding, sidecars
        // restored to their exported text). The next 1.1.3 receiver finds the renumbered parent by the alias.
        const legacy = join(root, 'legacy'), stage = join(root, 'stage-legacy'), origin = new Map([['p2', 'plain'], ['x2', 'other'], ['c2', 'child']])
        const staged = await relinkWorkspace({ archive: first.archive, workspace: first.archive.manifest.bard[0], directory: stage, identities: ids, destinationChatId: 'chat2', absorbTree: false })
        await cp(staged.current, resolveMemoryWorkspace(legacy, 'card', 'chat2').directory, { recursive: true })
        for (const slot of staged.slots) {
            const exported = fileOf(slotOf(first.capture, origin.get(slot.saveId)!), SAVE_TREE)
            expect(existsSync(join(slot.directory, SAVE_TREE))).toBe(Boolean(exported))
            if (exported) await writeFile(join(slot.directory, SAVE_TREE), await blockText(first.capture, exported))
            await cp(slot.directory, slotDir(legacy, slot.saveId), { recursive: true }); await cp(join(stage, 'pages'), saveStoreDirectory(slotDir(legacy, slot.saveId)), { recursive: true })
        }
        const forward = await exportArchive(root, legacy, temporaryDirectory, 'card', 'chat2')
        try {
            expect(JSON.parse(await blockText(forward.capture, fileOf(slotOf(forward.capture, 'p2'), SAVE_TREE)))).toEqual({ schemaVersion: 1, originSaveId: 'plain' }) // forwarded, stale ID
            const third = join(root, 'third'), ids3 = { ...ids, chats: new Map([['chat2', 'chat3']]), slots: new Map([['p2', 'p3'], ['x2', 'x3'], ['c2', 'c3']]) }
            await installFromArchive(root, forward.archive, third, ids3, 'chat3')
            expect((await listMemorySaveSlots({ userDataDirectory: third, characterId: 'card', sourceChatId: 'chat3' })).map(slot => [slot.saveId, slot.parentSaveId ?? null]).sort()).toEqual([['c3', 'p3'], ['p3', null], ['x3', null]])
            for (const id of ['p3', 'x3', 'c3']) expect(await names(slotDir(third, id))).toEqual(PLAIN)
        } finally { await forward.archive.close(); await forward.capture.cleanup() }
    } finally { await first.archive.close(); await first.capture.cleanup() }
})

test('slotStorePages lists the Wiki pages of a schema-2 slot, Wiki pages plus chat blobs of a schema-3 slot, nothing for schema 1, and only Wiki pages on a store without SAVE_MESSAGES', async t => {
    const { data, common } = await fixture(t)
    await storyTree(data, common)
    await createMemorySaveSlot({ ...common, saveId: 'two', sourceChatName: 'v2 저장', chatBytes: encodeMemorySaveChat(slotChat('v2 본문') as any) })
    const one = slotDir(data, 'one'); await mkdir(one, { recursive: true }); await writeFile(join(one, 'chat.bin'), encodeMemorySaveChat(slotChat('v1 본문') as any))
    const three = await slotStorePages(slotDir(data, 'leaf'))
    const files = parseSavedFiles(await readFile(join(slotDir(data, 'leaf'), SAVE_FILES), 'utf8')), messages = parseSavedChatMessages(await readFile(join(slotDir(data, 'leaf'), SAVE_MESSAGES), 'utf8'))
    expect(three.files).toEqual(files); expect(three.messages).toEqual(messages)
    expect(three.pages.map((page: any) => page.hash).sort()).toEqual([...new Set([...files.map(entry => entry.hash), messages.shell.hash, ...messages.messages.map(entry => entry.hash)])].sort())
    for (const page of three.pages) expect(existsSync(blob(saveStoreDirectory(slotDir(data, 'leaf')), page.hash))).toBe(true)
    const two = await slotStorePages(slotDir(data, 'two'))
    expect(two.messages).toBeNull(); expect(two.pages.map((page: any) => page.hash).sort()).toEqual([...new Set(two.files!.map((entry: any) => entry.hash))].sort())
    expect(await slotStorePages(one)).toEqual({ files: null, messages: null, pages: [] })
    // Pre-1.1.3 store (no SAVE_MESSAGES export): the Wiki pages are still listed, nothing throws, the message list is simply absent.
    const saved = storeModule.SAVE_MESSAGES; delete storeModule.SAVE_MESSAGES
    try { expect(await slotStorePages(slotDir(data, 'leaf'))).toEqual({ files, messages: null, pages: [...new Map(files.map(entry => [entry.hash, { hash: entry.hash, size: entry.size }])).values()] }) }
    finally { storeModule.SAVE_MESSAGES = saved }
})

// Golden values computed with 1.0.2-ver9 src/ts/risubard/sourceProjection.ts (+ risubard-core sourceSnapshot.ts) at 213bcc0, 2026-12-16;
// asserted against the Core author's fork-owned replacements (transfer-sync/legacy-source-projection.ts, transfer-sync/legacy-source-workspace.ts).
const LEGACY_INPUT = { characterId: 'card:한글 id', description: '  설명 본문 ', loreGroups: [
    { scopeId: 'character:card:한글 id', entries: [
        { id: 'explicit', key: 'k', content: '명시 id 항목', mode: 'normal' },
        { key: '열쇠', secondkey: '둘째', comment: '메모', content: '같은 내용', mode: 'normal' },
        { key: '열쇠', secondkey: '둘째', comment: '메모', content: '같은 내용', mode: 'normal' },
        { id: '', key: '다른', content: '다른 내용' },
        { id: 'folder', content: '폴더', mode: 'folder' },
        { id: 'blank', content: '   ' } ] },
    { scopeId: 'chat:chat/1', entries: [{ comment: 'c', content: '채팅 로어', mode: 'constant' }] } ] }
const LEGACY_SOURCES = [
    { sourceId: 'character-description:card%3A%ED%95%9C%EA%B8%80%20id', kind: 'character-description', content: '  설명 본문 ', fingerprint: 'c3a665a5cbe8b5bc' },
    { sourceId: 'lorebook:character%3Acard%3A%ED%95%9C%EA%B8%80%20id:id:explicit', kind: 'lorebook-entry', content: '명시 id 항목', fingerprint: 'ebcbc925d1d66b0a' },
    { sourceId: 'lorebook:character%3Acard%3A%ED%95%9C%EA%B8%80%20id:legacy:dcfff330b6c4e62c:0', kind: 'lorebook-entry', content: '같은 내용', fingerprint: '5241aa3b2c375f6b' },
    { sourceId: 'lorebook:character%3Acard%3A%ED%95%9C%EA%B8%80%20id:legacy:dcfff330b6c4e62c:1', kind: 'lorebook-entry', content: '같은 내용', fingerprint: '5241aa3b2c375f6b' },
    { sourceId: 'lorebook:character%3Acard%3A%ED%95%9C%EA%B8%80%20id:legacy:e2f794dfd1c84f33:0', kind: 'lorebook-entry', content: '다른 내용', fingerprint: 'bd5a1a25860f7fbb' },
    { sourceId: 'lorebook:chat%3Achat%2F1:legacy:eea5856a07e2f2df:0', kind: 'lorebook-entry', content: '채팅 로어', fingerprint: '75cd5c7a65a33f4e' },
]

test('the fork-owned legacy narrative source IDs and legacy fallback paths are the 1.0.2 values', () => {
    const { projectLegacyNarrativeSources } = require('./transfer-sync/legacy-source-projection.ts')
    const { resolveLegacySourceSnapshotWorkspace } = require('./transfer-sync/legacy-source-workspace.ts')
    const copy = structuredClone(LEGACY_INPUT)
    expect(projectLegacyNarrativeSources(LEGACY_INPUT)).toEqual({ schemaVersion: 1, sources: LEGACY_SOURCES })
    expect(LEGACY_INPUT).toEqual(copy)
    const legacy = resolveLegacySourceSnapshotWorkspace('C:\\data', 'card.x', 'chat/1')
    expect(legacy.directory.split(sep).slice(-5)).toEqual(['risubard', 'characters', 'card%2Ex', 'chats', 'chat%2F1'])
    expect([basename(legacy.sourceSnapshotFile), basename(legacy.baselineFile)]).toEqual(['source-snapshot.json', 'baseline-summary.txt'])
})
