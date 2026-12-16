// RisuBard 2026-12-07 「대화 NAS 백업」 (server/node/transfer-sync/chat-backup.cjs through the NAS sync service). Real repository,
// memory service and file KV per device; the in-process WebDAV fixture stands in for the NAS (no real NAS is written).
import { test, expect, vi } from 'vitest'
import { mkdtemp, mkdir, rm, readFile, writeFile, readdir, rename, stat, utimes } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { fixtureDav } from './nas-sync-dav-fixture'
import { createMemorySaveSlot, listMemorySaveSlots, memorySaveWorkspaceId, readMemorySaveChat } from './risubard-memory-save'
import { encodeMemorySaveChat, decodeMemorySaveChat } from '../../src/ts/risubard/memorySaveCodec'
import { resolveMemoryWorkspace } from './risubard-memory-workspace'
import { quickSaveId, autoSaveId } from '../../src/ts/risubard/memorySavePolicy'
const { createNasSyncService } = require('./nas-sync-service.cjs')
const { createUserDataRepository } = require('./user-data-repository.cjs')
const { createRuntimeMemoryService } = require('./risubard-memory-runtime.cjs')
const { createFileKv } = require('./file-kv.cjs')
const { androidProtector } = require('./transfer-secrets.cjs')
const { vaultMasterStore } = require('./nas-sync-vault.cjs')
const yauzl = require('yauzl')
const { ZipFile } = require('yazl')

const MASTER = Buffer.from('ab'.repeat(32), 'hex')
let clock = Date.parse('2026-12-07T09:00:00Z'); const now = () => clock
const FOLDER = '.risubard-chat-backups/v1/'
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')

async function device(t: any, dav: ReturnType<typeof fixtureDav>, name: string, database: any) {
    const base = await mkdtemp(join(tmpdir(), `bard-chat-backup-${name}-`)); t.onTestFinished(() => rm(base, { recursive: true, force: true }))
    const dataRoot = join(base, 'data'); await mkdir(dataRoot)
    const repository = createUserDataRepository({ dataRoot }); repository.importLegacyDatabase(database, { mode: 'sync' })
    const memory = createRuntimeMemoryService(dataRoot), storage = createFileKv({ dataRoot })
    const protect = androidProtector('11'.repeat(32)); await vaultMasterStore(dataRoot, protect).importMaster(MASTER)
    const inlays = new Map<string, { metadata: any; data: Buffer | string }>()
    const make = () => createNasSyncService({ dataRoot, readDatabase: async () => repository.exportLegacyDatabase(), memory, storage, secrets: dav.secrets, fetch: dav.fetch, protect, now,
        readInlay: async (id: string) => inlays.get(id) ?? null,
        installInlay: async (entry: any, staging: string) => { inlays.set(entry.id, { metadata: entry.metadata, data: await readFile(join(staging, entry.file)) }) },
        inlayMeta: async () => null, removeInlay: async (id: string) => { inlays.delete(id) } })
    const service = make()
    const save = (db: any) => repository.importLegacyDatabase(db, { mode: 'sync' })
    return { base, dataRoot, repository, memory, storage, inlays, service, make, save, db: () => repository.exportLegacyDatabase() }
}
const chat = (id: string, text: string, extra: any = {}) => ({ id, name: id, note: '', localLore: [], message: [{ role: 'char', data: text, promptInfo: { promptText: 'private request ' + id } }], ...extra })
const card = (chaId: string, chats: any[], extra: any = {}) => ({ chaId, type: 'character', name: '카드 ' + chaId, chatPage: 0, image: 'assets/icon.png', desc: 'CARD-BODY-' + chaId, chats, ...extra })
const db = (characters: any[]) => ({ language: 'ko', botPresets: [{ id: 'p1', name: '프리셋', openAIKey: 'SENTINEL-preset' }], botPresetsId: 0, personas: [], loreBook: [],
    modules: [{ id: 'mod', name: 'MODULE-MARK', lorebook: [] }], plugins: [{ name: 'plug', script: 'PLUGIN-MARK', arguments: {}, realArg: {}, enabled: true, customLink: [], argMeta: {} }], openAIKey: 'SENTINEL-openai', characters })
/** Same stand-ins as nas-sync-service.test.ts for the client's sync apply. */
function applyPlanToDb(db: any, plan: any) {
    for (const [k, v] of Object.entries(plan.settings)) { if (v === null) delete db[k]; else db[k] = v }
    for (const item of plan.modules) { db.modules ??= []; const i = db.modules.findIndex((m: any) => m.id === item.id); if (i >= 0) db.modules[i] = item; else db.modules.push(item) }
    for (const item of plan.plugins) { db.plugins ??= []; const i = db.plugins.findIndex((p: any) => p.name === item.name); if (i >= 0) db.plugins[i] = item; else db.plugins.push(item) }
    if (plan.pluginEnabled) for (const p of db.plugins ?? []) if (p.name in plan.pluginEnabled) p.enabled = plan.pluginEnabled[p.name]
    for (const added of plan.newCharacters) if (!db.characters.some((c: any) => c.chaId === added.chaId)) { const { chatIds: _i, ...rest } = added; db.characters.push({ ...rest, chats: [], chatPage: 0 }) }
    for (const u of plan.characters) { const t = db.characters.find((c: any) => c.chaId === u.chaId); const keep = { chats: t.chats, chatPage: t.chatPage }; for (const k of Object.keys(t)) if (!(k in u.fields)) delete t[k]; Object.assign(t, u.fields, keep, { chaId: u.chaId }) }
    for (const row of plan.chats) { const t = db.characters.find((c: any) => c.chaId === row.characterId); const i = t.chats.findIndex((ch: any) => ch.id === row.chat.id); if (i >= 0) t.chats[i] = structuredClone(row.chat); else t.chats.push(structuredClone(row.chat)) }
    return db
}
const echoOf = (plan: any, db: any) => ({ transaction: plan.transaction, chats: plan.chats.map((r: any) => ({ characterId: r.characterId, chat: r.chat })), settings: Object.fromEntries(Object.keys(plan.settings).map(k => [k, db[k] ?? null])),
    characters: [...plan.characters.map((c: any) => ({ chaId: c.chaId, fields: c.fields })), ...plan.newCharacters.map((c: any) => { const { chatIds: _i, chats: _c, chatPage: _p, ...fields } = c; return { chaId: c.chaId, fields: { ...fields, chaId: c.chaId } } })],
    modules: plan.modules, plugins: plan.plugins, pluginEnabled: plan.pluginEnabled })
const settle = async (d: any) => {
    const plan = await d.service.plan(); if (plan.empty) return plan
    const data = applyPlanToDb(d.db(), plan)
    await d.service.arm(plan.transaction, echoOf(plan, data)); d.save(data)
    await d.service.finish(plan.transaction, true); return plan
}
/** The client's part (chatBackup.ts → nasSync.ts applyChatRows): replace/add in the saved DB, arm, save, finish. */
async function receive(d: any, prepared: any) {
    if (prepared.empty) return prepared
    const data = d.db()
    for (const row of prepared.chats) { const target = data.characters.find((c: any) => c.chaId === row.characterId); const index = target.chats.findIndex((c: any) => c.id === row.chat.id); if (index >= 0) target.chats[index] = structuredClone(row.chat); else target.chats.push(structuredClone(row.chat)) }
    await d.service.chatBackup.arm(prepared.transaction, { chats: prepared.chats.map((r: any) => ({ characterId: r.characterId, chat: r.chat })) })
    d.save(data)
    return d.service.chatBackup.finish(prepared.transaction, true)
}
/** Memory (Wiki/Bard files and save slots) of chats, as the transfer capture reads it: [chat, files, slots]. */
async function memoryOf(d: any, characterId: string, chatIds: string[]) {
    const work = await mkdtemp(join(d.base, 'cap-'))
    const capture = await d.memory.capturePlaySetMemory({ characterId, chatIds, temporaryDirectory: work })
    try { return capture.workspaces.map((w: any) => ({ chat: w.sourceChatId, files: w.files.map((f: any) => [f.path, f.hash]).sort(), slots: w.slots.map((s: any) => [s.sourceId, s.files.map((f: any) => [f.path, f.hash]).sort()]).sort() })) }
    finally { await capture.cleanup(); await rm(work, { recursive: true, force: true }) }
}
async function wiki(d: any, characterId: string, chatId: string, markdown: string) { await d.memory.saveMarkdownWikiTurn({ characterId, chatId, sourceMessageIds: ['m1'], markdown }) }
async function slot(d: any, characterId: string, chatId: string, saveId: string, text: string) {
    await createMemorySaveSlot({ userDataDirectory: d.dataRoot, characterId, sourceChatId: chatId, saveId, sourceChatName: saveId, turnCount: 1, chatBytes: encodeMemorySaveChat(chat(chatId, text) as any) })
}
async function archiveMembers(bytes: Buffer, dir: string) {
    const file = join(dir, 'a.zip'); await writeFile(file, bytes)
    const zip: any = await new Promise((ok, fail) => yauzl.open(file, { lazyEntries: true }, (e: any, z: any) => e ? fail(e) : ok(z)))
    const out = new Map<string, Buffer>()
    await new Promise<void>((ok, fail) => {
        zip.on('entry', (entry: any) => zip.openReadStream(entry, async (e: any, s: any) => { if (e) return fail(e); const chunks: Buffer[] = []; for await (const c of s) chunks.push(c); out.set(entry.fileName, Buffer.concat(chunks)); zip.readEntry() }))
        zip.on('end', ok); zip.on('error', fail); zip.readEntry()
    })
    zip.close()
    return out
}
async function writeZip(members: Map<string, Buffer>, file: string) {
    const zip = new ZipFile(); const { createWriteStream } = await import('node:fs'); const { pipeline } = await import('node:stream/promises')
    const done = pipeline(zip.outputStream, createWriteStream(file)); for (const [name, bytes] of members) zip.addBuffer(bytes, name); zip.end(); await done
    return readFile(file)
}
const backupFiles = (dav: any) => dav.paths().filter((p: string) => p.startsWith(FOLDER))

async function tabletWithMaterial(t: any, dav: any) {
    const maid = JSON.stringify({ pictures: [{ assetName: 'turn1', savedPath: 'assets/' + 'a'.repeat(64) + '.png', extension: 'png' }] })
    const tablet = await device(t, dav, 'tablet', db([
        card('A', [chat('c1', '태블릿 최신 {{inlay::draw1}}', { localLore: [{ comment: '__ASSET_MAID_CHAT_DATA__', content: maid }] }), chat('c2', '태블릿에서 새로 시작한 대화')], { additionalAssets: [['turn1', 'assets/' + 'a'.repeat(64) + '.png', 'png']] }),
        card('B', [chat('c3', 'B 카드 대화')]),
    ]))
    tablet.storage.kvSet('assets/icon.png', Buffer.from('ICON-BYTES-card-picture'))
    tablet.storage.kvSet('assets/' + 'a'.repeat(64) + '.png', Buffer.from('MAIDPIC-BYTES-turn-picture'))
    tablet.inlays.set('draw1', { metadata: { type: 'image', ext: 'png' }, data: Buffer.from('INLAY-BYTES-chat-picture') })
    await wiki(tablet, 'A', 'c1', '## 태블릿 위키\n\n태블릿 사건')
    await slot(tablet, 'A', 'c1', 'tabslot', '태블릿 슬롯')
    return tablet
}

test('upload: one archive with every chat, its Wiki and slots; no card body, card/turn/chat pictures, module, plugin or settings', async t => {
    const dav = fixtureDav(), tablet = await tabletWithMaterial(t, dav)
    const before = tablet.db()
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    expect(meta).toMatchObject({ device: { kind: 'tablet' }, characterCount: 2, chatCount: 3, createdAt: clock })
    expect(meta.characters).toEqual([{ chaId: 'A', name: '카드 A', chats: 2, messages: 2, type: 'character' }, { chaId: 'B', name: '카드 B', chats: 1, messages: 1, type: 'character' }]) // ver8: the kind too
    const files = backupFiles(dav)
    expect(files).toEqual([FOLDER + meta.name.replace('.risuchats', '.json'), FOLDER + meta.name])
    expect(dav.paths().every((p: string) => p.startsWith(FOLDER))).toBe(true) // the sync namespace is not touched
    const bytes = dav.files.get(FOLDER + meta.name)!
    expect(bytes.length).toBe(meta.bytes); expect(sha(bytes)).toBe(meta.sha256)
    const members = await archiveMembers(bytes, tablet.base)
    expect([...members.keys()].filter(n => !n.startsWith('blobs/')).sort()).toEqual(['chats/0.json', 'chats/1.json', 'chats/2.json', 'manifest.json'])
    const all = Buffer.concat([...members.values()]).toString('latin1')
    for (const mark of ['ICON-BYTES', 'MAIDPIC-BYTES', 'INLAY-BYTES', 'CARD-BODY-', 'MODULE-MARK', 'PLUGIN-MARK', 'SENTINEL', 'private request']) expect(all.includes(mark), mark).toBe(false)
    const manifest = JSON.parse(members.get('manifest.json')!.toString('utf8'))
    const c1 = manifest.characters[0].chats.find((c: any) => c.id === 'c1')
    expect(c1.memory.files.length).toBeGreaterThan(0)
    expect(c1.memory.slots.map((s: any) => s.saveId)).toEqual(['tabslot'])
    expect(JSON.parse(members.get(c1.entry)!.toString('utf8')).message[0].data).toBe('태블릿 최신 {{inlay::draw1}}') // the chat keeps its picture references
    expect(tablet.db()).toEqual(before) // nothing on the device changes
})

test('list: newest first with device, time, counts and size; damaged listing shown; removal needs confirmation and removes only that backup', async t => {
    const dav = fixtureDav(), tablet = await tabletWithMaterial(t, dav), pc = await device(t, dav, 'pc', db([card('A', [chat('c1', 'PC 대화')])]))
    expect(await pc.service.chatBackup.list()).toEqual([])
    const first = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    clock += 60_000
    const second = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    const listed = await pc.service.chatBackup.list()
    expect(listed.map((e: any) => [e.name, e.device.kind, e.chatCount, e.characterCount, e.bytes])).toEqual([[second.name, 'pc', 1, 1, second.bytes], [first.name, 'tablet', 3, 2, first.bytes]])
    dav.files.set(FOLDER + first.name.replace('.risuchats', '.json'), Buffer.from('{not json'))
    expect((await tablet.service.chatBackup.list()).find((e: any) => e.name === first.name)).toMatchObject({ damaged: true })
    await expect(pc.service.chatBackup.remove({ name: first.name })).rejects.toThrow(/confirmation/)
    await pc.service.chatBackup.remove({ name: first.name, confirmed: true })
    expect(backupFiles(dav)).toEqual([FOLDER + second.name.replace('.risuchats', '.json'), FOLDER + second.name])
})

test('receive replaces the same chat (original kept), adds new chats, skips a missing character; revert puts the original back', async t => {
    const dav = fixtureDav(), tablet = await tabletWithMaterial(t, dav)
    const pc = await device(t, dav, 'pc', db([card('A', [chat('c1', 'PC에서 한 예전 대화'), chat('pcOnly', 'PC만 가진 대화')])]))
    await wiki(pc, 'A', 'c1', '## PC 위키\n\nPC 사건')
    await slot(pc, 'A', 'c1', 'pcslot', 'PC 슬롯')
    const pcMemory = await memoryOf(pc, 'A', ['c1'])
    const pcChat = pc.db().characters[0].chats[0]
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const tabletMemory = await memoryOf(tablet, 'A', ['c1', 'c2'])

    const prepared = await pc.service.chatBackup.prepare({ name: meta.name })
    expect(prepared.summary).toMatchObject({ replaced: 1, added: 1, unchanged: 0, skippedCharacters: [{ chaId: 'B', name: '카드 B', chats: 1 }], skippedChats: [] })
    expect(prepared.summary.missingMedia).toBeGreaterThanOrEqual(1) // the chat picture (inlay) is not carried by design
    expect(prepared.chats.map((r: any) => [r.characterId, r.chat.id, r.action])).toEqual([['A', 'c1', 'replace'], ['A', 'c2', 'add']])
    expect(pc.db().characters[0].chats.map((c: any) => c.id)).toEqual(['c1', 'pcOnly']) // prepare changed nothing
    expect(await memoryOf(pc, 'A', ['c1'])).toEqual(pcMemory)

    const done = await receive(pc, prepared)
    expect(done).toMatchObject({ state: 'applied', chats: 2 })
    const after = pc.db().characters[0]
    expect(after.chats.map((c: any) => c.id)).toEqual(['c1', 'pcOnly', 'c2'])
    expect(after.chats[0].message[0].data).toBe('태블릿 최신 {{inlay::draw1}}')
    expect(after.chats[1].message[0].data).toBe('PC만 가진 대화')
    expect(pc.db().characters.map((c: any) => c.chaId)).toEqual(['A']) // no character is created
    expect(after.desc).toBe('CARD-BODY-A') // the card itself is untouched
    expect(await memoryOf(pc, 'A', ['c1', 'c2'])).toEqual(tabletMemory)
    expect((await listMemorySaveSlots({ userDataDirectory: pc.dataRoot, characterId: 'A', sourceChatId: 'c1' })).map((s: any) => s.saveId)).toEqual(['tabslot'])
    const points = await pc.service.chatBackup.local()
    expect(points).toMatchObject([{ kind: 'receive', state: 'applied', replaced: 1, added: 1, source: { name: meta.name, device: { kind: 'tablet' } } }])

    clock += 1000
    const reverting = await pc.service.chatBackup.revert({ id: points[0].id })
    expect(reverting.chats.map((r: any) => [r.chat.id, r.action])).toEqual([['c1', 'replace']])
    expect(await receive(pc, reverting)).toMatchObject({ state: 'applied', chats: 1 })
    expect(pc.db().characters[0].chats.find((c: any) => c.id === 'c1')).toEqual(pcChat)
    expect(pc.db().characters[0].chats.map((c: any) => c.id)).toEqual(['c1', 'pcOnly', 'c2']) // the added chat stays
    expect(await memoryOf(pc, 'A', ['c1'])).toEqual(pcMemory)
    const again = await pc.service.chatBackup.local()
    expect(again.map((p: any) => [p.kind, p.state])).toEqual([['revert', 'applied'], ['receive', 'reverted']])
    await expect(pc.service.chatBackup.revert({ id: points[0].id })).rejects.toThrow(/되돌릴 수 없는/)
    // The revert is itself revertible, and the same NAS backup can be received again.
    clock += 1000
    expect(await receive(pc, await pc.service.chatBackup.prepare({ name: meta.name }))).toMatchObject({ state: 'applied', chats: 1 })
    expect(pc.db().characters[0].chats[0].message[0].data).toBe('태블릿 최신 {{inlay::draw1}}')
    await expect(pc.service.chatBackup.removeLocal({ id: again[1].id })).rejects.toThrow(/confirmation/)
    await pc.service.chatBackup.removeLocal({ id: again[1].id, confirmed: true })
    expect((await pc.service.chatBackup.local()).map((p: any) => p.id)).not.toContain(again[1].id)
})

test('the same content is unchanged (nothing replaced); a character can be left out', async t => {
    const dav = fixtureDav(), tablet = await tabletWithMaterial(t, dav)
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    expect(await tablet.service.chatBackup.prepare({ name: meta.name })).toEqual({ empty: true, summary: expect.objectContaining({ replaced: 0, added: 0, unchanged: 3 }) })
    expect(await tablet.service.chatBackup.local()).toEqual([])
    const pc = await device(t, dav, 'pc', db([card('A', [chat('c1', 'PC')]), card('B', [])]))
    const partial = await pc.service.chatBackup.prepare({ name: meta.name, characters: ['B'] })
    expect(partial.summary).toMatchObject({ added: 1, replaced: 0, notSelected: 2 })
    expect(partial.chats.map((r: any) => r.chat.id)).toEqual(['c3'])
    await receive(pc, partial)
    expect(pc.db().characters.map((c: any) => c.chats.map((ch: any) => ch.id))).toEqual([['c1'], ['c3']])
})

test('a damaged backup is refused before anything changes', async t => {
    const dav = fixtureDav(), tablet = await tabletWithMaterial(t, dav), pc = await device(t, dav, 'pc', db([card('A', [chat('c1', 'PC')])]))
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const original = dav.files.get(FOLDER + meta.name)!
    const flipped = Buffer.from(original); flipped[flipped.length >> 1] ^= 0xff
    dav.files.set(FOLDER + meta.name, flipped)
    const before = pc.db()
    await expect(pc.service.chatBackup.prepare({ name: meta.name })).rejects.toMatchObject({ code: 'CHAT_BACKUP_DAMAGED' })
    // A consistent outer file whose inner chat does not match its manifest (listing record rewritten to match the file).
    const members = await archiveMembers(original, pc.base)
    members.set('chats/0.json', Buffer.from(members.get('chats/0.json')!.toString('utf8').replace('태블릿 최신', '바뀐 내용')))
    const forged = await writeZip(members, join(pc.base, 'forged.zip'))
    dav.files.set(FOLDER + meta.name, forged)
    const record = JSON.parse(dav.files.get(FOLDER + meta.name.replace('.risuchats', '.json'))!.toString('utf8'))
    dav.files.set(FOLDER + meta.name.replace('.risuchats', '.json'), Buffer.from(JSON.stringify({ ...record, bytes: forged.length, sha256: sha(forged) })))
    await expect(pc.service.chatBackup.prepare({ name: meta.name })).rejects.toMatchObject({ code: 'CHAT_BACKUP_DAMAGED' })
    expect(pc.db()).toEqual(before)
    expect(await pc.service.recovery()).toEqual([])
    expect(await readdir(join(pc.dataRoot, 'chat-backup', 'apply'))).toEqual([])
})

test('while an apply is pending: NAS sync snapshot defers, plan waits, writes are gated; an unsaved apply is released and a saved one finishes after a restart', async t => {
    const dav = fixtureDav(), tablet = await tabletWithMaterial(t, dav), pc = await device(t, dav, 'pc', db([card('A', [chat('c1', 'PC')])]))
    pc.storage.kvSet('assets/icon.png', Buffer.from('ICON-BYTES-card-picture'))
    pc.service.enable({ workspaceId: 'ws-gate' }); await pc.service.snapshot()
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const prepared = await pc.service.chatBackup.prepare({ name: meta.name })
    expect(await pc.service.recovery()).toEqual([{ transaction: prepared.transaction, phase: 'prepared', kind: 'chat-backup' }])
    await expect(pc.service.snapshot()).rejects.toMatchObject({ code: 'NAS_SYNC_PLAN_PENDING' })
    expect(await pc.service.plan()).toEqual({ empty: true, pending: [] })
    await expect(pc.service.chatBackup.prepare({ name: meta.name })).rejects.toMatchObject({ code: 'CHAT_BACKUP_PENDING' })
    await pc.service.chatBackup.arm(prepared.transaction, { chats: prepared.chats.map((r: any) => ({ characterId: r.characterId, chat: r.chat })) })
    expect(() => pc.service.assertWrite({ path: '/api/write', headers: {} })).toThrow(expect.objectContaining({ code: 'NAS_SYNC_BUSY', transaction: prepared.transaction }))
    expect(() => pc.service.assertWrite({ path: '/api/write', headers: { 'x-nas-sync-id': prepared.transaction } })).not.toThrow()
    // Not saved: the startup recovery's finish (not confirmed) releases it; nothing changed.
    expect(await pc.service.chatBackup.finish(prepared.transaction)).toEqual({ state: 'rolled-back', transaction: prepared.transaction })
    expect(() => pc.service.assertWrite({ path: '/api/write', headers: {} })).not.toThrow()
    expect(pc.db().characters[0].chats.map((c: any) => c.message[0].data)).toEqual(['PC'])
    // Saved, then the app stops before finish: a reopened service lists it and its finish completes the memory.
    const second = await pc.service.chatBackup.prepare({ name: meta.name })
    const data = pc.db(); data.characters[0].chats[0] = structuredClone(second.chats[0].chat); data.characters[0].chats.push(structuredClone(second.chats[1].chat))
    await pc.service.chatBackup.arm(second.transaction, { chats: second.chats.map((r: any) => ({ characterId: r.characterId, chat: r.chat })) })
    pc.save(data)
    const reopened = pc.make()
    expect(await reopened.recovery()).toEqual([{ transaction: second.transaction, phase: 'saving', kind: 'chat-backup' }])
    expect(reopened.chatBackup.owns(second.transaction)).toBe(true)
    expect(await reopened.chatBackup.finish(second.transaction)).toMatchObject({ state: 'applied', chats: 2 })
    expect(await reopened.recovery()).toEqual([])
    expect(await memoryOf(pc, 'A', ['c1'])).toEqual(await memoryOf(tablet, 'A', ['c1']))
    // Pictures are not carried (user decision): until this device has the chat's pictures, its automatic upload reports them missing.
    await expect(reopened.snapshot()).rejects.toMatchObject({ code: 'SNAPSHOT_MISSING' })
    pc.inlays.set('draw1', { metadata: { type: 'image', ext: 'png' }, data: Buffer.from('INLAY-BYTES-chat-picture') })
    pc.storage.kvSet('assets/' + 'a'.repeat(64) + '.png', Buffer.from('MAIDPIC-BYTES-turn-picture'))
    expect((await reopened.snapshot()).committed).not.toBeNull() // then the sync publishes the received chats as edits
})

test('auto sync afterwards: a received chat is an ordinary edit of its lineage; no loop or device difference between two syncing devices', async t => {
    const dav = fixtureDav()
    const plain = () => ({ language: 'ko', botPresets: [], modules: [], personas: [], loreBook: [], plugins: [], characters: [card('A', [chat('c1', '처음')])] })
    // The PC joins empty and receives the card and the chat from the NAS (one lineage, as in the sync tests).
    const tablet = await device(t, dav, 'tablet', plain()), pc = await device(t, dav, 'pc', { characters: [], personas: [], modules: [], plugins: [], botPresets: [] })
    for (const d of [tablet, pc]) d.storage.kvSet('assets/icon.png', Buffer.from('ICON-BYTES-card-picture'))
    tablet.service.enable({ workspaceId: 'ws-two' }); await tablet.service.snapshot(); await tablet.service.publish()
    pc.service.enable({ workspaceId: 'ws-two' }); await pc.service.pull(); await settle(pc); await pc.service.snapshot(); await pc.service.publish()
    // The tablet plays on and syncs as usual; it also puts a chat backup on the NAS. The PC has not pulled yet.
    const tdb = tablet.db(); tdb.characters[0].chats[0].message.push({ role: 'user', data: '태블릿에서 이어서' }); tablet.save(tdb)
    await tablet.service.snapshot(); await tablet.service.publish()
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const lineageBefore = { ...pc.service.state().lineage }
    expect(await receive(pc, await pc.service.chatBackup.prepare({ name: meta.name }))).toMatchObject({ state: 'applied', chats: 1 })
    const snap = await pc.service.snapshot()
    expect(snap.committed).toMatchObject({ revisions: 1, tombstones: 0 })
    const key = Object.keys(lineageBefore).find(k => k.startsWith('play\nchat\nc1#'))!
    const head = pc.service.store().graph.get(pc.service.state().lineage[key])
    expect(head.parents).toEqual([lineageBefore[key]]) // continues this device's lineage, never a new root
    expect((await pc.service.snapshot()).committed).toBeNull() // no loop
    await pc.service.publish(); await pc.service.pull(); await settle(pc)
    await tablet.service.pull(); await settle(tablet)
    for (const d of [pc, tablet]) {
        expect((await d.service.conflicts()).filter((c: any) => c.state === 'diverged')).toEqual([])
        expect(d.db().characters[0].chats[0].message.map((m: any) => m.data)).toEqual(['처음', '태블릿에서 이어서'])
        expect(d.service.state().plan).toBeNull()
        expect((await d.service.snapshot()).committed).toBeNull()
    }
})

test('Codex R1: a chat that is not portable alone (older play-set context, saved as still generating) is skipped and reported, never stopping the others', async t => {
    const dav = fixtureDav()
    const tablet = await device(t, dav, 'tablet', db([card('A', [chat('c1', '보통 대화'), chat('old', '예전 플레이 세트', { risuPlayContext: { instanceId: 'x' } }), chat('stuck', '저장본에 생성 중 표시', { isStreaming: true })])]))
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    expect(meta).toMatchObject({ chatCount: 1, skipped: [{ chaId: 'A', chatId: 'old', name: 'old', reason: 'play-context' }, { chaId: 'A', chatId: 'stuck', name: 'stuck', reason: 'busy' }] })
    expect((await tablet.service.chatBackup.list())[0].skipped.map((s: any) => s.reason)).toEqual(['play-context', 'busy'])
    const pc = await device(t, dav, 'pc', db([card('A', [chat('c1', 'PC 쪽', { risuPlayContext: { instanceId: 'pc' } })])]))
    const prepared = await pc.service.chatBackup.prepare({ name: meta.name })
    expect(prepared).toMatchObject({ empty: true, summary: { replaced: 0, skippedChats: [{ chatId: 'c1', reason: 'play-context' }] } })
    expect(pc.db().characters[0].chats[0].message[0].data).toBe('PC 쪽')
})

test('Codex R1: revert also puts the legacy fallback memory files back; a held revert keeps its source restore point', async t => {
    const { resolveLegacySourceSnapshotWorkspace } = await import('./transfer-sync/legacy-source-workspace')
    const dav = fixtureDav(), tablet = await tabletWithMaterial(t, dav)
    const pc = await device(t, dav, 'pc', db([card('A', [chat('c1', 'PC 예전')])]))
    const legacy = resolveLegacySourceSnapshotWorkspace(pc.dataRoot, 'A', 'c1').sourceSnapshotFile
    await mkdir(join(legacy, '..'), { recursive: true }); await writeFile(legacy, '{"legacy":"PC 원본 기억"}')
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    await receive(pc, await pc.service.chatBackup.prepare({ name: meta.name, characters: ['A'] }))
    expect(existsSync(legacy)).toBe(false) // moved into the restore point, not deleted
    const [point] = await pc.service.chatBackup.local()
    clock += 1000
    const reverting = await pc.service.chatBackup.revert({ id: point.id })
    await pc.service.chatBackup.arm(reverting.transaction, { chats: reverting.chats.map((r: any) => ({ characterId: r.characterId, chat: r.chat })) })
    expect(await pc.service.chatBackup.hold(reverting.transaction)).toEqual({ state: 'recovery-held', transaction: reverting.transaction })
    await expect(pc.service.chatBackup.removeLocal({ id: point.id, confirmed: true })).rejects.toThrow(/보류/)
    // Codex R2: the held journal (phase saving) blocks a new revert until the user acts; 「이어서 마무리」 releases this unsaved one.
    await expect(pc.service.chatBackup.revert({ id: point.id })).rejects.toMatchObject({ code: 'CHAT_BACKUP_HELD' })
    expect(await pc.service.chatBackup.resume({ transaction: reverting.transaction })).toEqual({ state: 'rolled-back', transaction: reverting.transaction })
    // A new revert of the same point (the held one never moved anything) restores the legacy file too.
    clock += 1000
    expect(await receive(pc, await pc.service.chatBackup.revert({ id: point.id }))).toMatchObject({ state: 'applied' })
    expect(await readFile(legacy, 'utf8')).toBe('{"legacy":"PC 원본 기억"}')
    expect(pc.db().characters[0].chats[0].message[0].data).toBe('PC 예전')
})

test('Codex R1: extraction stops when the declared sizes exceed the limit; an archive without its listing record is listed (damaged, incomplete) and can be removed', async t => {
    const { extractArchive } = require('./transfer-sync/chat-backup.cjs')
    const dav = fixtureDav(), tablet = await tabletWithMaterial(t, dav)
    const big = new Map<string, Buffer>([['manifest.json', Buffer.from('{}')], ['blobs/' + sha(Buffer.alloc(2_000_000)), Buffer.alloc(2_000_000)]])
    const file = join(tablet.base, 'big.zip'); await writeZip(big, file)
    await expect(extractArchive(file, join(tablet.base, 'out'), { limit: 1_000_000 })).rejects.toMatchObject({ code: 'CHAT_BACKUP_DAMAGED' })
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    dav.files.delete(FOLDER + meta.name.replace('.risuchats', '.json'))
    expect(await tablet.service.chatBackup.list()).toEqual([{ name: meta.name, damaged: true, incomplete: true, createdAt: null }])
    await tablet.service.chatBackup.remove({ name: meta.name, confirmed: true })
    expect(backupFiles(dav)).toEqual([])
})

/** Codex R2 setup: a PC whose saved receive of the tablet's c1 is held by the startup recovery (the app was opened without finishing). */
async function heldReceive(t: any, dav: any) {
    const tablet = await device(t, dav, 'tablet', db([card('A', [chat('c1', '태블릿 대화')])]))
    await wiki(tablet, 'A', 'c1', '## 태블릿 위키\n\n태블릿 사건')
    const pc = await device(t, dav, 'pc', db([card('A', [chat('c1', 'PC 대화')])]))
    await wiki(pc, 'A', 'c1', '## PC 위키\n\nPC 사건')
    for (const d of [tablet, pc]) d.storage.kvSet('assets/icon.png', Buffer.from('ICON-BYTES-card-picture'))
    pc.service.enable({ workspaceId: 'ws-held' }); await pc.service.snapshot()
    const pcMemory = await memoryOf(pc, 'A', ['c1']), pcChat = pc.db().characters[0].chats[0]
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const prepared = await pc.service.chatBackup.prepare({ name: meta.name })
    const data = pc.db(); data.characters[0].chats[0] = structuredClone(prepared.chats[0].chat)
    await pc.service.chatBackup.arm(prepared.transaction, { chats: prepared.chats.map((r: any) => ({ characterId: r.characterId, chat: r.chat })) })
    pc.save(data)
    const reopened = pc.make()
    expect(await reopened.chatBackup.hold(prepared.transaction)).toEqual({ state: 'recovery-held', transaction: prepared.transaction })
    return { tablet, pc, reopened, meta, transaction: prepared.transaction, pcMemory, pcChat }
}

test('Codex R2: a saved receive held at startup blocks the automatic sync and new receives (the app stays usable) until 「이어서 마무리」 finishes it', async t => {
    const dav = fixtureDav(), { tablet, pc, reopened, meta, transaction } = await heldReceive(t, dav)
    expect(reopened.chatBackup.heldBlocking()).toBe(true)
    expect(reopened.chatBackup.heldList()).toMatchObject([{ transaction, phase: 'saving', kind: 'receive', chats: [{ characterId: 'A', chatId: 'c1', action: 'replace' }] }])
    await expect(reopened.snapshot()).rejects.toMatchObject({ code: 'NAS_SYNC_PLAN_PENDING' })
    expect(await reopened.plan()).toEqual({ empty: true, pending: [] })
    await expect(reopened.chatBackup.prepare({ name: meta.name })).rejects.toMatchObject({ code: 'CHAT_BACKUP_HELD' })
    await expect(reopened.chatBackup.upload({ device: { kind: 'pc' } })).rejects.toMatchObject({ code: 'CHAT_BACKUP_HELD' }) // Codex R3
    expect(() => reopened.assertWrite({ path: '/api/write', headers: {} })).not.toThrow()
    expect(await reopened.chatBackup.resume({ transaction })).toMatchObject({ state: 'applied', chats: 1 })
    expect(reopened.chatBackup.heldList()).toEqual([]); expect(reopened.chatBackup.heldBlocking()).toBe(false)
    expect(await memoryOf(pc, 'A', ['c1'])).toEqual(await memoryOf(tablet, 'A', ['c1']))
    expect(await reopened.chatBackup.local()).toMatchObject([{ id: transaction, state: 'applied', replaced: 1 }])
    expect((await reopened.snapshot()).committed).not.toBeNull()
})

test('Codex R2: 「마무리하지 않고 정리」 (confirmed) keeps the saved chat and the memory as they are, lets the sync go on, and its point reverts the chat only', async t => {
    const dav = fixtureDav(), { pc, reopened, transaction, pcMemory, pcChat } = await heldReceive(t, dav)
    await expect(reopened.chatBackup.abandon({ transaction })).rejects.toThrow(/confirmation/)
    expect(await reopened.chatBackup.abandon({ transaction, confirmed: true })).toEqual({ state: 'abandoned', transaction })
    expect(reopened.chatBackup.heldBlocking()).toBe(false); expect(reopened.chatBackup.heldList()).toEqual([])
    // Codex R3: the set-aside journal is out of the adoption path; a restart does not take it up again.
    expect(existsSync(join(pc.dataRoot, 'chat-backup', 'apply', transaction + '.json'))).toBe(false)
    expect(await pc.make().recovery()).toEqual([])
    expect(pc.db().characters[0].chats[0].message[0].data).toBe('태블릿 대화')
    expect(await memoryOf(pc, 'A', ['c1'])).toEqual(pcMemory) // its memory never moved
    expect((await reopened.snapshot()).committed).not.toBeNull()
    const [point] = await reopened.chatBackup.local()
    expect(point).toMatchObject({ id: transaction, kind: 'receive', state: 'abandoned', replaced: 1 })
    clock += 1000
    const reverting = await reopened.chatBackup.revert({ id: point.id })
    expect(await receive({ ...pc, service: reopened }, reverting)).toMatchObject({ state: 'applied', chats: 1 })
    expect(pc.db().characters[0].chats[0]).toEqual(pcChat)
    expect(await memoryOf(pc, 'A', ['c1'])).toEqual(pcMemory) // a chat-only revert leaves that memory where it is
    const points = await reopened.chatBackup.local()
    expect(points.map((p: any) => [p.kind, p.state])).toEqual([['revert', 'applied'], ['receive', 'reverted']])
    // Reverting the revert is chat-only too (the memory stays).
    clock += 1000
    expect(await receive({ ...pc, service: reopened }, await reopened.chatBackup.revert({ id: points[0].id }))).toMatchObject({ state: 'applied' })
    expect(pc.db().characters[0].chats[0].message[0].data).toBe('태블릿 대화'); expect(await memoryOf(pc, 'A', ['c1'])).toEqual(pcMemory)
    await reopened.chatBackup.removeLocal({ id: transaction, confirmed: true })
    expect(existsSync(join(pc.dataRoot, 'chat-backup', 'apply', transaction))).toBe(false)
})

test('Codex R2: a download larger than its listing record stops as damaged; Painter work and ids with \'/\' are skipped and reported at upload', async t => {
    const dav = fixtureDav(), tablet = await tabletWithMaterial(t, dav), pc = await device(t, dav, 'pc', db([card('A', [chat('c1', 'PC')])]))
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const recordPath = FOLDER + meta.name.replace('.risuchats', '.json'), record = JSON.parse(dav.files.get(recordPath)!.toString('utf8'))
    dav.files.set(recordPath, Buffer.from(JSON.stringify({ ...record, bytes: record.bytes - 16 })))
    const before = pc.db()
    await expect(pc.service.chatBackup.prepare({ name: meta.name })).rejects.toMatchObject({ code: 'CHAT_BACKUP_DAMAGED' })
    expect(pc.db()).toEqual(before); expect(await pc.service.recovery()).toEqual([])
    const odd = await device(t, dav, 'odd', db([card('A', [chat('ok', '보통'), chat('paint', '그림 압축 중', { bardPainter: { results: [{ compressionPending: true }] } }), chat('x/y', '슬래시 id')])]))
    const second = await odd.service.chatBackup.upload({ device: { kind: 'phone' } })
    expect(second).toMatchObject({ chatCount: 1, skipped: [{ chatId: 'paint', reason: 'busy' }, { chatId: 'x/y', reason: 'unsupported-id' }] })
})

test('Codex R3: 「이어서 마무리」 stays held when the memory or the saved chat changed while held; setting aside puts back memory a stopped finish had moved', async t => {
    const { resolveMemoryWorkspace } = await import('./risubard-memory-workspace')
    const dav = fixtureDav()
    {   // Memory changed while held (the app stayed usable) → not resumed; setting aside keeps the user's memory.
        const { pc, reopened, transaction } = await heldReceive(t, dav)
        await wiki(pc, 'A', 'c1', '## 보류 중 새 위키\n\n사용자 작업')
        const now = await memoryOf(pc, 'A', ['c1'])
        await expect(reopened.chatBackup.resume({ transaction })).rejects.toMatchObject({ code: 'CHAT_BACKUP_CHANGED' })
        expect(reopened.chatBackup.heldList().map((h: any) => h.transaction)).toEqual([transaction])
        await reopened.chatBackup.abandon({ transaction, confirmed: true })
        expect(await memoryOf(pc, 'A', ['c1'])).toEqual(now)
    }
    // A finish that stops after moving the chat's workspace aside but before its slot (the slot's place in the restore point is taken).
    const tablet = await device(t, dav, 'tablet2', db([card('A', [chat('c1', '태블릿 대화')])]))
    await wiki(tablet, 'A', 'c1', '## 태블릿 위키\n\n태블릿 사건')
    const pc = await device(t, dav, 'pc2', db([card('A', [chat('c1', 'PC 대화')])]))
    await wiki(pc, 'A', 'c1', '## PC 위키\n\nPC 사건'); await slot(pc, 'A', 'c1', 'pcslot', 'PC 슬롯')
    const pcMemory = await memoryOf(pc, 'A', ['c1']), workspace = resolveMemoryWorkspace(pc.dataRoot, 'A', 'c1').directory
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const prepared = await pc.service.chatBackup.prepare({ name: meta.name }), transaction = prepared.transaction
    const data = pc.db(); data.characters[0].chats[0] = structuredClone(prepared.chats[0].chat)
    await pc.service.chatBackup.arm(transaction, { chats: prepared.chats.map((r: any) => ({ characterId: r.characterId, chat: r.chat })) }); pc.save(data)
    await damagePointPage(pc, transaction, 'pcslot') // Codex R4: the stop comes from a damaged page copy (nothing foreign sits in the point)
    await expect(pc.service.chatBackup.finish(transaction, true)).rejects.toThrow(/damaged/)
    expect(existsSync(workspace)).toBe(false) // moved aside, the backup's memory not installed yet
    const reopened = pc.make(); await reopened.chatBackup.hold(transaction)
    expect(reopened.chatBackup.heldList()).toMatchObject([{ transaction, phase: 'committed' }])
    // The user plays on in the saved chat while held → finishing would not match it any more.
    const edited = pc.db(); edited.characters[0].chats[0].message.push({ role: 'user', data: '보류 중 이어서' }); pc.save(edited)
    await expect(reopened.chatBackup.resume({ transaction })).rejects.toMatchObject({ code: 'CHAT_BACKUP_CHANGED' })
    expect(await reopened.chatBackup.abandon({ transaction, confirmed: true })).toEqual({ state: 'abandoned', transaction })
    expect(existsSync(workspace)).toBe(true) // put back where it was
    expect(await memoryOf(pc, 'A', ['c1'])).toEqual(pcMemory)
    expect(pc.db().characters[0].chats[0].message.map((m: any) => m.data)).toEqual(['태블릿 대화', '보류 중 이어서'])
    expect(await reopened.chatBackup.local()).toMatchObject([{ id: transaction, state: 'abandoned', replaced: 1 }])
    expect(reopened.chatBackup.heldBlocking()).toBe(false)
})

/** Codex R4: a damaged copy of one page of `saveId` already in the restore point stops the finish after the workspace moved aside and
 *  before that slot moves (nothing foreign sits where the chat's own pieces go). */
async function damagePointPage(d: any, transaction: string, saveId: string) {
    const { resolveMemoryWorkspace } = await import('./risubard-memory-workspace')
    const { memorySaveWorkspaceId } = await import('./risubard-memory-save')
    const { SAVE_FILES, parseSavedFiles } = await import('./risubard-memory-save-store')
    const pages = parseSavedFiles(await readFile(join(resolveMemoryWorkspace(d.dataRoot, 'A', memorySaveWorkspaceId(saveId)).directory, SAVE_FILES), 'utf8'))
    expect(pages.length).toBeGreaterThan(0)
    const target = join(d.dataRoot, 'chat-backup', 'restore', transaction, 'memory', '0', 'save-store', pages[0].hash.slice(0, 2), pages[0].hash)
    await mkdir(join(target, '..'), { recursive: true }); await writeFile(target, 'damaged')
}
/** Codex R4 setup: a PC whose finish stopped while installing the tablet's memory (its own workspace and slot already in the restore
 *  point; the received workspace and first slot in place; a page only the second received slot has is missing from staging), then
 *  held at startup. */
async function installStopped(t: any, dav: any, tag: string, beforeHold?: (pc: any) => Promise<void>) {
    const tablet = await device(t, dav, 'tablet' + tag, db([card('A', [chat('c1', '태블릿 대화')])]))
    await wiki(tablet, 'A', 'c1', '## 태블릿 위키\n\n태블릿 사건'); await slot(tablet, 'A', 'c1', 'tabslot', '태블릿 슬롯')
    await wiki(tablet, 'A', 'c1', '## 태블릿 위키 2\n\n두 번째 슬롯 전 사건'); await slot(tablet, 'A', 'c1', 'tabslot2', '태블릿 두 번째 슬롯')
    const pc = await device(t, dav, 'pc' + tag, db([card('A', [chat('c1', 'PC 대화')])]))
    await wiki(pc, 'A', 'c1', '## PC 위키\n\nPC 사건'); await slot(pc, 'A', 'c1', 'pcslot', 'PC 슬롯')
    const pcMemory = await memoryOf(pc, 'A', ['c1']), pcChat = pc.db().characters[0].chats[0]
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const prepared = await pc.service.chatBackup.prepare({ name: meta.name }), transaction = prepared.transaction
    const root = join(pc.dataRoot, 'chat-backup'), journal = JSON.parse(await readFile(join(root, 'apply', transaction + '.json'), 'utf8'))
    const slots = journal.rows[0].memory.slots, last = slots[slots.length - 1], others = new Set(slots.slice(0, -1).flatMap((s: any) => s.pages.map((p: any) => p.hash)))
    const page = last.pages.find((p: any) => !others.has(p.hash)); expect(slots.length).toBe(2); expect(page).toBeTruthy()
    await rm(join(root, ...page.source.split('/')))
    const data = pc.db(); data.characters[0].chats[0] = structuredClone(prepared.chats[0].chat)
    await pc.service.chatBackup.arm(transaction, { chats: prepared.chats.map((r: any) => ({ characterId: r.characterId, chat: r.chat })) }); pc.save(data)
    await expect(pc.service.chatBackup.finish(transaction, true)).rejects.toThrow(/Missing memory save page source|ENOENT/)
    const saveIds = async () => (await listMemorySaveSlots({ userDataDirectory: pc.dataRoot, characterId: 'A', sourceChatId: 'c1' })).map((s: any) => s.saveId).sort()
    expect(await saveIds()).toEqual([slots[0].saveId]) // the first received slot is installed, the second is not
    await beforeHold?.(pc) // Codex R7: what the user did before the hold
    const reopened = pc.make(); await reopened.chatBackup.hold(transaction)
    const point = async () => JSON.parse(await readFile(join(root, 'restore', transaction, 'restore.json'), 'utf8'))
    return { tablet, pc, reopened, transaction, pcMemory, pcChat, root, point, saveIds }
}

test('Codex R4: a set-aside stopped after moving its journal is settled at the next start; 「이어서 마무리」 without a journal changes nothing; a prepared receive set aside is released', async t => {
    const dav = fixtureDav()
    {
        const { pc, reopened, transaction } = await heldReceive(t, dav)
        const root = join(pc.dataRoot, 'chat-backup')
        // The stop right after the journal left the adoption path, before the set-aside was recorded.
        await mkdir(join(root, 'apply', transaction), { recursive: true })
        await rename(join(root, 'apply', transaction + '.json'), join(root, 'apply', transaction, 'set-aside-journal.json'))
        await expect(reopened.chatBackup.resume({ transaction })).rejects.toMatchObject({ code: 'CHAT_BACKUP_MISSING' })
        expect(reopened.chatBackup.pending()).toBe(false); expect(await reopened.recovery()).toEqual([])
        const next = pc.make()
        expect(next.chatBackup.heldList()).toEqual([]); expect(next.chatBackup.heldBlocking()).toBe(false); expect(await next.recovery()).toEqual([])
    }
    {
        const tablet = await device(t, dav, 'tablet-p', db([card('A', [chat('c1', '태블릿 대화')])]))
        const pc = await device(t, dav, 'pc-p', db([card('A', [chat('c1', 'PC 대화')])])), before = pc.db()
        const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
        const prepared = await pc.service.chatBackup.prepare({ name: meta.name })
        const reopened = pc.make(); await reopened.chatBackup.hold(prepared.transaction)
        expect(await reopened.chatBackup.abandon({ transaction: prepared.transaction, confirmed: true })).toEqual({ state: 'rolled-back', transaction: prepared.transaction })
        expect(existsSync(join(pc.dataRoot, 'chat-backup', 'apply', prepared.transaction))).toBe(false)
        expect(existsSync(join(pc.dataRoot, 'chat-backup', 'apply', prepared.transaction + '.json'))).toBe(false)
        expect(reopened.chatBackup.heldList()).toEqual([]); expect(await reopened.chatBackup.local()).toEqual([]); expect(pc.db()).toEqual(before)
        expect(await pc.make().recovery()).toEqual([])
    }
})

test('Codex R4: setting aside a finish stopped while installing puts this device\'s memory back exactly; changed while held it stays as it is and a revert restores all of it', async t => {
    const dav = fixtureDav()
    {   // Unchanged since the hold: the half-installed received pieces go back to staging, this device's pieces back in place.
        const { pc, reopened, transaction, pcMemory, pcChat, point, saveIds, root } = await installStopped(t, dav, '1')
        { // Codex R5: the PC slot's pages were collected from the live store while the slot sat in the point.
            const { resolveMemoryWorkspace } = await import('./risubard-memory-workspace'); const { memorySaveWorkspaceId } = await import('./risubard-memory-save')
            const { SAVE_FILES, parseSavedFiles, saveStoreDirectory } = await import('./risubard-memory-save-store')
            const pages = parseSavedFiles(await readFile(join(root, 'restore', transaction, 'memory', '0', 'slots', Buffer.from('pcslot').toString('base64url'), SAVE_FILES), 'utf8'))
            const store = saveStoreDirectory(resolveMemoryWorkspace(pc.dataRoot, 'A', memorySaveWorkspaceId('pcslot')).directory)
            expect(pages.length).toBeGreaterThan(0); for (const p of pages) await rm(join(store, p.hash.slice(0, 2), p.hash), { force: true })
        }
        expect(await reopened.chatBackup.abandon({ transaction, confirmed: true })).toEqual({ state: 'abandoned', transaction })
        expect(await saveIds()).toEqual(['pcslot']); expect(await memoryOf(pc, 'A', ['c1'])).toEqual(pcMemory)
        expect((await point()).rows[0]).toMatchObject({ memoryKept: true })
        expect(reopened.chatBackup.heldBlocking()).toBe(false)
        clock += 1000
        expect(await receive({ ...pc, service: reopened }, await reopened.chatBackup.revert({ id: transaction }))).toMatchObject({ state: 'applied' })
        expect(pc.db().characters[0].chats[0]).toEqual(pcChat); expect(await memoryOf(pc, 'A', ['c1'])).toEqual(pcMemory)
    }
    {   // The user wrote to the (received) workspace while held: kept as it is; the point keeps the whole original for a full revert.
        const { resolveMemoryWorkspace } = await import('./risubard-memory-workspace')
        const { pc, reopened, transaction, pcMemory, pcChat, point } = await installStopped(t, dav, '2')
        await wiki(pc, 'A', 'c1', '## 보류 중 위키\n\n사용자 작업')
        await expect(reopened.chatBackup.resume({ transaction })).rejects.toMatchObject({ code: 'CHAT_BACKUP_CHANGED' })
        const workspace = resolveMemoryWorkspace(pc.dataRoot, 'A', 'c1').directory
        const kept = (await readdir(workspace, { recursive: true })).sort()
        expect(await reopened.chatBackup.abandon({ transaction, confirmed: true })).toEqual({ state: 'abandoned', transaction })
        expect((await readdir(workspace, { recursive: true })).sort()).toEqual(kept)
        const row = (await point()).rows[0]; expect(row.memoryKept).toBeUndefined(); expect(row.memoryParts).toBeUndefined()
        clock += 1000
        expect(await receive({ ...pc, service: reopened }, await reopened.chatBackup.revert({ id: transaction }))).toMatchObject({ state: 'applied' })
        expect(pc.db().characters[0].chats[0]).toEqual(pcChat); expect(await memoryOf(pc, 'A', ['c1'])).toEqual(pcMemory)
    }
})

test('Codex R4: a piece whose place the user\'s own memory took while held stays in the point and a revert swaps exactly that piece (and back)', async t => {
    const dav = fixtureDav()
    const tablet = await device(t, dav, 'tablet3', db([card('A', [chat('c1', '태블릿 대화')])]))
    await wiki(tablet, 'A', 'c1', '## 태블릿 위키\n\n태블릿 사건')
    const pc = await device(t, dav, 'pc3', db([card('A', [chat('c1', 'PC 대화')])]))
    await wiki(pc, 'A', 'c1', '## PC 위키\n\nPC 사건'); await slot(pc, 'A', 'c1', 'pcslot', 'PC 슬롯')
    const pcMemory = await memoryOf(pc, 'A', ['c1']), pcChat = pc.db().characters[0].chats[0]
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const prepared = await pc.service.chatBackup.prepare({ name: meta.name }), transaction = prepared.transaction
    const data = pc.db(); data.characters[0].chats[0] = structuredClone(prepared.chats[0].chat)
    await pc.service.chatBackup.arm(transaction, { chats: prepared.chats.map((r: any) => ({ characterId: r.characterId, chat: r.chat })) }); pc.save(data)
    await damagePointPage(pc, transaction, 'pcslot')
    await expect(pc.service.chatBackup.finish(transaction, true)).rejects.toThrow(/damaged/)
    const reopened = pc.make(); await reopened.chatBackup.hold(transaction)
    await wiki(pc, 'A', 'c1', '## 보류 중 새 위키\n\n사용자 작업') // a new workspace takes the moved one's place
    const held = await memoryOf(pc, 'A', ['c1'])
    await expect(reopened.chatBackup.resume({ transaction })).rejects.toMatchObject({ code: 'CHAT_BACKUP_CHANGED' })
    expect(await reopened.chatBackup.abandon({ transaction, confirmed: true })).toEqual({ state: 'abandoned', transaction })
    expect(await memoryOf(pc, 'A', ['c1'])).toEqual(held)
    const row = JSON.parse(await readFile(join(pc.dataRoot, 'chat-backup', 'restore', transaction, 'restore.json'), 'utf8')).rows[0]
    expect(row.memoryParts).toEqual(['current']); expect(row.memoryKept).toBeUndefined()
    clock += 1000
    expect(await receive({ ...pc, service: reopened }, await reopened.chatBackup.revert({ id: transaction }))).toMatchObject({ state: 'applied' })
    expect(pc.db().characters[0].chats[0]).toEqual(pcChat); expect(await memoryOf(pc, 'A', ['c1'])).toEqual(pcMemory)
    const points = await reopened.chatBackup.local(); clock += 1000
    expect(await receive({ ...pc, service: reopened }, await reopened.chatBackup.revert({ id: points[0].id }))).toMatchObject({ state: 'applied' })
    expect(await memoryOf(pc, 'A', ['c1'])).toEqual(held); expect(pc.db().characters[0].chats[0].message[0].data).toBe('태블릿 대화')
})

test('Codex R4: the hold print compares content, not change times: a same-size rewrite with the old change time is still a change', async t => {
    const { resolveMemoryWorkspace } = await import('./risubard-memory-workspace')
    const dav = fixtureDav(), { pc, reopened, transaction } = await heldReceive(t, dav)
    const workspace = resolveMemoryWorkspace(pc.dataRoot, 'A', 'c1').directory
    const files = (await readdir(workspace, { recursive: true, withFileTypes: true })).filter((e: any) => e.isFile())
    const file = join((files[0] as any).parentPath ?? (files[0] as any).path, files[0].name), before = await stat(file), bytes = await readFile(file)
    bytes[bytes.length - 1] ^= 1; await writeFile(file, bytes); await utimes(file, before.atime, before.mtime)
    expect((await stat(file)).size).toBe(before.size)
    await expect(reopened.chatBackup.resume({ transaction })).rejects.toMatchObject({ code: 'CHAT_BACKUP_CHANGED' })
    expect(reopened.chatBackup.heldList().map((h: any) => h.transaction)).toEqual([transaction])
})

/** Codex R5 setup: the R4 「place taken」 case: a finish stopped after moving the workspace aside (before the slot), held, and a new
 *  workspace of the user's took the place; set aside leaves that piece in the point (memoryParts). */
async function placeTaken(t: any, dav: any, tag: string) {
    const tablet = await device(t, dav, 'tablet' + tag, db([card('A', [chat('c1', '태블릿 대화')])]))
    await wiki(tablet, 'A', 'c1', '## 태블릿 위키\n\n태블릿 사건')
    const pc = await device(t, dav, 'pc' + tag, db([card('A', [chat('c1', 'PC 대화')])]))
    await wiki(pc, 'A', 'c1', '## PC 위키\n\nPC 사건'); await slot(pc, 'A', 'c1', 'pcslot', 'PC 슬롯')
    const pcMemory = await memoryOf(pc, 'A', ['c1']), pcChat = pc.db().characters[0].chats[0]
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const prepared = await pc.service.chatBackup.prepare({ name: meta.name }), transaction = prepared.transaction
    const data = pc.db(); data.characters[0].chats[0] = structuredClone(prepared.chats[0].chat)
    await pc.service.chatBackup.arm(transaction, { chats: prepared.chats.map((r: any) => ({ characterId: r.characterId, chat: r.chat })) }); pc.save(data)
    await damagePointPage(pc, transaction, 'pcslot')
    await expect(pc.service.chatBackup.finish(transaction, true)).rejects.toThrow(/damaged/)
    const reopened = pc.make(); await reopened.chatBackup.hold(transaction)
    await wiki(pc, 'A', 'c1', '## 보류 중 새 위키\n\n사용자 작업')
    expect(await reopened.chatBackup.abandon({ transaction, confirmed: true })).toEqual({ state: 'abandoned', transaction })
    const row = JSON.parse(await readFile(join(pc.dataRoot, 'chat-backup', 'restore', transaction, 'restore.json'), 'utf8')).rows[0]
    expect(row.memoryParts).toEqual(['current'])
    return { pc, reopened, transaction, pcMemory, pcChat }
}

test('Codex R5: set-aside decides per chat: another chat changed while held does not leave this chat half installed; a repeated request gets the same answer', async t => {
    const dav = fixtureDav()
    const tablet = await device(t, dav, 'tablet5', db([card('A', [chat('c1', '태블릿 1'), chat('c2', '태블릿 2')])]))
    await wiki(tablet, 'A', 'c1', '## 태블릿 c1\n\n사건 1'); await wiki(tablet, 'A', 'c2', '## 태블릿 c2\n\n사건 2'); await slot(tablet, 'A', 'c2', 'tab2a', '슬롯 a')
    await wiki(tablet, 'A', 'c2', '## 태블릿 c2 둘째\n\n사건 2-2'); await slot(tablet, 'A', 'c2', 'tab2b', '슬롯 b')
    const pc = await device(t, dav, 'pc5', db([card('A', [chat('c1', 'PC 1'), chat('c2', 'PC 2')])]))
    await wiki(pc, 'A', 'c1', '## PC c1\n\nPC 1'); await wiki(pc, 'A', 'c2', '## PC c2\n\nPC 2'); await slot(pc, 'A', 'c2', 'pc2', 'PC 슬롯')
    const pcC2 = await memoryOf(pc, 'A', ['c2'])
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const prepared = await pc.service.chatBackup.prepare({ name: meta.name }), transaction = prepared.transaction
    const root = join(pc.dataRoot, 'chat-backup'), journal = JSON.parse(await readFile(join(root, 'apply', transaction + '.json'), 'utf8'))
    const r1 = journal.rows.findIndex((r: any) => r.chatId === 'c1'), r2 = journal.rows.findIndex((r: any) => r.chatId === 'c2'); expect(r1).toBeLessThan(r2)
    const slots = journal.rows[r2].memory.slots, others = new Set(slots.slice(0, -1).flatMap((s: any) => s.pages.map((p: any) => p.hash)))
    const page = slots[slots.length - 1].pages.find((p: any) => !others.has(p.hash)); expect(page).toBeTruthy()
    await rm(join(root, ...page.source.split('/')))
    const data = pc.db()
    for (const row of prepared.chats) { const target = data.characters.find((c: any) => c.chaId === row.characterId); target.chats[target.chats.findIndex((c: any) => c.id === row.chat.id)] = structuredClone(row.chat) }
    await pc.service.chatBackup.arm(transaction, { chats: prepared.chats.map((r: any) => ({ characterId: r.characterId, chat: r.chat })) }); pc.save(data)
    await expect(pc.service.chatBackup.finish(transaction, true)).rejects.toThrow(/Missing memory save page source|ENOENT/)
    const reopened = pc.make(); await reopened.chatBackup.hold(transaction)
    await wiki(pc, 'A', 'c1', '## 보류 중 c1\n\n사용자 작업') // c1 (fully received) changes while held; c2 does not
    expect(await reopened.chatBackup.abandon({ transaction, confirmed: true })).toEqual({ state: 'abandoned', transaction })
    expect(await memoryOf(pc, 'A', ['c2'])).toEqual(pcC2)
    const rows = JSON.parse(await readFile(join(root, 'restore', transaction, 'restore.json'), 'utf8')).rows
    expect(rows[r2]).toMatchObject({ memoryKept: true }); expect(rows[r1].memoryKept).toBeUndefined()
    expect(await reopened.chatBackup.abandon({ transaction, confirmed: true })).toEqual({ state: 'abandoned', transaction })
})

test('Codex R5: a set-aside stopped right after its decision, then the user works on: the changed piece stays in place and its original stays revertible', async t => {
    const { resolveMemoryWorkspace } = await import('./risubard-memory-workspace')
    const dav = fixtureDav(), { pc, reopened, transaction, pcMemory, pcChat, root, saveIds } = await installStopped(t, dav, '3')
    const journal = JSON.parse(await readFile(join(root, 'apply', transaction + '.json'), 'utf8'))
    const stagingWs = join(root, ...journal.rows[0].memory.ws.split('/'), '..')
    await rm(stagingWs, { recursive: true, force: true }); await writeFile(stagingWs, 'blocks the way back') // the first move fails
    await expect(reopened.chatBackup.abandon({ transaction, confirmed: true })).rejects.toThrow()
    expect(reopened.chatBackup.heldList().map((h: any) => h.transaction)).toEqual([transaction])
    await rm(stagingWs, { force: true })
    await wiki(pc, 'A', 'c1', '## 정리 중단 뒤 사용자 위키\n\n작업') // the user works on the (received) workspace
    const workspace = resolveMemoryWorkspace(pc.dataRoot, 'A', 'c1').directory, kept = (await readdir(workspace, { recursive: true })).sort()
    expect(await reopened.chatBackup.abandon({ transaction, confirmed: true })).toEqual({ state: 'abandoned', transaction })
    expect((await readdir(workspace, { recursive: true })).sort()).toEqual(kept)
    expect(await saveIds()).toEqual(['pcslot'])
    expect(JSON.parse(await readFile(join(root, 'restore', transaction, 'restore.json'), 'utf8')).rows[0].memoryParts).toEqual(['current'])
    clock += 1000
    expect(await receive({ ...pc, service: reopened }, await reopened.chatBackup.revert({ id: transaction }))).toMatchObject({ state: 'applied' })
    expect(pc.db().characters[0].chats[0]).toEqual(pcChat); expect(await memoryOf(pc, 'A', ['c1'])).toEqual(pcMemory)
})

test('Codex R5: a revert installs copies (its restore point keeps its pieces); an emptied memoryParts place is emptied again by reverting the revert', async t => {
    const { resolveMemoryWorkspace } = await import('./risubard-memory-workspace')
    const dav = fixtureDav(), { pc, reopened, transaction, pcMemory, pcChat } = await placeTaken(t, dav, '6')
    const workspace = resolveMemoryWorkspace(pc.dataRoot, 'A', 'c1').directory
    await rm(workspace, { recursive: true, force: true }) // the user removed that new workspace afterwards
    clock += 1000
    expect(await receive({ ...pc, service: reopened }, await reopened.chatBackup.revert({ id: transaction }))).toMatchObject({ state: 'applied' })
    expect(pc.db().characters[0].chats[0]).toEqual(pcChat); expect(await memoryOf(pc, 'A', ['c1'])).toEqual(pcMemory)
    expect(existsSync(join(pc.dataRoot, 'chat-backup', 'restore', transaction, 'memory', '0', 'current'))).toBe(true) // copied, not moved
    const points = await reopened.chatBackup.local(); clock += 1000
    expect(await receive({ ...pc, service: reopened }, await reopened.chatBackup.revert({ id: points[0].id }))).toMatchObject({ state: 'applied' })
    expect(existsSync(workspace)).toBe(false) // empty again, as it was
    expect(pc.db().characters[0].chats[0].message[0].data).toBe('태블릿 대화')
})

test('Codex R6: a set-aside stopped right after its decision, then the user removes the received workspace: it stays removed and its original stays revertible', async t => {
    const { resolveMemoryWorkspace } = await import('./risubard-memory-workspace')
    const dav = fixtureDav(), { pc, reopened, transaction, pcMemory, pcChat, root, saveIds } = await installStopped(t, dav, '7')
    const journal = JSON.parse(await readFile(join(root, 'apply', transaction + '.json'), 'utf8'))
    const stagingWs = join(root, ...journal.rows[0].memory.ws.split('/'), '..')
    await rm(stagingWs, { recursive: true, force: true }); await writeFile(stagingWs, 'blocks the way back') // the first move fails
    await expect(reopened.chatBackup.abandon({ transaction, confirmed: true })).rejects.toThrow()
    await rm(stagingWs, { force: true })
    const workspace = resolveMemoryWorkspace(pc.dataRoot, 'A', 'c1').directory
    await rm(workspace, { recursive: true, force: true }) // the user removes that workspace
    expect(await reopened.chatBackup.abandon({ transaction, confirmed: true })).toEqual({ state: 'abandoned', transaction })
    expect(existsSync(workspace)).toBe(false); expect(await saveIds()).toEqual(['pcslot'])
    expect(JSON.parse(await readFile(join(root, 'restore', transaction, 'restore.json'), 'utf8')).rows[0].memoryParts).toEqual(['current'])
    clock += 1000
    expect(await receive({ ...pc, service: reopened }, await reopened.chatBackup.revert({ id: transaction }))).toMatchObject({ state: 'applied' })
    expect(pc.db().characters[0].chats[0]).toEqual(pcChat); expect(await memoryOf(pc, 'A', ['c1'])).toEqual(pcMemory)
})

test('Codex R6: a staging folder left without its journal (stopped while being prepared) is removed at start; a set-aside one stays', async t => {
    const dav = fixtureDav(), pc = await device(t, dav, 'pc8', db([card('A', [chat('c1', 'PC')])]))
    const apply = join(pc.dataRoot, 'chat-backup', 'apply'), orphan = join(apply, '11111111-2222-4333-8444-555555555555'), aside = join(apply, '66666666-7777-4888-8999-aaaaaaaaaaaa')
    await mkdir(join(orphan, 'memory', '0', 'current'), { recursive: true }); await writeFile(join(orphan, 'memory', '0', 'current', 'x.md'), 'copy')
    await mkdir(aside, { recursive: true }); await writeFile(join(aside, 'set-aside-journal.json'), '{}')
    pc.make()
    expect(existsSync(orphan)).toBe(false); expect(existsSync(aside)).toBe(true)
    expect(await pc.service.chatBackup.abandon({ transaction: '66666666-7777-4888-8999-aaaaaaaaaaaa', confirmed: true })).toEqual({ state: 'abandoned', transaction: '66666666-7777-4888-8999-aaaaaaaaaaaa' })
})

test('Codex R7: a finish stopped while installing, then the user removes the installed workspace before the hold: setting aside keeps it removed; its original stays revertible', async t => {
    const { resolveMemoryWorkspace } = await import('./risubard-memory-workspace')
    const dav = fixtureDav()
    const { pc, reopened, transaction, pcMemory, pcChat, root, saveIds } = await installStopped(t, dav, 'r7a', async pc => { await rm(resolveMemoryWorkspace(pc.dataRoot, 'A', 'c1').directory, { recursive: true, force: true }) })
    const workspace = resolveMemoryWorkspace(pc.dataRoot, 'A', 'c1').directory
    expect(existsSync(workspace)).toBe(false)
    expect(await reopened.chatBackup.abandon({ transaction, confirmed: true })).toEqual({ state: 'abandoned', transaction })
    expect(existsSync(workspace)).toBe(false); expect(await saveIds()).toEqual(['pcslot'])
    expect(JSON.parse(await readFile(join(root, 'restore', transaction, 'restore.json'), 'utf8')).rows[0].memoryParts).toEqual(['current'])
    clock += 1000
    expect(await receive({ ...pc, service: reopened }, await reopened.chatBackup.revert({ id: transaction }))).toMatchObject({ state: 'applied' })
    expect(pc.db().characters[0].chats[0]).toEqual(pcChat); expect(await memoryOf(pc, 'A', ['c1'])).toEqual(pcMemory)
})

test('Codex R7: an upload stopped by an exit leaves its packing folder; it is removed at start (only upload-* folders under work/)', async t => {
    const dav = fixtureDav(), pc = await device(t, dav, 'pc-r7b', db([card('A', [chat('c1', 'PC')])]))
    const work = join(pc.dataRoot, 'chat-backup', 'work'), left = join(work, 'upload-abc123'), other = join(work, 'not-an-upload')
    await mkdir(left, { recursive: true }); await writeFile(join(left, 'chat-0.json'), '{}'); await mkdir(other, { recursive: true })
    pc.make()
    expect(existsSync(left)).toBe(false); expect(existsSync(other)).toBe(true)
    expect(await pc.service.chatBackup.upload({ device: { kind: 'pc' } })).toMatchObject({ chatCount: 1 })
})

test('Codex R7: the revert space check counts only what that revert writes (rows it takes, places it swaps, this device\'s slot pages); a refusal leaves nothing', async t => {
    const fsPromises = (await import('node:fs/promises')).default
    const dav = fixtureDav()
    const tablet = await device(t, dav, 'tablet-r7c', db([card('A', [chat('c1', '태블릿 A')]), card('B', [chat('c2', '태블릿 B')])]))
    const pc = await device(t, dav, 'pc-r7c', db([card('A', [chat('c1', 'PC A')]), card('B', [chat('c2', 'PC B')])]))
    await wiki(pc, 'A', 'c1', '## PC 위키\n\nPC 사건'); await wiki(pc, 'B', 'c2', '## PC B 위키\n\nB 사건'); await slot(pc, 'A', 'c1', 'pcslot', 'PC 슬롯')
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const prepared = await pc.service.chatBackup.prepare({ name: meta.name }), id = prepared.transaction
    expect(await receive(pc, prepared)).toMatchObject({ state: 'applied' })
    const pointDir = join(pc.dataRoot, 'chat-backup', 'restore', id), point = JSON.parse(await readFile(join(pointDir, 'restore.json'), 'utf8'))
    const b = point.rows.findIndex((r: any) => r.characterId === 'B'); expect(b).toBeGreaterThanOrEqual(0)
    await rm(join(pointDir, 'chats', `${b}.json`)) // row B has no chat copy: this revert does not take it
    await mkdir(join(pointDir, 'memory', String(b), 'current'), { recursive: true }); await writeFile(join(pointDir, 'memory', String(b), 'current', 'big.bin'), Buffer.alloc(3 * 1024 * 1024))
    const apply = join(pc.dataRoot, 'chat-backup', 'apply'), before = (await readdir(apply)).sort(), reserve = 64 * 1024 * 1024
    const room = (free: number) => vi.spyOn(fsPromises, 'statfs').mockResolvedValue({ bavail: BigInt(free), bsize: 1n } as any)
    let spy = room(reserve + 10)
    try { await expect(pc.service.chatBackup.revert({ id })).rejects.toMatchObject({ code: 'CHAT_BACKUP_SPACE' }) } finally { spy.mockRestore() }
    expect((await readdir(apply)).sort()).toEqual(before); expect(pc.service.chatBackup.pending()).toBe(false)
    spy = room(reserve + 1024 * 1024)
    let reverted: any; try { reverted = await pc.service.chatBackup.revert({ id }) } finally { spy.mockRestore() }
    expect(reverted.chats.map((r: any) => r.characterId)).toEqual(['A'])
    clock += 1000
    expect(await receive(pc, reverted)).toMatchObject({ state: 'applied' })
    expect(pc.db().characters.find((c: any) => c.chaId === 'A').chats[0].message[0].data).toBe('PC A')
})

test('Codex R8: while chat backup work runs outside the write gate the PC stop routes are refused; ordinary writes are not', async t => {
    const dav = fixtureDav(), pc = await device(t, dav, 'pc-r8a', db([card('A', [chat('c1', 'PC')])]))
    const stop = { path: '/api/server-shutdown', headers: {} }, browserStop = { path: '/api/shutdown-from-browser', headers: {} }, write = { path: '/api/write', headers: {} }
    expect(() => pc.service.assertWrite(stop)).not.toThrow()
    const running = pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    expect(pc.service.chatBackup.busy()).toBe(true)
    expect(() => pc.service.assertWrite(stop)).toThrow(expect.objectContaining({ code: 'CHAT_BACKUP_BUSY', status: 423 }))
    expect(() => pc.service.assertWrite(browserStop)).toThrow(expect.objectContaining({ code: 'CHAT_BACKUP_BUSY' }))
    expect(() => pc.service.assertWrite(write)).not.toThrow()
    await running
    expect(pc.service.chatBackup.busy()).toBe(false); expect(() => pc.service.assertWrite(stop)).not.toThrow()
    await expect(pc.service.chatBackup.revert({ id: '11111111-2222-4333-8444-555555555555' })).rejects.toThrow()
    expect(pc.service.chatBackup.busy()).toBe(false) // cleared on failure too
    // Codex R9: any case or a trailing slash is the same route; a prepared receive waiting for its client to arm it refuses the stop too.
    const tablet = await device(t, dav, 'tablet-r8a', db([card('A', [chat('c1', '태블릿')])]))
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const prepared = await pc.service.chatBackup.prepare({ name: meta.name })
    expect(pc.service.chatBackup.busy()).toBe(false); expect(pc.service.chatBackup.pending()).toBe(true)
    for (const path of ['/api/server-shutdown', '/API/Server-Shutdown/', '/api/shutdown-from-browser/']) expect(() => pc.service.assertWrite({ path, headers: {} })).toThrow(expect.objectContaining({ code: 'CHAT_BACKUP_BUSY' }))
    expect(() => pc.service.assertWrite(write)).not.toThrow()
    expect(await receive(pc, prepared)).toMatchObject({ state: 'applied' })
    expect(() => pc.service.assertWrite(stop)).not.toThrow()
})

test('Codex R8: the revert space check also counts a restored slot\'s pages the live store no longer has (the finish copies them back)', async t => {
    const fsPromises = (await import('node:fs/promises')).default
    const { resolveMemoryWorkspace } = await import('./risubard-memory-workspace'); const { memorySaveWorkspaceId } = await import('./risubard-memory-save')
    const { SAVE_FILES, parseSavedFiles, saveStoreDirectory } = await import('./risubard-memory-save-store')
    const dav = fixtureDav()
    const tablet = await device(t, dav, 'tablet-r8b', db([card('A', [chat('c1', '태블릿 A')])]))
    const pc = await device(t, dav, 'pc-r8b', db([card('A', [chat('c1', 'PC A')])]))
    await wiki(pc, 'A', 'c1', '## PC 위키\n\nPC 사건'); await slot(pc, 'A', 'c1', 'pcslot', 'PC 슬롯')
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const prepared = await pc.service.chatBackup.prepare({ name: meta.name }), id = prepared.transaction
    expect(await receive(pc, prepared)).toMatchObject({ state: 'applied' })
    const aside = join(pc.dataRoot, 'chat-backup', 'restore', id, 'memory', '0')
    const pages = parseSavedFiles(await readFile(join(aside, 'slots', Buffer.from('pcslot').toString('base64url'), SAVE_FILES), 'utf8'))
    const store = saveStoreDirectory(resolveMemoryWorkspace(pc.dataRoot, 'A', memorySaveWorkspaceId('pcslot')).directory)
    expect(pages.length).toBeGreaterThan(0)
    const page = pages[0], live = join(store, page.hash.slice(0, 2), page.hash), kept = await readFile(live)
    await writeFile(join(aside, 'save-store', page.hash.slice(0, 2), page.hash), Buffer.alloc(3 * 1024 * 1024)) // stands for a large page in the point
    for (const p of pages) await rm(join(store, p.hash.slice(0, 2), p.hash), { force: true }) // collected from the live store
    const reserve = 64 * 1024 * 1024, room = () => vi.spyOn(fsPromises, 'statfs').mockResolvedValue({ bavail: BigInt(reserve + 1024 * 1024), bsize: 1n } as any)
    let spy = room()
    try { await expect(pc.service.chatBackup.revert({ id })).rejects.toMatchObject({ code: 'CHAT_BACKUP_SPACE' }) } finally { spy.mockRestore() }
    await mkdir(join(store, page.hash.slice(0, 2)), { recursive: true }); await writeFile(live, kept) // the live store has that page again
    for (const p of pages.slice(1)) { const from = join(aside, 'save-store', p.hash.slice(0, 2), p.hash); await mkdir(join(store, p.hash.slice(0, 2)), { recursive: true }); await writeFile(join(store, p.hash.slice(0, 2), p.hash), await readFile(from)) }
    spy = room()
    try { expect((await pc.service.chatBackup.revert({ id })).chats.map((r: any) => r.chat.id)).toEqual(['c1']) } finally { spy.mockRestore() }
})

test('Codex R9: two restored slots sharing a page the live store lacks count that page once (the finish copies it once)', async t => {
    const fsPromises = (await import('node:fs/promises')).default
    const { resolveMemoryWorkspace } = await import('./risubard-memory-workspace'); const { memorySaveWorkspaceId } = await import('./risubard-memory-save')
    const { SAVE_FILES, parseSavedFiles, saveStoreDirectory } = await import('./risubard-memory-save-store')
    const dav = fixtureDav()
    const tablet = await device(t, dav, 'tablet-r9', db([card('A', [chat('c1', '태블릿 A')])]))
    const pc = await device(t, dav, 'pc-r9', db([card('A', [chat('c1', 'PC A')])]))
    await wiki(pc, 'A', 'c1', '## PC 위키\n\nPC 사건'); await slot(pc, 'A', 'c1', 'pcslot', 'PC 슬롯'); await slot(pc, 'A', 'c1', 'pcslot2', 'PC 슬롯 둘') // same Wiki: shared pages
    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const prepared = await pc.service.chatBackup.prepare({ name: meta.name }), id = prepared.transaction
    expect(await receive(pc, prepared)).toMatchObject({ state: 'applied' })
    const aside = join(pc.dataRoot, 'chat-backup', 'restore', id, 'memory', '0')
    const list = async (s: string) => parseSavedFiles(await readFile(join(aside, 'slots', Buffer.from(s).toString('base64url'), SAVE_FILES), 'utf8')).map((p: any) => p.hash)
    const one = await list('pcslot'), two = await list('pcslot2'), shared = one.filter((h: string) => two.includes(h))
    expect(shared.length).toBeGreaterThan(0)
    const store = saveStoreDirectory(resolveMemoryWorkspace(pc.dataRoot, 'A', memorySaveWorkspaceId('pcslot')).directory)
    expect(saveStoreDirectory(resolveMemoryWorkspace(pc.dataRoot, 'A', memorySaveWorkspaceId('pcslot2')).directory)).toBe(store)
    const big = shared[0]
    await writeFile(join(aside, 'save-store', big.slice(0, 2), big), Buffer.alloc(3 * 1024 * 1024)) // stands for a large shared page
    await rm(join(store, big.slice(0, 2), big), { force: true }) // collected from the live store; the other pages stay
    const reserve = 64 * 1024 * 1024
    const spy = vi.spyOn(fsPromises, 'statfs').mockResolvedValue({ bavail: BigInt(reserve + 4 * 1024 * 1024), bsize: 1n } as any) // room for it once, not twice
    try { expect((await pc.service.chatBackup.revert({ id })).chats.map((r: any) => r.chat.id)).toEqual(['c1']) } finally { spy.mockRestore() }
})

// ---------------------------------------------------------------- 2026-12-11 ver8: a card imported on each device by itself ----------------------------------------------------------------
// 거니 (12-11 00:12): 「똑같은 캐릭터 카드인데 기기에 없는 캐릭터라고 건너 뛰어지는데?」 — the card import makes a new chaId on each device,
// so the ver7 rule (the same chaId only) skipped the PC's chats on the tablet. The panel now picks the character of this device per backup
// character (default: the same chaId, the same card by the play-set rule, or the only character of that name), and the chat with its memory
// is received into it.
const NAME = '마물소녀도감 1.4.7-ver5 ver'

test('ver8: another chaId with the same name: the list suggests it; the chat, its Wiki and slot are received into it and belong to it; again = unchanged; 받지 않음; a vanished choice is refused; revert', async t => {
    const dav = fixtureDav()
    const pc = await device(t, dav, 'pc', db([card('S', [chat('x1', 'PC에서 한 대화', { message: [{ role: 'char', data: 'PC에서 한 대화', saying: 'S' }] })], { name: NAME })]))
    await wiki(pc, 'S', 'x1', '## PC 위키\n\nPC 사건')
    await slot(pc, 'S', 'x1', 'pcslot', 'PC 슬롯')
    // A Bard record that names its character (as BardLore receipts and snapshots do): it must name this device's character after the receive.
    await writeFile(join(resolveMemoryWorkspace(pc.dataRoot, 'S', 'x1').directory, 'source-record.json'), JSON.stringify({ characterId: 'S', chatId: 'x1', sourceIds: ['character-description:S', 'lorebook:character%3AS:id:only-on-S'] }))
    const tablet = await device(t, dav, 'tablet', db([card('T', [chat('t1', '태블릿 대화')], { name: NAME }), card('O', [], { name: '다른 카드' })]))
    const meta = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    const listed = (await tablet.service.chatBackup.list()).find((e: any) => e.name === meta.name)
    expect(listed.characters).toEqual([{ chaId: 'S', name: NAME, chats: 1, messages: 1, type: 'character', match: { target: 'T', by: 'name', candidates: ['T'] } }])

    // Without a choice the old rule stands (the same chaId only); 받지 않음 receives nothing; a choice that is gone is refused, nothing changes.
    expect(await tablet.service.chatBackup.prepare({ name: meta.name })).toEqual({ empty: true, summary: expect.objectContaining({ skippedCharacters: [{ chaId: 'S', name: NAME, chats: 1 }] }) })
    expect(await tablet.service.chatBackup.prepare({ name: meta.name, targets: { S: null } })).toEqual({ empty: true, summary: expect.objectContaining({ notSelected: 1, skippedCharacters: [] }) })
    await expect(tablet.service.chatBackup.prepare({ name: meta.name, targets: { S: 'gone' } })).rejects.toThrow(/고른 캐릭터가 이 기기에 없어요/)

    const prepared = await tablet.service.chatBackup.prepare({ name: meta.name, targets: { S: 'T' } })
    expect(prepared.summary).toMatchObject({ added: 1, replaced: 0, skippedCharacters: [], unlinked: 1, received: [{ chaId: 'S', name: NAME, target: 'T', targetName: NAME, chats: 1 }] })
    const moved = prepared.chats[0].chat.id // an id of this character, fixed per (first chat, receiving character)
    expect(moved).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(prepared.chats.map((r: any) => [r.characterId, r.chat.id, r.action, r.chat.message[0].saying, r.chat.risuChatBackupOrigin])).toEqual([['T', moved, 'add', 'T', { chaId: 'S', chatId: 'x1' }]])
    expect(await receive(tablet, prepared)).toMatchObject({ state: 'applied', chats: 1 })
    const after = tablet.db()
    expect(after.characters.map((c: any) => [c.chaId, c.chats.map((ch: any) => ch.id)])).toEqual([['T', ['t1', moved]], ['O', []]]) // no character is created
    expect(after.characters[0].chats[1].message[0]).toMatchObject({ data: 'PC에서 한 대화', saying: 'T' })
    expect(after.characters[0].desc).toBe('CARD-BODY-T') // the card itself is untouched
    const memory = await memoryOf(tablet, 'T', [moved])
    expect(memory[0].files.length).toBeGreaterThan(0)
    expect(memory[0].slots.map((s: any) => s[0])).toEqual(['pcslot'])
    expect((await listMemorySaveSlots({ userDataDirectory: tablet.dataRoot, characterId: 'T', sourceChatId: moved })).map((s: any) => s.saveId)).toEqual(['pcslot'])
    // The memory is this device's T/x1 and its records name T (relinked with the play-set helper), never the PC's S.
    expect(JSON.parse(await readFile(join(resolveMemoryWorkspace(tablet.dataRoot, 'T', moved).directory, 'source-record.json'), 'utf8'))).toEqual({ characterId: 'T', chatId: moved, sourceIds: ['character-description:T', 'lorebook:character%3AS:id:only-on-S'] }) // T has no such lore entry: counted (unlinked) and kept
    expect(existsSync(resolveMemoryWorkspace(tablet.dataRoot, 'S', 'x1').directory)).toBe(false)
    expect(existsSync(resolveMemoryWorkspace(tablet.dataRoot, 'T', 'x1').directory)).toBe(false)
    // Codex R2: the slot's chat carries the same origin mark (loading the slot keeps the way back to x1)
    const slotChat = decodeMemorySaveChat(await readFile(join(resolveMemoryWorkspace(tablet.dataRoot, 'T', memorySaveWorkspaceId('pcslot')).directory, 'chat.bin')))
    expect([slotChat.id, slotChat.risuChatBackupOrigin]).toEqual([moved, { chaId: 'S', chatId: 'x1' }])

    // The same backup again: unchanged (its relinked chat and memory are what this device has).
    expect(await tablet.service.chatBackup.prepare({ name: meta.name, targets: { S: 'T' } })).toEqual({ empty: true, summary: expect.objectContaining({ unchanged: 1, added: 0, replaced: 0 }) })

    // The PC plays on; the newer backup replaces the tablet's copy in T (restore point kept) and a revert brings T's copy back.
    const before = structuredClone(after.characters[0].chats[1])
    const pdb = pc.db(); pdb.characters[0].chats[0].message.push({ role: 'user', data: 'PC에서 이어서', saying: 'S' }); pc.save(pdb)
    clock += 1000
    const second = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    const again = await tablet.service.chatBackup.prepare({ name: second.name, targets: { S: 'T' } })
    expect(again.summary).toMatchObject({ replaced: 1, added: 0, received: [{ target: 'T', chats: 1 }] })
    expect(await receive(tablet, again)).toMatchObject({ state: 'applied', chats: 1 })
    expect(tablet.db().characters[0].chats[1].message.map((m: any) => [m.data, m.saying])).toEqual([['PC에서 한 대화', 'T'], ['PC에서 이어서', 'T']])
    const points = await tablet.service.chatBackup.local()
    expect(points[0]).toMatchObject({ kind: 'receive', replaced: 1, chats: [{ characterId: 'T', chatId: moved, action: 'replace' }] })
    clock += 1000
    expect(await receive(tablet, await tablet.service.chatBackup.revert({ id: points[0].id }))).toMatchObject({ state: 'applied', chats: 1 })
    expect(tablet.db().characters[0].chats[1]).toEqual(before)
    // The way back: the tablet's backup received on the PC into S replaces the PC's own x1 (its first chat), never a copy; t1 goes in as a new chat of S.
    clock += 1000
    const back = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const home = await pc.service.chatBackup.prepare({ name: back.name, targets: { T: 'S' } })
    expect(home.chats.map((r: any) => [r.characterId, r.chat.id === 't1' ? 't1' : r.chat.id === 'x1' ? 'x1' : 'new', r.action, r.chat.risuChatBackupOrigin ?? null])).toEqual([['S', 'new', 'add', { chaId: 'T', chatId: 't1' }], ['S', 'x1', 'replace', null]])
    expect(await receive(pc, home)).toMatchObject({ state: 'applied', chats: 2 })
    expect(pc.db().characters[0].chats.find((c: any) => c.id === 'x1').message.map((m: any) => [m.data, m.saying])).toEqual([['PC에서 한 대화', 'S']])
    expect(pc.db().characters.map((c: any) => c.chaId)).toEqual(['S'])
})

test('ver8: the default target: the same card received through 「캐릭터+대화 보내기」 (either way round) comes before the name; two characters of that name suggest none', async t => {
    const dav = fixtureDav()
    const pc = await device(t, dav, 'pc', db([card('S1', [chat('a', 'a')], { name: '같은 이름' }), card('S2', [chat('b', 'b')], { name: '받은 카드', risuTransferOriginalId: 'T2' }),
        card('S3', [chat('c', 'c')], { name: '보낸 카드' }), card('S4', [chat('d', 'd')], { name: '없는 카드' })]))
    const tablet = await device(t, dav, 'tablet', db([card('T1a', [], { name: '같은 이름' }), card('T1b', [], { name: ' 같은 이름 ' }), card('T2', [], { name: '이름이 바뀐 카드' }),
        card('T3', [], { name: '다른 이름', risuTransferOriginalId: 'S3' }), card('T4', [], { name: '보낸 카드' })]))
    const meta = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    const listed = (await tablet.service.chatBackup.list()).find((e: any) => e.name === meta.name)
    expect(Object.fromEntries(listed.characters.map((c: any) => [c.chaId, [c.originalId ?? null, c.match]]))).toEqual({
        S1: [null, { target: null, by: null, candidates: ['T1a', 'T1b'] }],
        S2: ['T2', { target: 'T2', by: 'card', candidates: ['T2'] }],
        S3: [null, { target: 'T3', by: 'card', candidates: ['T3'] }],
        S4: [null, { target: null, by: null, candidates: [] }],
    })
    // The PC (sender) itself: every character is its own.
    expect((await pc.service.chatBackup.list())[0].characters.map((c: any) => c.match)).toEqual(['S1', 'S2', 'S3', 'S4'].map(id => ({ target: id, by: 'id', candidates: [id] })))
})

test('ver8: auto sync (chats only) afterwards: a chat received into another card stays where it is on both devices (the other side waits), no loop', async t => {
    const dav = fixtureDav()
    const base = (chaId: string, chats: any[]) => ({ language: 'ko', botPresets: [], modules: [], personas: [], loreBook: [], plugins: [], characters: [card(chaId, chats, { name: NAME })] })
    const pc = await device(t, dav, 'pc', base('S', [chat('x1', 'PC 대화')])), tablet = await device(t, dav, 'tablet', base('T', [chat('t1', '태블릿 대화')]))
    for (const d of [pc, tablet]) { d.storage.kvSet('assets/icon.png', Buffer.from('ICON-BYTES-card-picture')); d.service.setSyncScope({ scope: 'chats' }); d.service.enable({ workspaceId: 'ws-ver8' }) }
    const cycle = async (d: any) => { await d.service.snapshot(); await d.service.publish(); await d.service.pull(); return settle(d) }
    const shape = (d: any) => d.db().characters.map((c: any) => [c.chaId, c.chats.map((ch: any) => [ch.id, ch.message.map((m: any) => m.data)])])
    for (let i = 0; i < 2; i++) { await cycle(pc); await cycle(tablet) }
    expect(shape(tablet)).toEqual([['T', [['t1', ['태블릿 대화']]]]]) // the PC's chat waits on the tablet (its card S is not there)
    expect(shape(pc)).toEqual([['S', [['x1', ['PC 대화']]]]])

    const meta = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    const prepared = await tablet.service.chatBackup.prepare({ name: meta.name, targets: { S: 'T' } }), moved = prepared.chats[0].chat.id
    expect(await receive(tablet, prepared)).toMatchObject({ state: 'applied', chats: 1 })
    expect((await tablet.service.snapshot()).committed).toMatchObject({ revisions: 1, tombstones: 0 }) // the received chat goes up once, as a chat of T
    expect((await tablet.service.snapshot()).committed).toBeNull() // no loop
    for (let i = 0; i < 2; i++) { await cycle(tablet); await cycle(pc) }
    expect(shape(tablet)).toEqual([['T', [['t1', ['태블릿 대화']], [moved, ['PC 대화']]]]])
    expect(shape(pc)).toEqual([['S', [['x1', ['PC 대화']]]]]) // nothing moved, copied or created on the PC
    for (const d of [pc, tablet]) expect((await d.service.snapshot()).committed).toBeNull()

    // The PC plays on: its chat x1 under S never lands in T by itself; the tablet's copy (an id of T) never reaches S either (each waits for its card).
    const pdb = pc.db(); pdb.characters[0].chats[0].message.push({ role: 'user', data: 'PC에서 이어서' }); pc.save(pdb)
    for (let i = 0; i < 2; i++) { await cycle(pc); await cycle(tablet) }
    expect(shape(tablet)).toEqual([['T', [['t1', ['태블릿 대화']], [moved, ['PC 대화']]]]])
    expect(shape(pc)).toEqual([['S', [['x1', ['PC 대화', 'PC에서 이어서']]]]])
    for (const d of [pc, tablet]) expect((await d.service.snapshot()).committed).toBeNull()
})

test('Codex R1 (ver8): full-scope auto sync after a receive into another card converges (no chat id owned by two cards, no loop); nothing is lost or overwritten', async t => {
    const dav = fixtureDav()
    const base = (chaId: string, chats: any[]) => ({ language: 'ko', botPresets: [], modules: [], personas: [], loreBook: [], plugins: [], characters: [card(chaId, chats, { name: NAME })] })
    const pc = await device(t, dav, 'pc', base('S', [chat('x1', 'PC 대화')])), tablet = await device(t, dav, 'tablet', base('T', [chat('t1', '태블릿 대화')]))
    for (const d of [pc, tablet]) d.storage.kvSet('assets/icon.png', Buffer.from('ICON-BYTES-card-picture'))
    const cycle = async (d: any) => { await d.service.snapshot(); await d.service.publish(); await d.service.pull(); return settle(d) }
    const byId = (a: any, b: any) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0, norm = (x: any[]) => x.map(([id, chats]: any) => [id, [...chats].sort(byId)]).sort(byId) // chat order inside a card may differ by device
    const shape = (d: any) => norm(d.db().characters.map((c: any) => [c.chaId, c.chats.map((ch: any) => [ch.id, ch.message.map((m: any) => m.data)])]))
    // The PC syncs (full scope) and puts a backup on the NAS; the tablet receives it into its own card T before its first sync (S is not there yet).
    pc.service.enable({ workspaceId: 'ws-full' }); await cycle(pc)
    const meta = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    const prepared = await tablet.service.chatBackup.prepare({ name: meta.name, targets: { S: 'T' } }), moved = prepared.chats[0].chat.id
    expect(await receive(tablet, prepared)).toMatchObject({ state: 'applied', chats: 1 })
    tablet.service.enable({ workspaceId: 'ws-full' })
    for (let i = 0; i < 2; i++) { await cycle(tablet); await cycle(pc) }
    // Full scope shares both cards with their chats: S has the PC's chat, T the tablet's and the received copy, on both devices alike.
    const settled = [['S', [['x1', ['PC 대화']]]], ['T', [['t1', ['태블릿 대화']], [moved, ['PC 대화']]]]]
    for (const d of [pc, tablet]) { expect(shape(d)).toEqual(norm(settled)); expect((await d.service.snapshot()).committed).toBeNull() } // converged, no loop
    // Each device plays on: each copy keeps its own continuation on both devices.
    const pdb = pc.db(); pdb.characters.find((c: any) => c.chaId === 'S').chats[0].message.push({ role: 'user', data: 'PC에서 이어서' }); pc.save(pdb)
    const tdb = tablet.db(); tdb.characters.find((c: any) => c.chaId === 'T').chats.find((c: any) => c.id === moved).message.push({ role: 'user', data: '태블릿에서 이어서' }); tablet.save(tdb)
    for (let i = 0; i < 2; i++) { await cycle(pc); await cycle(tablet) }
    const played = [['S', [['x1', ['PC 대화', 'PC에서 이어서']]]], ['T', [['t1', ['태블릿 대화']], [moved, ['PC 대화', '태블릿에서 이어서']]]]]
    for (const d of [pc, tablet]) { expect(shape(d)).toEqual(norm(played)); expect((await d.service.snapshot()).committed).toBeNull() }
})

test('Codex R1 (ver8): two backup characters received into one character with the same save slot id: the second is skipped as a slot conflict (the finish never stops on an occupied slot)', async t => {
    const dav = fixtureDav()
    const pc = await device(t, dav, 'pc', db([card('S1', [chat('a1', '첫째')], { name: '하나' }), card('S2', [chat('a2', '둘째')], { name: '둘' })]))
    await slot(pc, 'S1', 'a1', 'same-slot', '첫째 슬롯'); await slot(pc, 'S2', 'a2', 'same-slot', '둘째 슬롯')
    const tablet = await device(t, dav, 'tablet', db([card('T', [], { name: '받는 카드' })]))
    const meta = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    const prepared = await tablet.service.chatBackup.prepare({ name: meta.name, targets: { S1: 'T', S2: 'T' } })
    expect(prepared.summary).toMatchObject({ added: 1, skippedChats: [{ chatId: 'a2', reason: 'slot-conflict' }] }) // reported by its backup id
    expect(await receive(tablet, prepared)).toMatchObject({ state: 'applied', chats: 1 })
    expect((await listMemorySaveSlots({ userDataDirectory: tablet.dataRoot, characterId: 'T', sourceChatId: prepared.chats[0].chat.id })).map((s: any) => s.saveId)).toEqual(['same-slot'])
})

test('Codex R1 (ver8): the default target never crosses a group and a single character (the listing record says which it is)', async t => {
    const dav = fixtureDav()
    const pc = await device(t, dav, 'pc', db([card('G', [chat('g1', '그룹 대화')], { name: '같은 이름', type: 'group' }), card('C', [chat('c1', '단독 대화')], { name: '다른 이름' })]))
    const tablet = await device(t, dav, 'tablet', db([card('TC', [], { name: '같은 이름' }), card('TG', [], { name: '다른 이름', type: 'group' })]))
    const meta = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    const listed = (await tablet.service.chatBackup.list()).find((e: any) => e.name === meta.name)
    expect(Object.fromEntries(listed.characters.map((c: any) => [c.chaId, [c.type, c.match]]))).toEqual({
        G: ['group', { target: null, by: null, candidates: [] }], C: ['character', { target: null, by: null, candidates: [] }] })
})

test('Codex R2 (ver8): the origin mark counts only on the chat it was made for: a copy or branch of a received chat, or a forged mark, comes back as a new chat (the first chat is replaced once)', async t => {
    const dav = fixtureDav()
    const pc = await device(t, dav, 'pc', db([card('S', [chat('x1', 'PC 대화')], { name: NAME })]))
    const tablet = await device(t, dav, 'tablet', db([card('T', [], { name: NAME })]))
    const meta = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    const prepared = await tablet.service.chatBackup.prepare({ name: meta.name, targets: { S: 'T' } }), moved = prepared.chats[0].chat.id
    await receive(tablet, prepared)
    // On the tablet: a copy of the received chat (another id, the same mark) placed first, and a chat with a forged mark.
    const tdb = tablet.db(), received = tdb.characters[0].chats[0]
    tdb.characters[0].chats = [{ ...structuredClone(received), id: 'copy1', name: '복사본' }, received, chat('fake', '위조', { risuChatBackupOrigin: { chaId: 'S', chatId: 'x1' } })]
    tablet.save(tdb)
    clock += 1000
    const back = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    const home = await pc.service.chatBackup.prepare({ name: back.name, targets: { T: 'S' } })
    expect(home.summary.skippedChats).toEqual([])
    // The copy and the forged chat come in as new chats of S; the received chat is the PC's x1 again (the same content: unchanged), once.
    expect(home.chats.map((r: any) => [r.chat.name, r.action])).toEqual([['복사본', 'add'], ['fake', 'add']])
    expect(home.chats.every((r: any) => r.chat.id !== 'x1' && r.chat.id !== moved && r.chat.risuChatBackupOrigin?.chatId !== 'x1')).toBe(true)
    expect(home.summary).toMatchObject({ added: 2, unchanged: 1, replaced: 0 })
})

test('Codex R2 (ver8): chats received together keep pointing to each other (a gallery slot of one chat names another chat of the same backup character)', async t => {
    const dav = fixtureDav()
    const pc = await device(t, dav, 'pc', db([card('S', [chat('x1', '첫 대화', { risuBardGallery: { slots: [{ sourceChatId: 'x2', messages: [] }] } }), chat('x2', '둘째 대화')], { name: NAME })]))
    const tablet = await device(t, dav, 'tablet', db([card('T', [], { name: NAME })]))
    const meta = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    const prepared = await tablet.service.chatBackup.prepare({ name: meta.name, targets: { S: 'T' } })
    const [first, second] = prepared.chats.map((r: any) => r.chat)
    expect(first.risuBardGallery.slots.map((g: any) => g.sourceChatId)).toEqual([second.id])
    expect(second.id).not.toBe('x2')
})

test('Codex R3 (ver8): the quick and auto save slots of a chat received into another character follow its id there (quick load finds them), other slots keep theirs; back home they are the first ones again', async t => {
    const dav = fixtureDav()
    const pc = await device(t, dav, 'pc', db([card('S', [chat('x1', 'PC 대화')], { name: NAME })]))
    const quick = quickSaveId('x1'), auto = autoSaveId('x1', 6, 5, 5)
    for (const saveId of [quick, auto, 'manual-slot']) await slot(pc, 'S', 'x1', saveId, saveId)
    const tablet = await device(t, dav, 'tablet', db([card('T', [], { name: NAME })]))
    const meta = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    const prepared = await tablet.service.chatBackup.prepare({ name: meta.name, targets: { S: 'T' } }), moved = prepared.chats[0].chat.id
    expect(await receive(tablet, prepared)).toMatchObject({ state: 'applied', chats: 1 })
    const here = (await listMemorySaveSlots({ userDataDirectory: tablet.dataRoot, characterId: 'T', sourceChatId: moved })).map((s: any) => s.saveId).sort()
    expect(here).toEqual([quickSaveId(moved), autoSaveId(moved, 6, 5, 5), 'manual-slot'].sort())
    expect(await tablet.service.chatBackup.prepare({ name: meta.name, targets: { S: 'T' } })).toMatchObject({ empty: true, summary: { unchanged: 1 } }) // again: nothing to change
    // Back to the PC into S: the first chat x1 with its own slot names (unchanged: the same content and memory).
    clock += 1000
    const back = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    expect(await pc.service.chatBackup.prepare({ name: back.name, targets: { T: 'S' } })).toMatchObject({ empty: true, summary: { unchanged: 1, added: 0, skippedChats: [] } })
})

// ------------------------------------------------ 2026-12-11 (ver9): 기기별 최신 백업만 ------------------------------------------------
// 거니 (12/11 05:24): 「동기화 하면 좀 기존목록을 없애고 새것만 남겨라」 → a successful 「대화 NAS에 올리기」 removes the older backups this
// device uploaded (its own device id and name), never another device's, only after the new archive and its listing record were read back.
const recordOf = (name: string) => FOLDER + name.replace('.risuchats', '.json')
const listedNames = async (d: any) => (await d.service.chatBackup.list()).map((e: any) => e.name)
const goodNames = async (d: any) => (await d.service.chatBackup.list()).filter((e: any) => !e.damaged).map((e: any) => e.name)
const davReply = (statusCode: number, body = '') => Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers: {} })
const NONE = { removed: [], failed: [], kept: [], unsure: [] }
const os = require('node:os')
/** A listing record as ver7/ver8 wrote it: no device id (`change` edits its device/characters). */
function legacy(dav: any, name: string, change: (meta: any) => void = () => {}) {
    const meta = JSON.parse(dav.files.get(recordOf(name))!.toString('utf8')); delete meta.device.id; change(meta); dav.files.set(recordOf(name), Buffer.from(JSON.stringify(meta)))
}
function gate() { let open!: () => void, hit!: () => void; const opened = new Promise<void>(ok => { open = ok }), reached = new Promise<void>(ok => { hit = ok }); return { open, hit, opened, reached } }

test('ver9: an upload removes only the older backups of this device (its device id and name); other devices stay, also one of the same kind and name, or a copied id on a PC of another name', async t => {
    const dav = fixtureDav()
    const tablet = await device(t, dav, 'tablet9', db([card('A', [chat('c1', '태블릿')])]))
    const pc = await device(t, dav, 'pc9', db([card('P', [chat('p1', 'PC')])]))
    const tablet2 = await device(t, dav, 'tablet9b', db([card('A', [chat('c1', '다른 태블릿')])])) // another tablet: same kind, same host name here, same chaId
    clock += 60_000; const t1 = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    expect(t1.prune).toEqual(NONE)
    expect(t1.device.id).toMatch(/^[0-9a-f-]{36}$/)
    clock += 60_000; const p1 = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    clock += 60_000; const o1 = await tablet2.service.chatBackup.upload({ device: { kind: 'tablet' } })
    expect(o1.device.id).not.toBe(t1.device.id); expect(o1.device.name).toBe(t1.device.name); expect(o1.prune).toEqual(NONE)
    clock += 60_000; const t2 = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } })
    expect(t2.device.id).toBe(t1.device.id)
    expect(t2.prune).toEqual({ ...NONE, removed: [t1.name] })
    expect(await listedNames(pc)).toEqual([t2.name, o1.name, p1.name])
    expect(backupFiles(dav)).not.toContain(FOLDER + t1.name); expect(backupFiles(dav)).not.toContain(recordOf(t1.name))
    clock += 60_000; const p2 = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    expect(p2.prune).toEqual({ ...NONE, removed: [p1.name] })
    expect(await listedNames(tablet)).toEqual([p2.name, t2.name, o1.name]) // one per device
    // The id lives in this device's chat-backup folder (kept across restarts).
    const stored = JSON.parse(await readFile(join(tablet.dataRoot, 'chat-backup', 'device.json'), 'utf8')); expect(stored.id).toBe(t1.device.id)
    clock += 60_000; const t3 = await tablet.make().chatBackup.upload({ device: { kind: 'tablet' } })
    expect(t3.device.id).toBe(t1.device.id); expect(t3.prune).toEqual({ ...NONE, removed: [t2.name] })
    // Codex R1: the kind comes from the screen that pressed the button (a foldable, a tablet browser on the PC server): the same data folder is the same device.
    clock += 60_000; const t4 = await tablet.service.chatBackup.upload({ device: { kind: 'phone' } })
    expect(t4.prune).toEqual({ ...NONE, removed: [t3.name] })
    // Codex R1: the PC data folder copied to another PC (another host name) is not this device.
    const host = vi.spyOn(os, 'hostname').mockReturnValue('ANOTHER-PC')
    let other: any
    try {
        const clone = await device(t, dav, 'pc9c', db([card('P', [chat('p1', '다른 PC')])]))
        await writeFile(join(clone.dataRoot, 'chat-backup', 'device.json'), await readFile(join(pc.dataRoot, 'chat-backup', 'device.json')))
        clock += 60_000; other = await clone.make().chatBackup.upload({ device: { kind: 'pc' } })
        expect(other.device).toMatchObject({ id: p2.device.id, name: 'ANOTHER-PC' }); expect(other.prune).toEqual(NONE)
    } finally { host.mockRestore() }
    expect(await listedNames(tablet)).toEqual([other.name, t4.name, p2.name, o1.name])
})

test('ver9: a ver7/ver8 listing record (no device id) is this device\'s only with the same non-empty name, the same kind and a character of this device; an empty name (Android) is left and reported', async t => {
    const dav = fixtureDav()
    const helpers: any[] = []
    for (const [tag, chaId] of [['same', 'P'], ['name', 'P'], ['kind', 'P'], ['chars', 'Q'], ['newer', 'P'], ['bad', 'P'], ['half', 'P']] as const) {
        const d = await device(t, dav, 'h9' + tag, db([card(chaId, [chat(chaId + '1', tag)])]))
        clock += 60_000; helpers.push({ tag, meta: await d.service.chatBackup.upload({ device: { kind: 'pc' } }) })
    }
    const by = (tag: string) => helpers.find(h => h.tag === tag)!.meta
    legacy(dav, by('same').name)                                                   // same kind, name and character: removed
    legacy(dav, by('name').name, m => { m.device.name = 'OTHER-PC' })               // another host name
    legacy(dav, by('kind').name, m => { m.device.kind = 'tablet' })                 // another kind
    legacy(dav, by('chars').name)                                                   // no character of this device
    // by('newer') keeps its own device id (another device): stays
    dav.files.set(recordOf(by('bad').name), Buffer.from('{not json'))              // unreadable listing record
    dav.files.delete(recordOf(by('half').name))                                     // archive without its listing record
    const pc = await device(t, dav, 'pc9l', db([card('P', [chat('p1', 'PC')])]))
    clock += 60_000; const mine = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    expect(mine.device.name).toBe(by('same').device.name)
    expect(mine.prune).toEqual({ ...NONE, removed: [by('same').name] })
    expect((await listedNames(pc)).sort()).toEqual([mine.name, ...['name', 'kind', 'chars', 'newer', 'bad', 'half'].map(tag => by(tag).name)].sort())
    // Android (the embedded server's host name is empty): a ver7/ver8 record of the same kind with a character here proves nothing (Codex R1:
    // two tablets with full-scope sync share chaIds), so it stays and is reported; one of another kind is another device.
    const host = vi.spyOn(os, 'hostname').mockReturnValue('localhost')
    try {
        const a1 = await device(t, dav, 'h9and1', db([card('T', [chat('t1', '태블릿 예전')])])), a2 = await device(t, dav, 'h9and2', db([card('T', [chat('t1', '폰 예전')])]))
        clock += 60_000; const old1 = await a1.service.chatBackup.upload({ device: { kind: 'tablet' } })
        clock += 60_000; const old2 = await a2.service.chatBackup.upload({ device: { kind: 'phone' } })
        expect(old1.device.name).toBe('')
        legacy(dav, old1.name); legacy(dav, old2.name)
        const tab = await device(t, dav, 'tab9and', db([card('T', [chat('t1', '태블릿')])]))
        clock += 60_000; const first = await tab.service.chatBackup.upload({ device: { kind: 'tablet' } })
        expect(first.prune).toEqual({ ...NONE, unsure: [old1.name] })
        clock += 60_000; const next = await tab.service.chatBackup.upload({ device: { kind: 'tablet' } })
        expect(next.prune).toEqual({ ...NONE, removed: [first.name], unsure: [old1.name] }) // its own ver9 backup (id, empty name) goes
        expect(await listedNames(tab)).toEqual(expect.arrayContaining([next.name, old1.name, old2.name]))
    } finally { host.mockRestore() }
})

test('ver9: a failed upload removes nothing; a new backup that cannot be read back removes nothing; a failed removal is counted and stays removable', async t => {
    const dav = fixtureDav(), pc = await device(t, dav, 'pc9f', db([card('P', [chat('p1', 'PC')])]))
    clock += 60_000; const first = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    // The archive upload fails.
    dav.hooks.push(r => r.method === 'PUT' && /\.risuchats\.part-/.test(decodeURIComponent(r.path)) ? davReply(507) : null)
    clock += 60_000; await expect(pc.service.chatBackup.upload({ device: { kind: 'pc' } })).rejects.toThrow()
    dav.hooks.length = 0
    expect(await listedNames(pc)).toEqual([first.name])
    // The listing record upload fails after the archive was stored.
    dav.hooks.push(r => r.method === 'PUT' && /\.json\.part-/.test(decodeURIComponent(r.path)) ? davReply(507) : null)
    clock += 60_000; await expect(pc.service.chatBackup.upload({ device: { kind: 'pc' } })).rejects.toThrow()
    dav.hooks.length = 0
    expect(await goodNames(pc)).toEqual([first.name])
    // The stored archive reads back different: nothing older is removed.
    dav.hooks.push(r => r.method === 'GET' && /\.risuchats$/.test(decodeURIComponent(r.path)) ? davReply(200, 'changed on the NAS') : null)
    clock += 60_000; const unread = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    dav.hooks.length = 0
    expect(unread.prune).toEqual({ ...NONE, stopped: 'verify' })
    expect(await goodNames(pc)).toEqual([unread.name, first.name])
    // The stored listing record reads back different: nothing older is removed.
    const known = [recordOf(first.name), recordOf(unread.name)]
    dav.hooks.push(r => r.method === 'GET' && /\.json$/.test(decodeURIComponent(r.path)) && !known.includes(decodeURIComponent(r.path)) ? davReply(200, '{}') : null)
    clock += 60_000; const unrecorded = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    dav.hooks.length = 0
    expect(unrecorded.prune).toEqual({ ...NONE, stopped: 'verify' })
    // The NAS list cannot be read after the upload: nothing removed, said so.
    dav.hooks.push(r => r.method === 'PROPFIND' ? davReply(500) : null)
    clock += 60_000; const unlisted = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    dav.hooks.length = 0
    expect(unlisted.prune).toEqual({ ...NONE, stopped: 'list' })
    expect(await goodNames(pc)).toEqual([unlisted.name, unrecorded.name, unread.name, first.name])
    // One removal fails (its listing record): the upload still succeeds, the failure is counted and that backup stays listed.
    dav.hooks.push(r => r.method === 'DELETE' && decodeURIComponent(r.path) === recordOf(first.name) ? davReply(500) : null)
    clock += 60_000; const third = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    dav.hooks.length = 0
    expect(third.prune).toEqual({ ...NONE, removed: [unlisted.name, unrecorded.name, unread.name], failed: [first.name] })
    expect(await goodNames(pc)).toEqual([third.name, first.name])
    // The archive removal fails after its record went: listed as a file without its listing record, which 「NAS에서 지우기」 removes.
    dav.hooks.push(r => r.method === 'DELETE' && decodeURIComponent(r.path) === FOLDER + first.name ? davReply(500) : null)
    clock += 60_000; const fourth = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    dav.hooks.length = 0
    expect(fourth.prune).toEqual({ ...NONE, removed: [third.name], failed: [first.name] })
    expect((await pc.service.chatBackup.list()).find((e: any) => e.name === first.name)).toMatchObject({ damaged: true, incomplete: true })
    await pc.service.chatBackup.remove({ name: first.name, confirmed: true })
    const left = await pc.service.chatBackup.list()
    expect(left.filter((e: any) => !e.damaged).map((e: any) => e.name)).toEqual([fourth.name])
    // The archive of the upload whose listing record failed: no device is known for it, so it stays for 「NAS에서 지우기」.
    expect(left.filter((e: any) => e.damaged).map((e: any) => e.incomplete)).toEqual([true])
})

test('ver9: an older backup of this device that a receive here holds, is downloading or starts to download is not removed; one being removed is not received', async t => {
    const dav = fixtureDav(), pc = await device(t, dav, 'pc9h', db([card('P', [chat('p1', 'PC 처음')])]))
    clock += 60_000; const first = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    const data = pc.db(); data.characters[0].chats[0].message[0].data = 'PC 나중'; pc.save(data)
    const prepared = await pc.service.chatBackup.prepare({ name: first.name })
    expect(prepared.empty).toBeFalsy()
    const reopened = pc.make(); await reopened.chatBackup.hold(prepared.transaction)
    clock += 60_000; const second = await reopened.chatBackup.upload({ device: { kind: 'pc' } })
    expect(second.prune).toEqual({ ...NONE, kept: [first.name] })
    await reopened.chatBackup.abandon({ transaction: prepared.transaction, confirmed: true })
    clock += 60_000; const third = await reopened.chatBackup.upload({ device: { kind: 'pc' } })
    expect([...third.prune.removed].sort()).toEqual([first.name, second.name].sort())
    // A receive of it still downloading here.
    const download = gate()
    dav.hooks.push(async r => { if (r.method === 'GET' && decodeURIComponent(r.path) === FOLDER + third.name) { download.hit(); await download.opened } return null })
    const receiving = reopened.chatBackup.prepare({ name: third.name })
    await download.reached
    clock += 60_000; const fourth = await reopened.chatBackup.upload({ device: { kind: 'pc' } })
    expect(fourth.prune).toEqual({ ...NONE, kept: [third.name] })
    download.open(); dav.hooks.length = 0; await receiving
    clock += 60_000; const fifth = await reopened.chatBackup.upload({ device: { kind: 'pc' } })
    expect([...fifth.prune.removed].sort()).toEqual([third.name, fourth.name].sort())
    expect(await listedNames(pc)).toEqual([fifth.name])
    // Codex R1: while the clean-up removes one backup, a receive of it is refused; a receive of another one that starts after the clean-up
    // decided is still seen (checked right before each removal).
    dav.hooks.push(r => r.method === 'PROPFIND' ? davReply(500) : null)
    clock += 60_000; const sixth = await reopened.chatBackup.upload({ device: { kind: 'pc' } })
    dav.hooks.length = 0
    expect(sixth.prune.stopped).toBe('list')
    const removal = gate(), late = gate()
    dav.hooks.push(async r => {
        const path = decodeURIComponent(r.path)
        if (r.method === 'DELETE' && path === recordOf(sixth.name)) { removal.hit(); await removal.opened }
        if (r.method === 'GET' && path === FOLDER + fifth.name) { late.hit(); await late.opened }
        return null
    })
    clock += 60_000; const seventhRun = reopened.chatBackup.upload({ device: { kind: 'pc' } })
    await removal.reached
    await expect(reopened.chatBackup.prepare({ name: sixth.name })).rejects.toMatchObject({ code: 'CHAT_BACKUP_REMOVING' })
    const lateReceive = reopened.chatBackup.prepare({ name: fifth.name })
    await late.reached
    removal.open()
    const seventh = await seventhRun
    expect(seventh.prune).toEqual({ ...NONE, removed: [sixth.name], kept: [fifth.name] })
    late.open(); dav.hooks.length = 0; await lateReceive
    expect(await listedNames(pc)).toEqual([seventh.name, fifth.name])
})

// 2026-12-16 (1.1.3-ver1): a native 1.1.3 story-tree slot (schema 3: chat shell/messages are store blobs, no chat.bin) on this device.
// Upload/receive carry it in the schema-2 wire shape; the restore point keeps the slot as it is (schema 3) with both kinds of its store
// pages, so a revert loads it again even after the live store collected them; its own upload received again is 「unchanged」.
test('1.1.3 schema-3 slot: uploaded as a loadable schema-2 slot, kept as schema 3 with its chat blobs in the restore point, back after a revert', async t => {
    const { SAVE_FILES, SAVE_MESSAGES, parseSavedChatMessages, saveStoreDirectory } = await import('./risubard-memory-save-store')
    const { slotStorePages } = require('./transfer-sync/slot-compat.cjs')
    const dav = fixtureDav(), tablet = await tabletWithMaterial(t, dav)
    const pc = await device(t, dav, 'pc', db([card('A', [chat('c1', 'PC에서 한 예전 대화'), chat('pcOnly', 'PC만 가진 대화')])]))
    await wiki(pc, 'A', 'c1', '## PC 위키\n\nPC 사건')
    const saved = { id: 'c1', name: 'c1', note: '', localLore: [], scriptstate: { day: 3 }, message: [{ role: 'char', data: 'PC 슬롯 본문' }] }
    await createMemorySaveSlot({ userDataDirectory: pc.dataRoot, characterId: 'A', sourceChatId: 'c1', saveId: 'pcslot3', storageSchema: 3, sourceChatName: '성문 앞', nodeRole: 'checkpoint', memo: '분기', turnCount: 1, chatBytes: encodeMemorySaveChat(saved as any) })
    const pcSlotDir = resolveMemoryWorkspace(pc.dataRoot, 'A', memorySaveWorkspaceId('pcslot3')).directory, store = saveStoreDirectory(pcSlotDir)
    expect(existsSync(join(pcSlotDir, 'chat.bin'))).toBe(false); expect(existsSync(join(pcSlotDir, SAVE_MESSAGES))).toBe(true)
    const pcMemory = await memoryOf(pc, 'A', ['c1']), manifestBefore = await readFile(join(pcSlotDir, 'risubard-save.json'), 'utf8')
    const chatBlobs = parseSavedChatMessages(await readFile(join(pcSlotDir, SAVE_MESSAGES), 'utf8')), blobHashes = [chatBlobs.shell.hash, ...chatBlobs.messages.map((m: any) => m.hash)]

    const meta = await tablet.service.chatBackup.upload({ device: { kind: 'tablet' } }) // the tablet's own c1, before it receives the PC's

    // Upload from the PC: the archive carries the slot as schema 2 (chat.bin + page list); the tablet installs and loads it with the stock reader.
    const own = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    expect(await readFile(join(pcSlotDir, 'risubard-save.json'), 'utf8')).toBe(manifestBefore); expect(existsSync(join(pcSlotDir, 'chat.bin'))).toBe(false) // the source slot is not touched
    const toTablet = await tablet.service.chatBackup.prepare({ name: own.name })
    expect(toTablet.summary).toMatchObject({ replaced: 1, added: 1 })
    expect(await receive(tablet, toTablet)).toMatchObject({ state: 'applied' })
    const tabletSlotDir = resolveMemoryWorkspace(tablet.dataRoot, 'A', memorySaveWorkspaceId('pcslot3')).directory
    expect(JSON.parse(await readFile(join(tabletSlotDir, 'risubard-save.json'), 'utf8'))).toMatchObject({ schemaVersion: 2, saveId: 'pcslot3', nodeRole: 'checkpoint', memo: '분기', sourceChatName: '성문 앞' })
    expect(existsSync(join(tabletSlotDir, 'chat.bin'))).toBe(true); expect(existsSync(join(tabletSlotDir, SAVE_MESSAGES))).toBe(false)
    expect(decodeMemorySaveChat(await readMemorySaveChat({ userDataDirectory: tablet.dataRoot, characterId: 'A', saveId: 'pcslot3' }))).toEqual(saved)
    expect((await pc.service.chatBackup.prepare({ name: own.name })).summary).toMatchObject({ replaced: 0, added: 0, unchanged: 2 }) // its own upload: nothing to do

    // The tablet's backup replaces c1 on the PC: the PC slot goes into the restore point as it is, with its Wiki pages AND chat blobs.
    const prepared = await pc.service.chatBackup.prepare({ name: meta.name })
    expect(prepared.chats.map((r: any) => [r.chat.id, r.action])).toEqual([['c1', 'replace'], ['c2', 'add']])
    expect(await receive(pc, prepared)).toMatchObject({ state: 'applied', chats: 2 })
    expect((await listMemorySaveSlots({ userDataDirectory: pc.dataRoot, characterId: 'A', sourceChatId: 'c1' })).map((s: any) => s.saveId)).toEqual(['tabslot'])
    const points = await pc.service.chatBackup.local(), aside = join(pc.dataRoot, 'chat-backup', 'restore', points[0].id, 'memory', '0'), asideSlot = join(aside, 'slots', Buffer.from('pcslot3').toString('base64url'))
    expect(await readFile(join(asideSlot, 'risubard-save.json'), 'utf8')).toBe(manifestBefore); expect(existsSync(join(asideSlot, 'chat.bin'))).toBe(false)
    const kept = await slotStorePages(asideSlot)
    expect(kept.pages.map((p: any) => p.hash)).toEqual(expect.arrayContaining(blobHashes)); expect(kept.files!.length).toBeGreaterThan(0)
    for (const page of kept.pages) expect(sha(await readFile(join(aside, 'save-store', page.hash.slice(0, 2), page.hash)))).toBe(page.hash)
    // The live store later collects the pages no live slot lists (the stock runtime does this on slot delete/overwrite): stands in for it.
    for (const hash of blobHashes) await rm(join(store, hash.slice(0, 2), hash))

    clock += 1000
    const reverting = await pc.service.chatBackup.revert({ id: points[0].id })
    expect(await receive(pc, reverting)).toMatchObject({ state: 'applied', chats: 1 })
    expect((await listMemorySaveSlots({ userDataDirectory: pc.dataRoot, characterId: 'A', sourceChatId: 'c1' })).map((s: any) => s.saveId)).toEqual(['pcslot3'])
    expect(await readFile(join(pcSlotDir, 'risubard-save.json'), 'utf8')).toBe(manifestBefore) // still schema 3, same bytes
    expect((await readdir(pcSlotDir)).sort()).toEqual([SAVE_FILES, SAVE_MESSAGES, 'risubard-save.json'])
    for (const hash of blobHashes) expect(sha(await readFile(join(store, hash.slice(0, 2), hash)))).toBe(hash) // copied back from the point
    expect(decodeMemorySaveChat(await readMemorySaveChat({ userDataDirectory: pc.dataRoot, characterId: 'A', saveId: 'pcslot3' }))).toEqual(saved)
    expect(await memoryOf(pc, 'A', ['c1'])).toEqual(pcMemory)
})

// 2026-12-16 (1.1.3-ver1): a story tree (schema 3 root + child) received into another card goes through relinkMemory: the installed slots get
// the tree folded back, while the 「unchanged」 check compares the wire shape (strict manifest + SAVE_TREE) on both sides.
test('1.1.3 story tree received into another card: parent link, memo and chat installed; the same backup again is unchanged, no restore point', async t => {
    const dav = fixtureDav()
    const pc = await device(t, dav, 'pc', db([card('S', [chat('x1', 'PC에서 한 대화')], { name: NAME })]))
    const common = { userDataDirectory: pc.dataRoot, characterId: 'S', sourceChatId: 'x1', storageSchema: 3, turnCount: 1 } as const
    const body = (text: string) => ({ id: 'x1', name: 'x1', note: '', localLore: [], scriptstate: { day: 2 }, message: [{ role: 'char', data: text }] })
    await createMemorySaveSlot({ ...common, saveId: 'root', sourceChatName: '뿌리', nodeRole: 'checkpoint', chatBytes: encodeMemorySaveChat(body('뿌리 본문') as any) })
    await createMemorySaveSlot({ ...common, saveId: 'leaf', sourceChatName: '가지', parentSaveId: 'root', memo: '가지 메모', chatBytes: encodeMemorySaveChat(body('가지 본문') as any) })
    const tablet = await device(t, dav, 'tablet', db([card('T', [chat('t1', '태블릿 대화')], { name: NAME })]))
    const meta = await pc.service.chatBackup.upload({ device: { kind: 'pc' } })
    const prepared = await tablet.service.chatBackup.prepare({ name: meta.name, targets: { S: 'T' } })
    const moved = prepared.chats[0].chat.id
    expect(await receive(tablet, prepared)).toMatchObject({ state: 'applied', chats: 1 })
    const slots = await listMemorySaveSlots({ userDataDirectory: tablet.dataRoot, characterId: 'T', sourceChatId: moved })
    expect(slots.map((s: any) => [s.saveId, s.parentSaveId ?? null, s.memo ?? null, s.nodeRole ?? null]).sort()).toEqual([['leaf', 'root', '가지 메모', null], ['root', null, null, 'checkpoint']])
    const leafDir = resolveMemoryWorkspace(tablet.dataRoot, 'T', memorySaveWorkspaceId('leaf')).directory
    expect((await readdir(leafDir)).sort()).toEqual(['chat.bin', 'risubard-save-files.json', 'risubard-save.json']) // installed as schema 2, sidecar folded
    expect(JSON.parse(await readFile(join(leafDir, 'risubard-save.json'), 'utf8'))).toMatchObject({ schemaVersion: 2, saveId: 'leaf', sourceChatId: moved, parentSaveId: 'root', memo: '가지 메모' })
    expect(decodeMemorySaveChat(await readMemorySaveChat({ userDataDirectory: tablet.dataRoot, characterId: 'T', saveId: 'leaf' })).message).toEqual([{ role: 'char', data: '가지 본문' }])
    const points = (await tablet.service.chatBackup.local()).length
    expect(await tablet.service.chatBackup.prepare({ name: meta.name, targets: { S: 'T' } })).toEqual({ empty: true, summary: expect.objectContaining({ unchanged: 1, added: 0, replaced: 0 }) })
    expect((await tablet.service.chatBackup.local()).length).toBe(points)
})
