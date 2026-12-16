import { test, expect, vi } from 'vitest'
import { mkdtemp, mkdir, rm, readFile, readdir, writeFile, stat, rename, cp, copyFile, utimes } from 'node:fs/promises'
import * as memoryFs from 'node:fs/promises'
import fs, { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { threadId as mainThreadId } from 'node:worker_threads'
import { fixtureDav } from './nas-sync-dav-fixture'
import { resolveMemoryWorkspace } from './risubard-memory-workspace'
import { resolveLegacySourceSnapshotWorkspace } from './transfer-sync/legacy-source-workspace'
import { createMemorySaveSlot, memorySaveWorkspaceId, listMemorySaveSlots } from './risubard-memory-save'
import { saveStoreDirectory, SAVE_FILES, SAVE_MESSAGES, parseSavedFiles, parseSavedChatMessages, releaseStorePages, restoreWorkspaceFromStore } from './risubard-memory-save-store'
import { encodeMemorySaveChat, decodeMemorySaveChat } from '../../src/ts/risubard/memorySaveCodec'
const { createNasSyncService } = require('./nas-sync-service.cjs')
const { createUserDataRepository } = require('./user-data-repository.cjs')
const { createRuntimeMemoryService } = require('./risubard-memory-runtime.cjs')
const { createFileKv } = require('./file-kv.cjs')
const { androidProtector } = require('./transfer-secrets.cjs')
const { vaultMasterStore } = require('./nas-sync-vault.cjs')
const { makeRevision } = require('./transfer-sync/nas-sync-core.cjs')

const S = (n: string) => `SENTINEL-${n}-never-leaves-vault`
const settle = async (d: any) => {
    const plan = await d.service.plan(); if (plan.empty) return plan;
    const db = applyPlanToDb(d.db(), plan);
    await d.service.arm(plan.transaction, echoOf(plan, db)); d.save(db);
    await d.service.finish(plan.transaction, true); return plan;
}
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const MASTER = Buffer.from('ab'.repeat(32), 'hex'), OTHER_MASTER = Buffer.from('cd'.repeat(32), 'hex')
let clock = 7_000_000; const now = () => clock

async function walk(dir: string): Promise<string[]> { if (!existsSync(dir)) return []; const out: string[] = []; for (const e of await readdir(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) out.push(...await walk(p)); else out.push(p) } return out }
/** Every file produced by sync on this device (journals, recovery copies, blobs, manifests, sidecars, .bak) must be free of credential sentinels. */
async function assertNoSentinel(dataRoot: string) {
    const files = await walk(join(dataRoot, 'nas-sync'))
    expect(files.length).toBeGreaterThan(5)
    const offenders: string[] = []
    for (const f of files) if ((await readFile(f)).toString('latin1').includes('SENTINEL')) offenders.push(f.slice(dataRoot.length))
    expect(offenders).toEqual([])
}
/** Minimal stand-in for the client's canonical save: mutate the exported DB like nasSync.ts and write it back through the repository. */
function applyPlanToDb(db: any, plan: any) {
    for (const [k, v] of Object.entries(plan.settings)) { if (v === null) delete db[k]; else db[k] = v }
    for (const item of plan.modules) { db.modules ??= []; const i = db.modules.findIndex((m: any) => m.id === item.id); if (i >= 0) db.modules[i] = item; else db.modules.push(item) }
    for (const item of plan.plugins) { db.plugins ??= []; const i = db.plugins.findIndex((p: any) => p.name === item.name); if (i >= 0) db.plugins[i] = item; else db.plugins.push(item) }
    if (plan.pluginEnabled) for (const p of db.plugins ?? []) if (p.name in plan.pluginEnabled) p.enabled = plan.pluginEnabled[p.name]
    for (const added of plan.newCharacters) if (!db.characters.some((c: any) => c.chaId === added.chaId)) { const { chatIds: _i, ...rest } = added; db.characters.push({ ...rest, chats: [], chatPage: 0 }) }
    for (const u of plan.characters) { const t = db.characters.find((c: any) => c.chaId === u.chaId); const keep = { chats: t.chats, chatPage: t.chatPage }; for (const k of Object.keys(t)) if (!(k in u.fields)) delete t[k]; Object.assign(t, u.fields, keep, { chaId: u.chaId }) }
    for (const row of plan.chats) { const t = db.characters.find((c: any) => c.chaId === row.characterId); const i = t.chats.findIndex((ch: any) => ch.id === row.chat.id); if (i >= 0) t.chats[i] = structuredClone(row.chat); else t.chats.push(structuredClone(row.chat)) }
    for (const d of plan.deletions) {
        if (d.kind === 'chat') { const t = db.characters.find((c: any) => c.chaId === d.characterId); t.chats = t.chats.filter((ch: any) => ch.id !== d.id) }
        else if (d.kind === 'character') { db.characters = db.characters.filter((c: any) => c.chaId !== d.id) }
        else { db[d.kind + 's'] = (db[d.kind + 's'] ?? []).filter((i: any) => (d.kind === 'plugin' ? i.name : i.id) !== d.id) }
    }
    return db
}
const echoOf = (plan: any, db: any) => ({ transaction: plan.transaction, chats: plan.chats.map((r: any) => ({ characterId: r.characterId, chat: r.chat })), settings: Object.fromEntries(Object.keys(plan.settings).map(k => [k, db[k] ?? null])),
    characters: [...plan.characters.map((c: any) => ({ chaId: c.chaId, fields: c.fields })), ...plan.newCharacters.map((c: any) => { const { chatIds: _i, chats: _c, chatPage: _p, ...fields } = c; return { chaId: c.chaId, fields: { ...fields, chaId: c.chaId } } })],
    modules: plan.modules, plugins: plan.plugins, pluginEnabled: plan.pluginEnabled })

async function device(t: any, dav: ReturnType<typeof fixtureDav>, name: string, database: any, master = MASTER, extra: any = {}) {
    const base = await mkdtemp(join(tmpdir(), `bard-sync-svc-${name}-`)); t.onTestFinished(() => rm(base, { recursive: true, force: true }))
    // longRoot: a fixture root past the Windows 260-character limit (see the long-path test); the service never sees the option.
    const { longRoot, ...options } = extra; let root = base
    if (longRoot) { while (root.length < 280) root = join(root, 'segment-0123456789abcdef'); await mkdir(root, { recursive: true }) }
    const dataRoot = join(root, 'data'); await mkdir(dataRoot)
    const repository = createUserDataRepository({ dataRoot }); repository.importLegacyDatabase(database, { mode: 'sync' })
    const memory = createRuntimeMemoryService(dataRoot), storage = createFileKv({ dataRoot })
    const protect = androidProtector('11'.repeat(32)); await vaultMasterStore(dataRoot, protect).importMaster(master)
    const inlays = new Map<string, { metadata: any; data: Buffer | string }>()
    const make = (hooks: any = {}, overrides: any = {}) => createNasSyncService({ dataRoot, readDatabase: async () => repository.exportLegacyDatabase(), memory, storage, secrets: dav.secrets, fetch: dav.fetch, protect, now,
        readInlay: async (id: string) => inlays.get(id) ?? null,
        installInlay: async (entry: any, staging: string) => { if (inlays.has(entry.id)) throw Object.assign(new Error('EEXIST inlay'), { code: 'EEXIST' }); inlays.set(entry.id, { metadata: entry.metadata, data: await readFile(join(staging, entry.file)) }); if (entry.ownership) storage.kvSet('inlay_meta/' + entry.id, Buffer.from(JSON.stringify(entry.ownership))) },
        inlayMeta: async (id: string) => { const raw = storage.kvGet('inlay_meta/' + id); return raw ? JSON.parse(Buffer.from(raw).toString('utf8')) : null },
        removeInlay: async (id: string) => { inlays.delete(id); storage.kvDel('inlay_meta/' + id) }, hooks, ...options, ...overrides })
    const service = make()
    const save = (db: any) => repository.importLegacyDatabase(db, { mode: 'sync' })
    return { root, dataRoot, repository, memory, storage, inlays, service, make, save, db: () => repository.exportLegacyDatabase() }
}
/** An older app version's deletion (<= 1.0.2-ver3): one snapshot operation per cohort, including live owned chats. */
const legacyDelete = (d: any, roots: string[], alongside: any[] = []) => {
    const store = d.service.store(), graph = store.graph, lineage = d.service.state().lineage
    const operation = `snapshot-${randomUUID()}`, tombstones = new Map<string, any>()
    const add = (key: string, observed: string) => {
        const rev = graph.get(observed)
        if (tombstones.has(key) || !rev || rev.tombstone) return
        const variant = graph.classify(key).variants.find((v: string[]) => v.includes(observed))
        const [domain, type, root] = key.split('\n')
        tombstones.set(key, makeRevision({ domain, type, root, parents: variant ?? [observed], tombstone: { operation, base: observed } }))
    }
    for (const key of roots) {
        const observed = Object.entries(lineage).find(([k]) => k.startsWith(key + '#'))?.[1] as string | undefined
        if (!observed) throw new Error(`Missing observed head: ${key}`)
        add(key, observed)
        if (key.startsWith('library\ncharacter\n')) for (const chatRoot of graph.get(observed).content.chatIds ?? []) {
            const childKey = `play\nchat\n${chatRoot}`
            const child = Object.entries(lineage).find(([k]) => k.startsWith(childKey + '#'))?.[1] as string | undefined
            if (child && graph.classify(childKey).liveHeads.includes(child)) add(childKey, child)
        }
    }
    const entry = store.commit([...alongside, ...tombstones.values()])
    return { committed: entry ? { sequence: entry.sequence, commitId: entry.commitId, revisions: entry.revisions.length, tombstones: tombstones.size } : null }
}
const baseDb = (extra: any = {}) => ({ language: 'ko', botPresets: [{ id: 'p1', name: '프리셋', openAIKey: S('preset') }], botPresetsId: 0, modules: [{ id: 'mod', name: '모듈', lorebook: [] }], personas: [{ id: 'me', name: '나' }], loreBook: [],
    plugins: [{ name: 'plug', script: '', arguments: {}, realArg: { api_key: S('plugin') }, enabled: true, customLink: [], argMeta: {} }], enabledModules: ['mod'],
    openAIKey: S('openai'), forceReplaceUrl: 'https://proxy.example/v1', proxyKey: S('proxy'), aiModel: 'gpt', textAreaSize: 11, account: { token: S('account'), id: 'me', data: {} },
    characters: [{ chaId: 'card', type: 'character', name: '표본', image: 'assets/icon.png', chatPage: 0, oaiTTSConfig: { apiKey: S('tts'), baseURL: 'https://tts.example' },
        chats: [{ id: 'chat', name: '현재', note: '', localLore: [], scriptstate: { day: 7 }, message: [{ role: 'char', data: '본문 {{inlay::draw1}}', promptInfo: { promptText: 'private request' } }] }] }], ...extra })

const unionCard = (id: string, chatId: string) => ({ chaId: id, type: 'character', name: id, chatPage: 0,
    chats: [{ id: chatId, name: chatId, note: '', localLore: [], message: [{ role: 'char', data: chatId }] }] })
const unionDb = (characters: any[] = [], modules: any[] = []) => ({ language: 'ko', botPresets: [], modules, personas: [], loreBook: [], plugins: [], characters })

test('2026-12-06 PC case: removing a synced card and chat locally rejoins both from the NAS without deleting the tablet copy', async t => {
    const dav = fixtureDav(), pc = await device(t, dav, 'union-pc', unionDb([unionCard('X', 'Y')]))
    pc.service.enable({ workspaceId: 'ws-union-pc' }); await pc.service.snapshot(); await pc.service.publish()
    const tablet = await device(t, dav, 'union-tablet', unionDb()); tablet.service.enable({ workspaceId: 'ws-union-pc' }); await applyAll(tablet)
    expect(tablet.db().characters[0].chats.map((c: any) => c.id)).toEqual(['Y'])
    const before = pc.service.store().state().commits.length
    const db = pc.db(); db.characters = []; pc.save(db)
    // 2026-12-06 user decision: cards and chats are the union of every device.
    expect((await pc.service.snapshot()).committed).toBeNull()
    expect(pc.service.store().state().commits).toHaveLength(before)
    expect(pc.service.store().trash()).toEqual([])
    await pc.service.publish(); await tablet.service.pull()
    const peerPlan = await tablet.service.plan(); expect(peerPlan.empty).toBe(true); expect(peerPlan.deletions ?? []).toEqual([])
    expect(tablet.db().characters.map((c: any) => c.chaId)).toEqual(['X'])
    expect(tablet.db().characters[0].chats.map((c: any) => c.id)).toEqual(['Y'])
    const rejoin = await settle(pc)
    expect(rejoin.newCharacters.map((c: any) => c.chaId)).toEqual(['X'])
    expect(rejoin.chats.map((c: any) => c.chat.id)).toEqual(['Y'])
    expect(pc.db().characters[0].chats.map((c: any) => c.id)).toEqual(['Y'])
    const graph = pc.service.store().graph, lineage = pc.service.state().lineage
    expect(lineage['library\ncharacter\nX#X']).toBe(graph.classify('library\ncharacter\nX').heads[0])
    expect(lineage['play\nchat\nY#Y']).toBe(graph.classify('play\nchat\nY').heads[0])
    expect((await pc.service.snapshot()).committed).toBeNull()
})

test('2026-12-06 chat only: a locally removed chat remains on the tablet and rejoins the PC', async t => {
    const dav = fixtureDav(), pc = await device(t, dav, 'union-chat-pc', unionDb([unionCard('X', 'Y')]))
    pc.service.enable({ workspaceId: 'ws-union-chat' }); await pc.service.snapshot(); await pc.service.publish()
    const tablet = await device(t, dav, 'union-chat-tablet', unionDb()); tablet.service.enable({ workspaceId: 'ws-union-chat' }); await applyAll(tablet)
    const db = pc.db(); db.characters[0].chats = []; pc.save(db)
    expect((await pc.service.snapshot()).committed).toMatchObject({ revisions: 1, tombstones: 0 }); await pc.service.publish()
    // the card's membership revision was committed, and the absent chat keeps its lineage and waits in the rejoin queue
    expect(pc.service.state().lineage['play\nchat\nY#Y']).toBe(pc.service.store().graph.classify('play\nchat\nY').heads[0]); expect(pc.service.state().localApply).toContain('play\nchat\nY')
    await tablet.service.pull(); expect((await tablet.service.plan()).deletions ?? []).toEqual([])
    expect(tablet.db().characters[0].chats.map((c: any) => c.id)).toEqual(['Y'])
    const rejoin = await settle(pc)
    expect(rejoin.newCharacters).toEqual([]); expect(rejoin.chats.map((c: any) => c.chat.id)).toEqual(['Y'])
    expect(pc.db().characters[0].chats.map((c: any) => c.id)).toEqual(['Y'])
})

test('2026-12-06 additions both ways: PC and tablet each receive the other new card and chat', async t => {
    const dav = fixtureDav(), pc = await device(t, dav, 'union-add-pc', unionDb([unionCard('X', 'Y')]))
    pc.service.enable({ workspaceId: 'ws-union-add' }); await pc.service.snapshot(); await pc.service.publish()
    const tablet = await device(t, dav, 'union-add-tablet', unionDb()); tablet.service.enable({ workspaceId: 'ws-union-add' }); await applyAll(tablet)
    const pcDb = pc.db(); pcDb.characters.push(unionCard('P', 'Q')); pc.save(pcDb)
    const tabletDb = tablet.db(); tabletDb.characters.push(unionCard('R', 'S')); tablet.save(tabletDb)
    await pc.service.snapshot(); await tablet.service.snapshot()
    await pc.service.publish(); await tablet.service.publish()
    await applyAll(pc); await applyAll(tablet)
    for (const d of [pc, tablet]) {
        expect(d.db().characters.map((c: any) => c.chaId).sort()).toEqual(['P', 'R', 'X'])
        expect(d.db().characters.flatMap((c: any) => c.chats.map((chat: any) => chat.id)).sort()).toEqual(['Q', 'S', 'Y'])
    }
})

test('2026-12-06 additions to the same card on both devices: each device ends with every chat (the card membership itself may wait as a difference, as before)', async t => {
    const dav = fixtureDav(), pc = await device(t, dav, 'union-same-pc', unionDb([unionCard('X', 'Y')]))
    pc.service.enable({ workspaceId: 'ws-union-same' }); await pc.service.snapshot(); await pc.service.publish()
    const tablet = await device(t, dav, 'union-same-tablet', unionDb()); tablet.service.enable({ workspaceId: 'ws-union-same' }); await applyAll(tablet)
    const chat = (id: string) => ({ id, name: id, note: '', localLore: [], message: [{ role: 'char', data: id }] })
    const pcDb = pc.db(); pcDb.characters[0].chats.push(chat('P1')); pc.save(pcDb)
    const tabletDb = tablet.db(); tabletDb.characters[0].chats.push(chat('T1')); tablet.save(tabletDb)
    await pc.service.snapshot(); await tablet.service.snapshot(); await pc.service.publish(); await tablet.service.publish()
    await applyAll(pc); await applyAll(tablet)
    for (const d of [pc, tablet]) expect(d.db().characters[0].chats.map((c: any) => c.id).sort()).toEqual(['P1', 'T1', 'Y'])
    // Another cycle on both devices changes nothing that was played: no chat is lost and nothing is deleted.
    for (const d of [pc, tablet]) { await d.service.snapshot(); await d.service.publish() }
    for (const d of [pc, tablet]) { const plan = await applyAll(d); expect(plan.deletions ?? []).toEqual([]) }
    for (const d of [pc, tablet]) expect(d.db().characters[0].chats.map((c: any) => c.id).sort()).toEqual(['P1', 'T1', 'Y'])
})

test('2026-12-06 unchanged module rule: removing a module still tombstones it and deletes it on the peer', async t => {
    const dav = fixtureDav(), pc = await device(t, dav, 'union-module-pc', unionDb([unionCard('X', 'Y')], [{ id: 'mod', name: 'Module', lorebook: [] }]))
    pc.service.enable({ workspaceId: 'ws-union-module' }); await pc.service.snapshot(); await pc.service.publish()
    const tablet = await device(t, dav, 'union-module-tablet', unionDb()); tablet.service.enable({ workspaceId: 'ws-union-module' }); await applyAll(tablet)
    const db = pc.db(); db.modules = []; pc.save(db)
    expect((await pc.service.snapshot()).committed).toMatchObject({ tombstones: 1 })
    await pc.service.publish(); await tablet.service.pull()
    const plan = await tablet.service.plan(); expect(plan.deletions).toEqual([{ kind: 'module', id: 'mod' }])
    await settle(tablet); expect(tablet.db().modules).toEqual([])
})

test('2026-12-06 service snapshot skips a nonexistent plugin inlay placeholder but still reports a missing chat inlay', async t => {
    const plugin = { name: 'RisuHelper', script: '{{inlay::<생성됨>}}', arguments: {}, realArg: {}, enabled: true, customLink: [], argMeta: {} }
    const d = await device(t, fixtureDav(), 'plugin-inlay-placeholder', unionDb([], []))
    const db = d.db(); db.plugins = [plugin]; d.save(db)
    d.service.enable({ workspaceId: 'ws-plugin-placeholder' })
    expect((await d.service.snapshot()).committed).toMatchObject({ tombstones: 0 })
    const withMissingChat = d.db(); withMissingChat.characters = [unionCard('X', 'Y')]
    withMissingChat.characters[0].chats[0].message[0].data = '{{inlay::missing-chat-inlay}}'; d.save(withMissingChat)
    await expect(d.service.snapshot()).rejects.toMatchObject({ code: 'SNAPSHOT_MISSING', detail: { missingFiles: 1 } })
})

test('snapshot retries join the running capture across HTTP and direct callers, then allow a fresh capture', async t => {
    let release!: () => void, reads = 0
    const gate = new Promise<void>(resolve => { release = resolve })
    const db = { characters: [], personas: [], modules: [], plugins: [], botPresets: [] }
    const d = await device(t, fixtureDav(), 'snapshot-retry', db, MASTER, { readDatabase: async () => { reads++; await gate; return db } })
    d.service.enable({ workspaceId: 'ws-fixture' })
    const routes = new Map<string, any>()
    const app = { get: (path: string, handler: any) => routes.set(path, handler), post: (path: string, handler: any) => routes.set(path, handler) }
    d.service.registerRoutes(app, { auth: async () => true, activeSession: () => true })
    let httpResult: any
    const first = d.service.snapshot()
    const retry = routes.get('/api/nas-sync/snapshot')({}, { json: (value: any) => { httpResult = value } })
    release()
    const [result] = await Promise.all([first, retry])
    expect(httpResult).toEqual(result)
    expect(reads).toBe(1)
    await d.service.snapshot()
    expect(reads).toBe(2)
})

test('a failed shared snapshot does not poison the retry', async t => {
    let reads = 0
    const db = { characters: [], personas: [], modules: [], plugins: [], botPresets: [] }
    const d = await device(t, fixtureDav(), 'snapshot-failure', db, MASTER, { readDatabase: async () => { if (++reads === 1) throw new Error('capture failed'); return db } })
    d.service.enable({ workspaceId: 'ws-fixture' })
    const attempts = await Promise.allSettled([d.service.snapshot(), d.service.snapshot()])
    expect(attempts.map(result => result.status)).toEqual(['rejected', 'rejected'])
    expect(reads).toBe(1)
    await expect(d.service.snapshot()).resolves.toHaveProperty('committed')
    expect(reads).toBe(2)
})

test('startup waits for the data-root owner and clears abandoned capture work after a process dies', async t => {
    const dav = fixtureDav(), database = { characters: [{ chaId: 'card', type: 'character', name: 'card', image: 'assets/icon.png', chats: [] }] }
    const d = await device(t, dav, 'capture-crash', database, MASTER, { readDatabase: async () => database })
    d.storage.kvSet('assets/icon.png', Buffer.from('fixture object'))
    d.service.enable({ workspaceId: 'ws-fixture' })
    const root = join(d.dataRoot, 'nas-sync'), planCheck = join(root, 'plan-check-Ab12xy'), keep = join(root, 'snapshot-ABCDEF')
    const recent = join(root, 'plan-check-News12')
    await mkdir(recent); await mkdir(planCheck); await writeFile(keep, 'unrelated file')
    const old = new Date(Date.now() - 61 * 60_000)
    await utimes(planCheck, old, old)
    const lock = require('./data-root-lock.cjs').acquireDataRootLock(d.dataRoot)
    t.onTestFinished(() => lock.release())
    const child = spawn(process.execPath, ['-e', `
        const [dir, root, db] = process.argv.slice(1)
        const load = file => require(require('node:path').join(dir, file))
        const service = load('nas-sync-service.cjs').createNasSyncService({
            dataRoot: root, ownsDataRoot: false, readDatabase: async () => JSON.parse(db),
            memory: {}, storage: load('file-kv.cjs').createFileKv({ dataRoot: root }),
            secrets: {}, fetch: () => { throw new Error('unexpected network') },
            protect: load('transfer-secrets.cjs').androidProtector('11'.repeat(32)),
            hooks: { beforeSnapshotCommit: () => { console.log('capture-ready'); return new Promise(() => setInterval(() => {}, 1000)) } },
        })
        service.snapshot().catch(error => { console.error(error); process.exitCode = 1 })
    `, __dirname, d.dataRoot, JSON.stringify(database)], { windowsHide: true })
    const closed = once(child, 'close')
    t.onTestFinished(async () => { child.kill(); await closed })
    await Promise.race([once(child.stdout, 'data').then(([s]) => expect(String(s)).toContain('capture-ready')), closed.then(() => { throw new Error('Child exited before capture') })])
    const staged = (await readdir(root, { withFileTypes: true })).find(x => x.isDirectory() && x.name.startsWith('snapshot-'))!
    expect(staged).toBeDefined()
    const work = join(root, staged.name)
    const owner = JSON.parse(await readFile(join(work, 'owner.json'), 'utf8'))
    expect(owner).toMatchObject({ pid: child.pid, startedAt: expect.any(Number) })
    d.make({}, { ownsDataRoot: true })
    expect(existsSync(work)).toBe(true)
    expect(existsSync(planCheck)).toBe(false)
    expect(existsSync(recent)).toBe(true)
    child.kill(); await closed
    const reopened = d.make({}, { ownsDataRoot: true })
    expect(existsSync(work)).toBe(false)
    expect(existsSync(recent)).toBe(true)
    expect(await readFile(keep, 'utf8')).toBe('unrelated file')
    expect(reopened.store().state().commits).toHaveLength(0)
    expect((await reopened.snapshot()).committed.sequence).toBe(1)
    expect((await reopened.publish()).failed).toEqual([])
})

test('failure to read the list of abandoned captures does not abort service creation', async t => {
    const d = await device(t, fixtureDav(), 'capture-unreadable', { characters: [] })
    const root = join(d.dataRoot, 'nas-sync')
    const read = vi.spyOn(fs, 'readdirSync').mockImplementationOnce(path => {
        expect(path).toBe(root)
        throw Object.assign(new Error('cannot list work'), { code: 'EACCES' })
    })
    try {
        expect(d.make({}, { ownsDataRoot: true }).status().enabled).toBe(false)
        expect(read).toHaveBeenCalled()
    } finally { read.mockRestore() }
})

test.for([false, true])('a verified asset survives moving its original before commit (already stored: %s)', async (stored, t) => {
    const database = { characters: [{ chaId: 'card', type: 'character', name: 'card', image: 'assets/icon.png', chats: [] }] }
    const bytes = Buffer.from('fixture asset owned by the snapshot'), hash = sha(bytes)
    const d = await device(t, fixtureDav(), 'verified-copy', database, MASTER, { readDatabase: async () => database })
    d.storage.kvSet('assets/icon.png', bytes)
    const source = join(d.dataRoot, 'kv', 'objects', hash)
    const service = d.make({ beforeSnapshotCommit: async () => {
        const workRoot = join(d.dataRoot, 'nas-sync')
        const work = (await readdir(workRoot)).find(name => name.startsWith('snapshot-'))!
        const copies = (await readdir(join(workRoot, work))).filter(name => name.startsWith('asset-'))
        expect(copies).toHaveLength(stored ? 0 : 1)
        if (!stored) expect(await readFile(join(workRoot, work, copies[0]))).toEqual(bytes)
        await rename(source, join(d.dataRoot, 'moved-icon'))
    } })
    service.enable({ workspaceId: 'ws-fixture' })
    if (stored) service.store().storeBlobFromFile(hash, source)
    expect((await service.snapshot()).committed.sequence).toBe(1)
    expect(await readFile(service.store().blobFile(hash))).toEqual(bytes)
    expect(existsSync(source)).toBe(false)
})

test('a second service in the same process preserves an active capture and joined retries', async t => {
    const d = await device(t, fixtureDav(), 'capture-active', { characters: [] })
    const lock = require('./data-root-lock.cjs').acquireDataRootLock(d.dataRoot)
    let release!: () => void, started!: () => void
    const gate = new Promise<void>(resolve => { release = resolve }), entered = new Promise<void>(resolve => { started = resolve })
    const service = d.make({ beforeSnapshotCommit: async () => { started(); await gate } }, { ownsDataRoot: true })
    service.enable({ workspaceId: 'ws-fixture' })
    d.save({ characters: [], language: 'ja' })
    const first = service.snapshot(), retry = service.snapshot()
    try {
        await entered
        const root = join(d.dataRoot, 'nas-sync')
        const captures = () => readdir(root).then(files => files.filter(name => name.startsWith('snapshot-')))
        const paths = await captures()
        expect(paths).toHaveLength(1)
        d.make({}, { ownsDataRoot: true })
        expect(await captures()).toEqual(paths)
        release()
        const [a, b] = await Promise.all([first, retry])
        expect(a).toEqual(b)
        expect(await captures()).toEqual([])
    } finally { release(); lock.release() }
})

test('missing media aborts before local or peer changes and clears only the checked diagnostic after recovery', async t => {
    const dav = fixtureDav()
    const local = await device(t, dav, 'missing-local', baseDb({ characters: [] }))
    const peer = await device(t, dav, 'missing-peer', baseDb({ characters: [] }))
    const cycle = async (service: any) => {
        const snapshot = await service.snapshot()
        expect((await service.publish()).failed).toEqual([])
        await service.pull()
        return snapshot
    }
    for (const d of [local, peer]) {
        d.service.enable({ workspaceId: 'ws-fixture' })
        await cycle(d.service)
    }
    const asset = 'assets/' + 'a'.repeat(64) + '.png'
    const second = 'assets/' + 'b'.repeat(64) + '.webp'
    const inlay = '12345678-abcd-4321-8abc-9876543210ab'
    const opaque = S('diagnostic-opaque')
    const url = 'https://fixture:' + opaque + '@example.invalid/v1'
    const bad = 'assets/' + opaque + '.png'
    const names = ['합성 모듈 A', '합성 모듈 B', '합성 캐릭터', '합성 채팅', '합성 페르소나']
    const edited = local.db()
    Object.assign(edited, { openAIKey: opaque, forceReplaceUrl: url,
        modules: [{ id: 'mod', name: names[0], icon: asset }, { id: 'mod2', name: names[1], icon: second }],
        personas: [{ id: 'me', name: names[4], icon: asset }],
        characters: [{ chaId: 'card', type: 'character', name: names[2], image: bad,
            chats: [{ id: 'chat', name: names[3], message: [{ role: 'char', data: '{{inlay::' + inlay + '}}' }] }] }],
    })
    local.save(edited)
    const reportPath = join(local.dataRoot, 'nas-sync', 'missing-media.json')
    const hashes = async (root: string) => Promise.all((await walk(root)).filter(path => path !== reportPath).sort().map(async path => [path, sha(await readFile(path))]))
    const capture = async () => ({
        local: await hashes(local.dataRoot), peer: await hashes(peer.dataRoot),
        dav: [...dav.files].map(([path, bytes]) => [path, sha(bytes)]), dirs: [...dav.dirs],
    })
    const before = await capture(), requests = dav.log.length
    await expect(cycle(local.service)).rejects.toMatchObject({ code: 'SNAPSHOT_MISSING', detail: { missingFiles: 4 } })
    expect(await capture()).toEqual(before)
    expect(dav.log).toHaveLength(requests)
    const reportOnDisk = await readFile(reportPath, 'utf8')
    const reopened = local.make()
    const status = reopened.status()
    expect(JSON.parse(reportOnDisk)).toEqual({ ...status.missingMedia, version: 1 })
    const files = [...status.missingMedia.files].sort((a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path))
    expect({ ...status.missingMedia, files }).toEqual({
        id: expect.any(String), count: 4, files: [asset, second, 'inlay/' + inlay].map(path => ({ path })),
    })
    for (const value of [...names, opaque, url, bad]) {
        expect(reportOnDisk.includes(value) || JSON.stringify(status).includes(value)).toBe(false)
    }
    for (const path of [asset, second, bad]) local.storage.kvSet(path, Buffer.from('original fixture ' + path.length))
    local.inlays.set(inlay, { data: Buffer.from('original inlay fixture'), metadata: {} })
    const snapshot = await cycle(reopened)
    expect(snapshot.committed).toBeTruthy()
    expect(snapshot.missingMediaChecked).toBe(status.missingMedia.id)
    expect(reopened.status().missingMedia).toEqual(status.missingMedia)

    let clear: (request: any, response: any) => Promise<void>
    reopened.registerRoutes({ get() {}, post(path: string, handler: typeof clear) {
        if (path === '/api/nas-sync/missing-media/clear') clear = handler
    } }, { auth: async () => true, activeSession: () => true })
    const clearReport = async (id: string) => {
        const json = vi.fn()
        await clear({ body: { id } }, { json })
        return json.mock.calls[0]?.[0]
    }
    expect(await clearReport(snapshot.missingMediaChecked)).toEqual({ cleared: true })
    expect(reopened.status().missingMedia).toBeNull()
    expect(existsSync(reportPath)).toBe(false)

    local.inlays.delete(inlay)
    await expect(cycle(reopened)).rejects.toMatchObject({ code: 'SNAPSHOT_MISSING', detail: { missingFiles: 1 } })
    const newer = reopened.status().missingMedia
    expect(newer.id).not.toBe(snapshot.missingMediaChecked)
    expect(await clearReport(snapshot.missingMediaChecked)).toEqual({ cleared: false })
    expect(reopened.status().missingMedia).toEqual(newer)
})

const sourcePath = 'assets/' + 'a'.repeat(64) + '.png'
for (const [source, fields, files] of [
    ['module name', { modules: [{ id: 'mod', name: sourcePath }] }, []],
    ['module icon', { modules: [{ id: 'mod', name: 'fixture', icon: sourcePath }] }, [{ path: sourcePath }]],
    ['setting', { aiModel: sourcePath }, []],
] as const) {
    test(`counts missing asset candidates from a ${source} and only reports media paths`, async t => {
        const d = await device(t, fixtureDav(), 'missing-source', baseDb({ characters: [], ...fields }))
        d.service.enable({ workspaceId: 'ws-fixture' })
        await expect(d.service.snapshot()).rejects.toMatchObject({ code: 'SNAPSHOT_MISSING', detail: { missingFiles: 1 } })
        const report = { id: expect.any(String), count: 1, files }
        expect(d.service.status().missingMedia).toEqual(report)
        expect(JSON.parse(await readFile(join(d.dataRoot, 'nas-sync', 'missing-media.json'), 'utf8'))).toEqual({ ...report, version: 1 })
    })
}

test('reopens legacy missing-media reports without unverified paths and preserves their ID and total', async t => {
    const d = await device(t, fixtureDav(), 'legacy-report', baseDb())
    const path = join(d.dataRoot, 'nas-sync', 'missing-media.json')
    const id = randomUUID()
    const valid = 'assets/' + 'f'.repeat(64) + '.PNG'
    const invalid = ['assets/' + 'f'.repeat(63) + '.png', 'assets/' + 'g'.repeat(64) + '.png',
        'assets/' + 'f'.repeat(64) + '.x-y', 'assets/' + 'f'.repeat(64) + '.' + 'x'.repeat(17),
        'inlay/https://synthetic.example.invalid/path', 'inlay/../escape', 'inlay/opaque-setting-value']
    await writeFile(path, JSON.stringify({ id, count: invalid.length + 1, files: [valid, ...invalid].map(path =>
        ({ path, owners: [{ name: '옛 항목 이름 ' + S('legacy') }] })) }))
    const report = { id, count: invalid.length + 1, files: [] }
    expect(d.make().status().missingMedia).toEqual(report)
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ ...report, version: 1 })
})

test('uploads weekly local edits from the recorded lineage with the six divergent roots present', async t => {
    const dav = fixtureDav()
    const makeDb = (value: string) => ({
        characters: [{ chaId: 'card', type: 'character', name: 'card-' + value, image: 'assets/' + value + '.png',
            chats: [] as { id: string; name: string; message: { role: string; data: string }[] }[] }],
        loreBook: [{ name: 'lore-' + value, key: 'fixture', content: value }],
        personas: [{ id: 'persona', name: value }], botPresets: [{ id: 'preset', name: value }], botPresetsId: 0,
        risuBardWikiWritingLanguage: value, statics: { fixture: value },
    })
    const aDb = makeDb('local'), bDb = makeDb('peer')
    const a = await device(t, dav, 'six-local', aDb, MASTER, { readDatabase: async () => aDb })
    const b = await device(t, dav, 'six-peer', bDb, MASTER, { readDatabase: async () => bDb })
    for (const [d, db] of [[a, aDb], [b, bDb]] as const) {
        d.storage.kvSet(db.characters[0].image, Buffer.from(db.characters[0].name))
        d.service.enable({ workspaceId: 'ws-fixture' })
        await d.service.snapshot()
        expect((await d.service.publish()).failed).toEqual([])
    }
    await a.service.pull()
    const graph = a.service.store().graph
    const roots = ['library\ncharacter\ncard', ...['lorebook', 'personas', 'prompt-presets', 'risubard-wiki', 'statics'].map(name => 'settings\ngroup\n' + name)]
    expect(graph.rootKeys().filter((root: string) => graph.classify(root).state === 'diverged').sort()).toEqual([...roots].sort())
    const known = a.service.state().lineage
    const lineageKey = (root: string) => root + '#' + root.split('\n').at(-1)
    expect(roots.every(root => !!graph.get(known[lineageKey(root)]))).toBe(true)
    aDb.characters[0].image = 'assets/maid-edit.png'
    a.storage.kvSet(aDb.characters[0].image, Buffer.from('edited by synthetic asset maid'))
    aDb.characters[0].chats.push({ id: 'chat', name: 'chat', message: [{ role: 'user', data: 'new conversation' }] })
    aDb.loreBook[0].content = 'updated lore'
    const result = await a.service.snapshot()
    expect(result.committed.sequence).toBe(2)
    expect(await a.service.publish()).toMatchObject({ failed: [], stored: [expect.objectContaining({ sequence: 2, commitId: result.committed.commitId })] })
    await b.service.pull()
    expect(b.service.store().graph.classify(roots[0]).state).toBe('diverged')
    expect(b.service.store().graph.get(a.service.state().lineage[lineageKey(roots[0])]).parents).toContain(known[lineageKey(roots[0])])
})

async function seedTablet(t: any, dav: ReturnType<typeof fixtureDav>) {
    const tablet = await device(t, dav, 'tablet', baseDb())
    tablet.storage.kvSet('assets/icon.png', Buffer.from('icon-bytes'))
    tablet.inlays.set('draw1', { metadata: { type: 'image', ext: 'png', name: '그림' }, data: Buffer.from('inlay-draw1-bytes') })
    tablet.storage.kvSet('inlay_meta/draw1', Buffer.from(JSON.stringify({ createdAt: 100, updatedAt: 200, charId: 'card', chatId: 'chat' })))
    await tablet.memory.saveMarkdownWikiTurn({ characterId: 'card', chatId: 'chat', sourceMessageIds: ['m1'], markdown: '## 사건\n\n슬롯 밖 위키' })
    const slotChat = { id: 'chat', name: '슬롯', note: '', localLore: [], scriptstate: { day: 3 }, message: [{ role: 'char', data: '슬롯 전용 {{inlay::slot-only}}' }] }
    tablet.inlays.set('slot-only', { metadata: { type: 'image', ext: 'png' }, data: Buffer.from('slot-only-bytes') })
    await createMemorySaveSlot({ userDataDirectory: tablet.dataRoot, characterId: 'card', sourceChatId: 'chat', saveId: 'slot', sourceChatName: '슬롯', turnCount: 1, chatBytes: encodeMemorySaveChat(slotChat as any) })
    tablet.service.enable({ workspaceId: 'ws-fixture' })
    const snap = await tablet.service.snapshot(); expect(snap.committed).toMatchObject({ sequence: 1 })
    const pub = await tablet.service.publish(); expect(pub.failed).toEqual([])
    return tablet
}

test('overview lists local and remote-only materials with NAS dates, and keeps older NAS dates when local edits are unpublished', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const own = await tablet.service.overview()
    expect(own.items.find((i: any) => i.type === 'chat')).toMatchObject({ title: '표본 · 현재', nasTimeKind: 'uploaded', nasAt: clock })
    const phone = await device(t, dav, 'date-phone', { characters: [], personas: [], modules: [], plugins: [], botPresets: [] })
    phone.service.enable({ workspaceId: 'ws-fixture' }); await phone.service.pull()
    const before = await phone.service.overview()
    expect(before.chats).toEqual([])
    expect(before.items.find((i: any) => i.type === 'chat')).toMatchObject({ title: '표본 · 현재', nasAt: null })
    expect(before.items.some((i: any) => i.type === 'module' && i.title === '모듈')).toBe(true)
    expect(before.items.some((i: any) => i.id === 'personas')).toBe(true)
    const at = Date.parse('2026-10-22T16:05:00Z')
    for (const path of dav.files.keys()) if (path.includes('/commits/')) dav.modifiedAt.set(path, at)
    await phone.service.pull()
    expect((await phone.service.overview()).items.find((i: any) => i.type === 'chat').nasAt).toBe(at)
    const db = tablet.db(); db.characters[0].chats[0].message.push({ role: 'char', data: '아직 보내지 않은 변경' }); tablet.save(db); await tablet.service.snapshot()
    expect((await tablet.service.overview()).items.find((i: any) => i.type === 'chat').nasAt).toBe(clock)
    expect(phone.db().characters).toEqual([]) // a list refresh never applies data
})

test('archived chat sync survives service restart, transfers Wiki, and does not rewrite the source', async t => {
    const dav = fixtureDav()
    const full = { message: [{ role: 'char', data: 'archived message', chatId: 'm1' }], scriptstate: { day: 7 }, localLore: [] }
    const database = { personas: [], characters: [{ chaId: 'card', type: 'character', name: 'card', chats: [{ id: 'chat', name: 'chat', lastDate: 123,
        message: [{ role: 'char', data: '\uEF01COLDSTORAGE\uEF01key' }] }] }] }
    const source = await device(t, dav, 'cold-source', database, MASTER, { readColdChat: async (key: string) => key === 'key' ? full : null })
    await source.memory.saveMarkdownWikiTurn({ characterId: 'card', chatId: 'chat', sourceMessageIds: ['m1'], markdown: '## 기억\n\n보관 채팅의 기억' })
    source.service.enable({ workspaceId: 'ws-fixture' })
    const before = source.db()
    await source.service.snapshot(); await source.service.publish()
    expect(source.db()).toEqual(before)
    const restarted = source.make()
    expect((await restarted.snapshot()).committed).toBeNull()
    const target = await device(t, dav, 'cold-target', { characters: [], personas: [] })
    target.service.enable({ workspaceId: 'ws-fixture' }); await target.service.pull()
    const plan = await settle(target)
    expect(plan.pending).toEqual([])
    expect(target.db().characters[0].chats[0]).toMatchObject({ id: 'chat', lastDate: 123, ...full })
    const wiki = await walk(join(resolveMemoryWorkspace(target.dataRoot, 'card', 'chat').directory, 'wiki'))
    expect((await Promise.all(wiki.filter(f => f.endsWith('.md')).map(f => readFile(f, 'utf8')))).join('\n')).toContain('보관 채팅의 기억')
    expect((await target.service.snapshot()).committed).toBeNull()
    expect(source.db()).toEqual(before)
    const edited = target.db(); edited.characters[0].chats[0].message.push({ role: 'user', data: 'return update' }); target.save(edited)
    await target.service.snapshot(); await target.service.publish(); await restarted.pull()
    const received = await settle({ ...source, service: restarted })
    expect(received.pending).toEqual([])
    expect(source.db().characters[0].chats[0].message.at(-1).data).toBe('return update')
})

test('unresolved stored stub never commits a partial snapshot or deletion', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const db = tablet.db(); db.characters[0].chats[0] = { id: 'chat', name: '현재', _stub: true }
    tablet.save(db)
    const before = tablet.db()
    await expect(tablet.service.snapshot()).rejects.toMatchObject({ code: 'CHAT_NOT_HYDRATED', characterId: 'card', chatId: 'chat' })
    expect(tablet.db()).toEqual(before)
    // A restarted reader must report the same problem rather than publishing an empty replacement.
    await expect(tablet.make().snapshot()).rejects.toMatchObject({ code: 'CHAT_NOT_HYDRATED' })
})

test('a plan finishing after status was read defers a queued snapshot without dropping the plan or touching user data', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await device(t, dav, 'snapshot-race', { characters: [], personas: [], modules: [], plugins: [], botPresets: [] })
    phone.service.enable({ workspaceId: 'ws-fixture' }); await phone.service.pull()
    const before = JSON.stringify(phone.db()), preparing = phone.service.plan()
    expect(phone.service.status().plan).toBeNull() // /status is not queued behind /plan
    const snapshot = phone.service.snapshot()
    const rejected = expect(snapshot).rejects.toMatchObject({ code: 'NAS_SYNC_PLAN_PENDING' })
    const plan = await preparing; await rejected
    expect(phone.service.status().plan).toMatchObject({ transaction: plan.transaction, phase: 'prepared' })
    await phone.service.arm(plan.transaction, echoOf(plan, applyPlanToDb(structuredClone(phone.db()), plan)))
    await expect(phone.service.snapshot()).rejects.toMatchObject({ code: 'NAS_SYNC_PLAN_PENDING' })
    expect(phone.service.status().plan.phase).toBe('saving'); expect(JSON.stringify(phone.db())).toBe(before)
    expect((await phone.service.finish(plan.transaction, false)).state).toBe('rolled-back')
    await expect(phone.service.snapshot()).resolves.toHaveProperty('committed')
})

test('real snapshot → publish → pull → plan → canonical save → arm → finish: data lands on disk, journals/recovery hold no plaintext secrets, ACK and no echo', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    await assertNoSentinel(tablet.dataRoot)
    expect(dav.paths().join('\n')).not.toContain('SENTINEL')
    for (const [, bytes] of dav.files) expect(bytes.toString('latin1')).not.toContain('SENTINEL')
    const phone = await device(t, dav, 'phone', { language: 'ko', botPresets: [], modules: [], personas: [], loreBook: [], plugins: [], characters: [], openAIKey: 'phone-local-key', textAreaSize: 33, account: { token: 'phone-account', id: 'p', data: {} } })
    phone.service.enable({ workspaceId: 'ws-fixture' })
    const pulled = await phone.service.pull(); expect(pulled.admitted).toHaveLength(1)
    const plan = await phone.service.plan()
    expect(plan.empty).toBeUndefined(); expect(plan.pending).toEqual([])
    expect(plan.settings.openAIKey).toBe(S('openai')); expect(plan.settings.proxyKey).toBe(S('proxy')); expect(plan.settings).not.toHaveProperty('textAreaSize'); expect(plan.settings).not.toHaveProperty('account')
    expect(plan.newCharacters[0].oaiTTSConfig.apiKey).toBe(S('tts')); expect(plan.plugins[0].realArg.api_key).toBe(S('plugin')); expect(plan.plugins[0].enabled).toBe(true); expect(plan.pluginEnabled).toEqual({ plug: true }) // the record carries the flag its activation leaves
    expect(plan.chats[0].chat.message[0].data).toBe('본문 {{inlay::draw1}}'); expect(plan.chats[0].chat.message[0].promptInfo?.promptText).toBeUndefined()
    await assertNoSentinel(phone.dataRoot) // plan journal + recovery copy + blobs: sealed
    const journal = JSON.parse(await readFile(join(phone.dataRoot, 'nas-sync', 'apply', `${plan.transaction}.json`), 'utf8'))
    expect(journal.settings.openAIKey).toBe(''); expect(journal.secretRefs.map((r: any) => r.slot)).toEqual(expect.arrayContaining(['/openAIKey', '/proxyKey', '/characters/card/oaiTTSConfig/apiKey', '/plugins/plug/realArg/api_key', '/botPresets/p1/openAIKey']))
    expect(phone.inlays.get('draw1')!.data).toEqual(Buffer.from('inlay-draw1-bytes')); expect(phone.inlays.get('slot-only')!.data).toEqual(Buffer.from('slot-only-bytes')) // media staged before the client saves
    expect(JSON.parse(Buffer.from(phone.storage.kvGet('inlay_meta/draw1')).toString())).toEqual({ createdAt: 100, updatedAt: 200, charId: 'card', chatId: 'chat' }) // ownership KV travels with the image
    expect(phone.storage.kvGet('assets/icon.png')).toEqual(Buffer.from('icon-bytes'))
    // Client: arm first (write gate moves), then save canonically, then finish.
    const db = phone.db()
    await phone.service.arm(plan.transaction, echoOf(plan, applyPlanToDb(structuredClone(db), plan)))
    expect(() => phone.service.assertWrite({ path: '/api/db/flush', headers: {} })).toThrow(expect.objectContaining({ code: 'NAS_SYNC_BUSY', transaction: plan.transaction })) // armed: carries the transaction
    for (const kind of ['nas', 'github']) for (const op of ['config', 'list', 'upload', 'download']) {
        expect(() => phone.service.assertWrite({ path: `/api/play-transfer/remote/${kind}/${op}`, headers: {} })).not.toThrow()
    }
    for (const path of ['/api/play-transfer/export', '/api/play-transfer/incoming/prepare', '/api/play-transfer/incoming/arm', '/api/play-transfer/incoming/finish', '/api/play-transfer/remote/github/legacy-upload', '/api/play-transfer/remote/nas/configure']) {
        expect(() => phone.service.assertWrite({ path, headers: {} })).toThrow(expect.objectContaining({ code: 'NAS_SYNC_BUSY' }))
    }
    expect(() => phone.service.assertWrite({ path: '/api/db/flush', headers: { 'x-nas-sync-id': plan.transaction } })).not.toThrow()
    phone.save(applyPlanToDb(db, plan))
    const finished = await phone.service.finish(plan.transaction, true)
    expect(finished).toMatchObject({ state: 'applied', commits: 1, chats: 1 })
    // Actual saved data on the phone.
    const after = phone.db()
    expect(after.openAIKey).toBe(S('openai')); expect(after.textAreaSize).toBe(33); expect(after.account.token).toBe('phone-account')
    expect(after.characters[0].chats[0].message[0].data).toBe('본문 {{inlay::draw1}}'); expect(after.characters[0].chats[0].scriptstate).toEqual({ day: 7 }); expect(after.characters[0].oaiTTSConfig.apiKey).toBe(S('tts'))
    expect(after.plugins[0].enabled).toBe(true); expect(after.plugins[0].realArg.api_key).toBe(S('plugin')); expect(after.botPresets[0].openAIKey).toBe(S('preset'))
    const wiki = await walk(join(resolveMemoryWorkspace(phone.dataRoot, 'card', 'chat').directory, 'wiki'))
    expect(wiki.length).toBeGreaterThan(0); expect((await Promise.all(wiki.filter(f => f.endsWith('.md')).map(f => readFile(f, 'utf8')))).join('\n')).toContain('슬롯 밖 위키')
    const slotDir = resolveMemoryWorkspace(phone.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory
    expect(decodeMemorySaveChat(await readFile(join(slotDir, 'chat.bin'))).name).toBe('슬롯'); expect(JSON.parse(await readFile(join(slotDir, 'risubard-save.json'), 'utf8')).sourceChatId).toBe('chat')
    expect(phone.service.store().pendingApply()).toEqual([]); expect(await phone.service.recovery()).toEqual([])
    expect(await phone.service.plan()).toEqual({ empty: true, pending: [] })
    await assertNoSentinel(phone.dataRoot)
    // No echo: the phone's own snapshot of the applied state produces nothing new; the tablet sees nothing to apply.
    expect((await phone.service.snapshot()).committed).toBeNull()
    expect((await phone.service.publish()).stored).toEqual([])
    await tablet.service.pull(); expect(await tablet.service.plan()).toEqual({ empty: true, pending: [] })
    // Phone edits the chat; the tablet receives a linear update of the same chat (no sibling, no newChat defaults).
    const edited = phone.db(); edited.characters[0].chats[0].message.push({ role: 'user', data: '폰에서 추가' }); phone.save(edited)
    expect((await phone.service.snapshot()).committed).toMatchObject({ sequence: 1 }); await phone.service.publish()
    await tablet.service.pull(); const tp = await tablet.service.plan()
    expect(tp.chats).toEqual([expect.objectContaining({ characterId: 'card', update: true })]); expect(tp.chats[0].chat.id).toBe('chat'); expect(tp.chats[0].chat.message).toHaveLength(2)
    const tdb = tablet.db(); await tablet.service.arm(tp.transaction, echoOf(tp, applyPlanToDb(structuredClone(tdb), tp))); tablet.save(applyPlanToDb(tdb, tp))
    expect((await tablet.service.finish(tp.transaction, true)).state).toBe('applied')
    expect(tablet.db().characters[0].chats).toHaveLength(1); expect(tablet.db().characters[0].chats[0].message[1].data).toBe('폰에서 추가')
    await assertNoSentinel(tablet.dataRoot)
})

/** pull → plan → arm → canonical save → finish, the way the client does it. */
async function applyAll(dev: any) {
    await dev.service.pull(); const plan = await dev.service.plan(); if (plan.empty) return plan
    const db = dev.db(); await dev.service.arm(plan.transaction, echoOf(plan, applyPlanToDb(structuredClone(db), plan))); dev.save(applyPlanToDb(db, plan))
    const result = await dev.service.finish(plan.transaction, true); expect(result.state).toBe('applied'); return plan
}
const EMPTY_DB = () => ({ language: 'ko', botPresets: [], modules: [], personas: [], loreBook: [], plugins: [], characters: [], openAIKey: 'phone-key' })

test('finish is resumable after a crash in the committed phase; the device\'s own unsnapshotted workspace is moved aside, never deleted; ACK is idempotent', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await device(t, dav, 'phone', EMPTY_DB()); phone.service.enable({ workspaceId: 'ws-fixture' })
    await applyAll(phone) // round 1: the chat and its Wiki arrive and are acknowledged
    const edited = tablet.db(); edited.characters[0].chats[0].message.push({ role: 'user', data: '태블릿에서 추가' }); tablet.save(edited)
    expect((await tablet.service.snapshot()).committed).toMatchObject({ sequence: 2 }); await tablet.service.publish()
    await phone.service.pull(); const plan = await phone.service.plan()
    expect(plan.chats).toEqual([expect.objectContaining({ update: true })]); expect(plan.chats[0].chat.id).toBe('chat')
    // A Wiki turn written after the plan was prepared (inside the apply window, past the local-edit guard) is moved aside by finish, never deleted.
    await phone.memory.saveMarkdownWikiTurn({ characterId: 'card', chatId: 'chat', sourceMessageIds: ['x'], markdown: '## 폰 고유\n\n덮어쓰기 전 원본' })
    const db = phone.db(); await phone.service.arm(plan.transaction, echoOf(plan, applyPlanToDb(structuredClone(db), plan))); phone.save(applyPlanToDb(db, plan))
    // Crash right after the plan reached 'committed' and before any workspace landed.
    let crashes = 1
    const crashing = phone.make({ afterStep: async (current: any) => { if (current.phase === 'committed' && crashes-- > 0) throw new Error('power loss') } })
    await expect(crashing.finish(plan.transaction, true)).rejects.toThrow(/power loss/)
    expect(crashing.state().plan).toMatchObject({ transaction: plan.transaction }) // pointer may lag the journal; both phases block ordinary writes
    expect(() => crashing.assertWrite({ path: '/api/db/flush', headers: {} })).toThrow(expect.objectContaining({ code: 'NAS_SYNC_BUSY' }))
    // Restart: the committed plan resumes without re-verifying and completes every step exactly once.
    const reopened = phone.make()
    expect(reopened.state().plan.phase).toBe('committed')
    expect((await reopened.finish(plan.transaction)).state).toBe('applied')
    expect(reopened.store().pendingApply()).toEqual([]); expect(reopened.state().plan).toBeNull()
    const recoveryBard = await walk(join(phone.dataRoot, 'nas-sync', 'recovery', plan.transaction, 'bard'))
    expect((await Promise.all(recoveryBard.filter(f => f.endsWith('.md')).map(f => readFile(f, 'utf8')))).join()).toContain('덮어쓰기 전 원본') // moved aside, not deleted
    expect((await Promise.all((await walk(join(resolveMemoryWorkspace(phone.dataRoot, 'card', 'chat').directory, 'wiki'))).filter(f => f.endsWith('.md')).map(f => readFile(f, 'utf8')))).join()).toContain('슬롯 밖 위키')
    expect(phone.db().characters[0].chats[0].message[1].data).toBe('태블릿에서 추가')
    expect((await reopened.finish(plan.transaction)).state).toBe('applied') // repeat answers from the durable completion record (Codex 20)
    await assertNoSentinel(phone.dataRoot)
})

test('a failed slot backup keeps the original slot bytes and the plan; rollback happens only when every planned entity is provably untouched', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await device(t, dav, 'phone', EMPTY_DB()); phone.service.enable({ workspaceId: 'ws-fixture' })
    await applyAll(phone)
    const slotDir = resolveMemoryWorkspace(phone.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory
    const phoneSlot = { id: 'chat', name: '폰 슬롯', note: '', localLore: [], scriptstate: {}, message: [{ role: 'char', data: '폰에서 바꾼 슬롯' }] }
    const edited = tablet.db(); edited.characters[0].chats[0].message.push({ role: 'user', data: '둘째' }); tablet.save(edited)
    await tablet.service.snapshot(); await tablet.service.publish()
    await phone.service.pull(); const plan = await phone.service.plan(); const db = phone.db()
    expect(plan.chats).toEqual([expect.objectContaining({ update: true })])
    // The phone's own slot bytes change after prepare (inside the apply window): finish must back them up, never drop them.
    await writeFile(join(slotDir, 'chat.bin'), encodeMemorySaveChat(phoneSlot as any)); const originalBytes = await readFile(join(slotDir, 'chat.bin'))
    // Partial save: the client saved only the settings, not the updated chat → never rolled back, media kept, gate kept.
    await phone.service.arm(plan.transaction, echoOf(plan, applyPlanToDb(structuredClone(db), plan)))
    const partial = applyPlanToDb(structuredClone(db), plan); partial.characters[0].chats[0].message.push({ role: 'user', data: 'deviates from the planned record' }); phone.save(partial) // a planned entity changed, but not to the expected state
    await expect(phone.service.finish(plan.transaction)).rejects.toThrow(expect.objectContaining({ code: 'NAS_SYNC_PARTIAL' }))
    expect(phone.service.state().plan.phase).toBe('saving')
    // Complete the save, then make the slot backup fail: the original slot stays, the plan stays committed and resumes later.
    const journalBeforeFinish = JSON.parse(await readFile(join(phone.dataRoot, 'nas-sync', 'apply', `${plan.transaction}.json`), 'utf8'))
    expect(Object.keys(journalBeforeFinish.workspaces[0].slots)).toEqual(['slot'])
    phone.save(applyPlanToDb(phone.db(), plan))
    const failing = phone.make({ beforeMoveAside: async (source: string) => { if (source.includes(Buffer.from('save-slot:slot').toString('base64url'))) throw new Error('EACCES backup') } })
    await expect(failing.finish(plan.transaction, true)).rejects.toThrow(/EACCES backup/)
    expect(await readFile(join(slotDir, 'chat.bin'))).toEqual(originalBytes); expect(decodeMemorySaveChat(await readFile(join(slotDir, 'chat.bin'))).name).toBe('폰 슬롯')
    expect(failing.state().plan.phase).toBe('committed')
    expect((await phone.make().finish(plan.transaction)).state).toBe('applied')
    expect(decodeMemorySaveChat(await readFile(join(slotDir, 'chat.bin'))).name).toBe('슬롯')
    expect(decodeMemorySaveChat(await readFile(join(phone.dataRoot, 'nas-sync', 'recovery', plan.transaction, Buffer.from('card').toString('base64url'), 'slot', Buffer.from('slot').toString('base64url'), 'chat.bin'))).name).toBe('폰 슬롯')
    await assertNoSentinel(phone.dataRoot)
})

test('pre-save failure rolls back only this plan\'s media and keeps commits pending; a wrong vault key leaves the provider group pending while chats apply', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await device(t, dav, 'phone', { language: 'ko', botPresets: [], modules: [], personas: [], loreBook: [], plugins: [], characters: [], openAIKey: 'phone-working-key', forceReplaceUrl: 'https://phone.example' }, OTHER_MASTER)
    phone.service.enable({ workspaceId: 'ws-fixture' }); await phone.service.pull()
    const plan = await phone.service.plan()
    expect(plan.pending.map((p: any) => [p.root.split('\n')[2], p.reason])).toEqual(expect.arrayContaining([['provider-main', 'vault'], ['prompt-presets', 'vault'], ['card', 'vault'], ['plug', 'vault'], ['chat', 'owner unknown']]))
    expect(plan.settings).not.toHaveProperty('openAIKey'); expect(plan.chats).toHaveLength(0); expect(plan.commits).toEqual([]) // the commit mixes pending roots: not acknowledged
    expect(plan.modules).toHaveLength(1) // credential-free library items still apply
    // The activation group names the sealed plugin: it waits for the plugin's record (its enabled flag cannot be applied to an absent plugin).
    expect(plan.pending).toContainEqual({ root: 'settings\ngroup\nactivation', reason: 'plugin-pending', pending: ['plug'] }); expect(plan.settings).not.toHaveProperty('enabledModules'); expect(plan.pluginEnabled).toBeNull()
    expect(phone.inlays.has('draw1')).toBe(false) // media of a pending chat is not staged
    // Client fails before saving: unconfirmed finish rolls back staged media, pointer cleared, commit still pending.
    await phone.service.arm(plan.transaction, echoOf(plan, applyPlanToDb(structuredClone(phone.db()), plan)))
    expect((await phone.service.finish(plan.transaction)).state).toBe('rolled-back')
    expect(phone.service.state().plan).toBeNull(); expect(phone.service.store().pendingApply()).toHaveLength(1)
    expect(phone.db().openAIKey).toBe('phone-working-key')
    // Key arrives through the trusted channel: replan applies everything and acknowledges.
    await vaultMasterStore(phone.dataRoot, androidProtector('11'.repeat(32))).importMaster(MASTER, { replace: true })
    const keyed = phone.make(); const full = await keyed.plan()
    expect(full.pending).toEqual([]); expect(full.settings.openAIKey).toBe(S('openai')); expect(full.commits).toHaveLength(1); expect(full.chats).toHaveLength(1); expect(phone.inlays.has('draw1')).toBe(true)
    const db = phone.db(); await keyed.arm(full.transaction, echoOf(full, applyPlanToDb(structuredClone(db), full))); phone.save(applyPlanToDb(db, full))
    expect((await keyed.finish(full.transaction, true)).state).toBe('applied'); expect(keyed.store().pendingApply()).toEqual([])
    expect(phone.db().openAIKey).toBe(S('openai')); expect(phone.db().forceReplaceUrl).toBe('https://proxy.example/v1')
    await assertNoSentinel(phone.dataRoot)
})

test('journal phase is authoritative over the pointer on open; finished journals are never re-adopted; manifest write failure reloads', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await device(t, dav, 'phone', baseDb({ openAIKey: 'phone-key' }))
    phone.service.enable({ workspaceId: 'ws-fixture' }); await phone.service.pull()
    const plan = await phone.service.plan()
    // Simulate a crash between the journal write (saving) and the pointer write (prepared).
    const journalPath = join(phone.dataRoot, 'nas-sync', 'apply', `${plan.transaction}.json`)
    const journal = JSON.parse(await readFile(journalPath, 'utf8')); journal.phase = 'saving'; journal.expected = { chats: [], settings: {}, characters: [], modules: [], plugins: [], pluginEnabled: null, deletions: [], keptDeletions: [] }
    require('./file-store.cjs').atomicWriteJson(join(phone.dataRoot, 'nas-sync'), `apply/${plan.transaction}.json`, journal)
    expect(phone.service.state().plan.phase).toBe('prepared')
    const reopened = phone.make()
    expect(reopened.state().plan.phase).toBe('saving')
    expect(() => reopened.assertWrite({ path: '/api/db/flush', headers: {} })).toThrow(expect.objectContaining({ code: 'NAS_SYNC_BUSY' }))
    // Hold the plan (user decision) → pointer cleared, journal retained for inspection; reopening never re-adopts it as active work.
    expect(await reopened.hold(plan.transaction)).toMatchObject({ state: 'recovery-held' })
    const again = phone.make(); expect(again.state().plan).toBeNull(); expect(again.state().retained).toHaveLength(1)
    expect(existsSync(journalPath)).toBe(true); expect(existsSync(join(phone.dataRoot, 'nas-sync', 'recovery', plan.transaction, 'before.json'))).toBe(true) // held artifacts are kept, not adopted, not deleted
    expect(() => again.assertWrite({ path: '/api/db/flush', headers: {} })).not.toThrow()
    // Orphan adoption only for genuinely active journals: a journal whose transaction already finished is cleaned up instead.
    const active = await again.plan(); expect(active.transaction).not.toBe(plan.transaction)
    const db = phone.db(); await again.arm(active.transaction, echoOf(active, applyPlanToDb(structuredClone(db), active))); phone.save(applyPlanToDb(db, active))
    expect((await again.finish(active.transaction, true)).state).toBe('applied')
    require('./file-store.cjs').atomicWriteJson(join(phone.dataRoot, 'nas-sync'), `apply/${active.transaction}.json`, { ...active, phase: 'committed' }) // stale copy left behind by a crash after completion
    const last = phone.make(); expect(last.state().plan).toBeNull(); expect(existsSync(join(phone.dataRoot, 'nas-sync', 'apply', `${active.transaction}.json`))).toBe(false)
    await assertNoSentinel(phone.dataRoot)
})

test('a container deletion based on an older observed child stays delete-pending where the child was edited concurrently; the edited chat survives', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await device(t, dav, 'phone', EMPTY_DB()); phone.service.enable({ workspaceId: 'ws-fixture' })
    await applyAll(phone)
    // Phone edits the chat (unseen by the tablet user) and publishes; the tablet pulls it (admitted) but has not applied it.
    const edited = phone.db(); edited.characters[0].chats[0].message.push({ role: 'user', data: '폰에서 이어 쓴 대화' }); phone.save(edited)
    await phone.service.snapshot(); await phone.service.publish()
    await tablet.service.pull(); expect(tablet.service.store().pendingApply()).toHaveLength(1)
    // Tablet user deletes the character (and so its chat) based on what they observed, then snapshots.
    const deleted = tablet.db(); deleted.characters = []; tablet.save(deleted)
    const snap = legacyDelete(tablet, ['library\ncharacter\ncard', 'play\nchat\nchat']); expect(snap.committed.tombstones).toBe(2)
    await tablet.service.publish()
    // Phone: the character root is deleted but its chat has a live head the tablet never saw → container delete-pending, chat kept.
    await phone.service.pull(); const plan = await phone.service.plan()
    expect(plan.chats ?? []).toEqual([]); expect(plan.deletions ?? []).toEqual([]) // nothing removed, nothing rewritten
    expect(plan.pending).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'delete-pending' })]))
    expect(phone.db().characters).toHaveLength(1); expect(phone.db().characters[0].chats[0].message).toHaveLength(2)
    expect(phone.service.store().graph.classify('play\nchat\nchat').state).toBe('delete-pending')
    // Tablet: the unseen edit arrives as a delete-pending chat; nothing is silently dropped, nothing is acknowledged, recovery is explicit.
    const tp = await tablet.service.plan()
    expect(tp.chats ?? []).toEqual([]); expect(tp.deletions ?? []).toEqual([]); expect(tp.pending).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'delete-pending' })]))
    expect(tablet.service.store().pendingApply()).toHaveLength(1)
    expect(tablet.service.store().graph.classify('play\nchat\nchat').state).toBe('delete-pending')
    expect(tablet.service.store().trash()).toHaveLength(2); expect(tablet.service.store().status().physicalPurge).toBe(false)
    await assertNoSentinel(phone.dataRoot); await assertNoSentinel(tablet.dataRoot)
})

test('three devices: two offline edits of one chat arrive at a third device as two distinct stable branch chats with their own Wiki/slots; restart, repeat and round trip keep both (Codex 18)', async t => {
    const dav = fixtureDav(), a = await seedTablet(t, dav)
    const b = await device(t, dav, 'phone', EMPTY_DB()), c = await device(t, dav, 'third', EMPTY_DB())
    b.service.enable({ workspaceId: 'ws-fixture' }); c.service.enable({ workspaceId: 'ws-fixture' })
    await applyAll(b); await applyAll(c) // base everywhere
    // A and B edit the same chat while apart; each writes its own Wiki turn too.
    const ea = a.db(); ea.characters[0].chats[0].message.push({ role: 'user', data: 'A의 편집' }); a.save(ea)
    await a.memory.saveMarkdownWikiTurn({ characterId: 'card', chatId: 'chat', sourceMessageIds: ['a1'], markdown: '## A 위키\n\nA 전용 사건' })
    const eb = b.db(); eb.characters[0].chats[0].message.push({ role: 'user', data: 'B의 편집' }); b.save(eb)
    await b.memory.saveMarkdownWikiTurn({ characterId: 'card', chatId: 'chat', sourceMessageIds: ['b1'], markdown: '## B 위키\n\nB 전용 사건' })
    await a.service.snapshot(); await a.service.publish(); await b.service.snapshot(); await b.service.publish()
    // C holds only the base: both children arrive; exactly one keeps the existing id, the other gets a stable sibling id.
    await c.service.pull(); const plan = await c.service.plan()
    expect(plan.chats).toHaveLength(2)
    const ids = plan.chats.map((r: any) => r.chat.id).sort()
    expect(ids.filter(id => id === 'chat')).toHaveLength(1); expect(ids.find(id => id !== 'chat')).toMatch(/^chat~[a-f0-9]{8}$/)
    expect(plan.chats.map((r: any) => r.chat.message.at(-1).data).sort()).toEqual(['A의 편집', 'B의 편집'])
    expect(plan.characters).toEqual([]) // the character root itself did not change; the sibling is appended locally after the remote membership order
    const db = c.db(); await c.service.arm(plan.transaction, echoOf(plan, applyPlanToDb(structuredClone(db), plan))); c.save(applyPlanToDb(db, plan))
    expect((await c.service.finish(plan.transaction, true)).state).toBe('applied')
    const sibling = ids.find(id => id !== 'chat')!
    const after = c.db().characters[0]
    expect(after.chats.map((ch: any) => ch.id).sort()).toEqual(['chat', sibling].sort())
    expect(after.chats.map((ch: any) => ch.message.at(-1).data).sort()).toEqual(['A의 편집', 'B의 편집'])
    const wikiOf = async (chatId: string) => (await Promise.all((await walk(join(resolveMemoryWorkspace(c.dataRoot, 'card', chatId).directory, 'wiki'))).filter(f => f.endsWith('.md')).map(f => readFile(f, 'utf8')))).join('\n')
    const mainText = after.chats.find((ch: any) => ch.id === 'chat').message.at(-1).data, mainWiki = await wikiOf('chat'), siblingWiki = await wikiOf(sibling)
    expect(mainWiki).toContain(mainText.startsWith('A') ? 'A 전용 사건' : 'B 전용 사건'); expect(siblingWiki).toContain(mainText.startsWith('A') ? 'B 전용 사건' : 'A 전용 사건')
    // The sibling's slot is relinked to the sibling chat id and decodable.
    const siblingSlotDir = resolveMemoryWorkspace(c.dataRoot, 'card', memorySaveWorkspaceId(`slot~${sibling.slice(5)}`)).directory
    expect(existsSync(join(siblingSlotDir, 'risubard-save.json'))).toBe(true)
    expect(JSON.parse(await readFile(join(siblingSlotDir, 'risubard-save.json'), 'utf8')).sourceChatId).toBe(sibling)
    expect(decodeMemorySaveChat(await readFile(join(siblingSlotDir, 'chat.bin'))).name).toBe('슬롯')
    expect(JSON.parse(await readFile(join(resolveMemoryWorkspace(c.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory, 'risubard-save.json'), 'utf8')).sourceChatId).toBe('chat')
    // Load the received branch slot through the real memory runtime (prepare → finalize): shared pages and Wiki are restored, not just decodable.
    const ownerOf = (id: string) => JSON.parse(Buffer.from(c.storage.kvGet('inlay_meta/' + id)).toString())
    expect(ownerOf('draw1')).toMatchObject({ charId: 'card', chatId: 'chat' }) // the image reached C with the first (main) chat; ownership stays on that chat
    const siblingSaveId = `slot~${sibling.slice(5)}`
    expect((await c.memory.listMemorySaves({ characterId: 'card', sourceChatId: sibling })).map((x: any) => x.saveId)).toEqual([siblingSaveId])
    const loaded = await c.memory.prepareMemorySaveLoad({ characterId: 'card', saveId: siblingSaveId, destinationChatId: 'loaded-from-branch' })
    await c.memory.completeMemoryFork({ characterId: 'card', destinationChatId: 'loaded-from-branch', forkToken: loaded.fork.forkToken, action: 'finalize' })
    const loadedWiki = (await Promise.all((await walk(join(resolveMemoryWorkspace(c.dataRoot, 'card', 'loaded-from-branch').directory, 'wiki'))).filter(f => f.endsWith('.md')).map(f => readFile(f, 'utf8')))).join()
    expect(loadedWiki).toContain('슬롯 밖 위키')
    // Restart, repeat, no echo.
    const c2 = c.make(); expect(c2.state().plan).toBeNull()
    expect(c2.db ?? true).toBeTruthy()
    expect(c.db().characters[0].chats).toHaveLength(2)
    const branchOverview = await c.service.overview()
    expect(branchOverview.items.filter((i: any) => i.type === 'chat')).toHaveLength(2)
    await c2.pull(); expect(await c2.plan()).toMatchObject({ empty: true })
    const echo = await c2.snapshot()
    expect(echo.committed ? c2.store().state().commits.at(-1).revisions.map((id: string) => { const r = c2.store().graph.get(id); return `${r.type}:${r.root}`; }) : []).toEqual([]) // no echo after applying two branches
    // A ↔ B exchange converges: each keeps its own chat id for its own branch and gains the other's as a sibling.
    await applyAll(a); await applyAll(b)
    for (const dev of [a, b]) { const chats = dev.db().characters[0].chats; expect(chats).toHaveLength(2); expect(chats.map((ch: any) => ch.message.at(-1).data).sort()).toEqual(['A의 편집', 'B의 편집']); expect(chats.find((ch: any) => ch.id === 'chat')).toBeTruthy() }
    expect(a.db().characters[0].chats.find((ch: any) => ch.id === 'chat').message.at(-1).data).toBe('A의 편집')
    expect(b.db().characters[0].chats.find((ch: any) => ch.id === 'chat').message.at(-1).data).toBe('B의 편집')
    // Next edit on C's sibling chat round-trips to A as an in-place update of A's own chat on that branch (if it is A's branch) or of A's sibling.
    const next = c.db(); const target = next.characters[0].chats.find((ch: any) => ch.id === sibling); target.message.push({ role: 'user', data: 'C가 가지에서 이어감' }); c.save(next)
    expect((await c2.snapshot()).committed).toMatchObject({ revisions: expect.any(Number) }); await c2.publish()
    await applyAll(a); await applyAll(b)
    for (const dev of [a, b]) { const chats = dev.db().characters[0].chats; expect(chats).toHaveLength(2); expect(chats.some((ch: any) => ch.message.at(-1).data === 'C가 가지에서 이어감')).toBe(true) }
    for (const dev of [a, b, c]) await assertNoSentinel(dev.dataRoot)
})

test('restored backup: absence is not deletion and edits continue from the recorded base; joining-device bootstrap resolves matched settings to the authority and archives the originals sealed', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    // --- restored backup on the tablet: a copy without the protected identity sidecar, taken when the chat was already deleted locally ---
    const copy = await mkdtemp(join(tmpdir(), 'bard-sync-restored-')); t.onTestFinished(() => rm(copy, { recursive: true, force: true }))
    const { cp } = await import('node:fs/promises')
    await cp(tablet.dataRoot, join(copy, 'data'), { recursive: true }); await rm(join(copy, 'data', 'nas-sync', 'identity.json'), { force: true })
    const restoredRepo = createUserDataRepository({ dataRoot: join(copy, 'data') }), restoredDb = restoredRepo.exportLegacyDatabase()
    restoredDb.characters[0].chats = [] ; restoredRepo.importLegacyDatabase(restoredDb, { mode: 'sync' }) // the backup predates the chat
    const restored = createNasSyncService({ dataRoot: join(copy, 'data'), readDatabase: async () => restoredRepo.exportLegacyDatabase(), memory: createRuntimeMemoryService(join(copy, 'data')), storage: createFileKv({ dataRoot: join(copy, 'data') }), secrets: dav.secrets, fetch: dav.fetch, protect: androidProtector('11'.repeat(32)), now, readInlay: async () => null, installInlay: async () => {}, removeInlay: async () => {} })
    expect(restored.store().identity().incarnationId).not.toBe(tablet.service.store().identity().incarnationId) // rotated: restored copy
    const snap = await restored.snapshot()
    expect(snap.provenance).toBe('restored-backup'); expect(snap.committed?.tombstones ?? 0).toBe(0) // absence in a restore is not deletion
    expect(restored.store().graph.classify('play\nchat\nchat').state).toBe('live')
    expect(Object.keys(restored.state().lineage).some(k => k.includes('#chat'))).toBe(false)
    // An edit made in the restored copy continues from the recorded base and publishes under the new incarnation.
    const edited = restoredRepo.exportLegacyDatabase(); edited.language = 'ja'; restoredRepo.importLegacyDatabase(edited, { mode: 'sync' })
    const second = await restored.snapshot(); expect(second.provenance).toBe('edit'); expect(second.committed).toMatchObject({ sequence: 2 })
    expect((await restored.publish()).failed).toEqual([])
    // --- joining device with its own prior settings ---
    const phone = await device(t, dav, 'phone', { ...EMPTY_DB(), language: 'en', aiModel: 'phone-model', botPresets: [{ id: 'phone-preset', name: '폰 프리셋', openAIKey: S('phone-preset-key') }], botPresetsId: 0 })
    phone.service.enable({ workspaceId: 'ws-fixture' })
    expect((await phone.service.snapshot()).committed).toMatchObject({ sequence: 1 }) // own genesis revisions
    await phone.service.pull()
    const diverged = await phone.service.plan()
    expect(diverged.pending.map((p: any) => p.reason)).toContain('diverged'); expect(diverged.settings).not.toHaveProperty('aiModel') // conflicting settings stay pending, current values kept
    expect((await phone.service.finish(diverged.transaction)).state).toBe('rolled-back') // nothing saved from that plan: release it before bootstrapping
    const result = await phone.service.bootstrap({ authorityDevice: tablet.service.identity ? tablet.service.store().identity().deviceId : tablet.service.store().identity().deviceId })
    expect(result.resolved).toBeGreaterThan(0)
    const archive = JSON.parse(await readFile(join(phone.dataRoot, 'nas-sync', result.archive), 'utf8'))
    expect(archive.originals.find((o: any) => o.root.endsWith('provider-main')).content.aiModel).toBe('phone-model'); expect(JSON.stringify(archive)).not.toContain('SENTINEL')
    expect(archive.originals.some((o: any) => (o.content.$syncSecrets ?? []).some((r: any) => r.slot === '/botPresets/phone-preset/openAIKey'))).toBe(true) // the joining preset key is archived as a sealed reference
    const plan = await phone.service.plan()
    expect(plan.settings.aiModel).toBe('gpt'); expect(plan.settings.language).toBe('ja'); expect(plan.pending.filter((p: any) => p.reason === 'diverged')).toEqual([]) // 'ja': the restored copy's edit continued the authority lineage linearly
    const db = phone.db(); await phone.service.arm(plan.transaction, echoOf(plan, applyPlanToDb(structuredClone(db), plan))); phone.save(applyPlanToDb(db, plan))
    expect((await phone.service.finish(plan.transaction, true)).state).toBe('applied')
    expect(phone.db().aiModel).toBe('gpt'); expect(phone.db().openAIKey).toBe(S('openai'))
    await assertNoSentinel(phone.dataRoot); await assertNoSentinel(join(copy, 'data'))
})

test('a local edit no snapshot has published is never overwritten: the root stays pending (commit not acknowledged) until the snapshot makes it a branch; an unapplied pull does not fork unchanged items (Codex 21)', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await device(t, dav, 'phone', EMPTY_DB()); phone.service.enable({ workspaceId: 'ws-fixture' })
    await applyAll(phone)
    // Tablet edits the chat and publishes. The phone pulls but does not apply: its own unchanged snapshot must not re-emit the chat
    // under the (now older) recorded head, which would fork it.
    let tdb = tablet.db(); tdb.characters[0].chats[0].message.push({ role: 'user', data: '태블릿 추가' }); tablet.save(tdb)
    expect((await tablet.service.snapshot()).committed).toMatchObject({ sequence: 2 }); expect((await tablet.service.publish()).failed).toEqual([])
    expect((await phone.service.pull()).admitted).toHaveLength(1)
    expect((await phone.service.snapshot()).committed).toBeNull()
    // The phone user edits the same chat and the app saves it, but no snapshot has run yet.
    const pdb = phone.db(); pdb.characters[0].chats[0].message.push({ role: 'user', data: '폰의 미발행 편집' }); phone.save(pdb)
    const blocked = await phone.service.plan()
    expect(blocked.empty).toBe(true); expect(blocked.pending).toEqual([expect.objectContaining({ root: 'play\nchat\nchat', reason: 'local-edit' })])
    expect(phone.db().characters[0].chats[0].message.map((m: any) => m.data)).toEqual(['본문 {{inlay::draw1}}', '폰의 미발행 편집']) // untouched
    expect(phone.service.store().pendingApply()).toHaveLength(1) // not acknowledged: the tablet's commit waits for a plan that can apply it
    expect(await phone.service.recovery()).toEqual([]) // nothing staged for an empty plan
    // The snapshot turns the edit into its own causal revision; the plan then keeps the local chat and materializes the tablet's as a sibling branch.
    expect((await phone.service.snapshot()).committed).toMatchObject({ sequence: 1 })
    const plan = await phone.service.plan()
    expect(plan.pending).toEqual([]); expect(plan.chats).toHaveLength(1); expect(plan.chats[0].update).toBe(false); expect(plan.chats[0].chat.id).toMatch(/^chat~[0-9a-f]{8}$/)
    expect(plan.chats[0].chat.message.map((m: any) => m.data)).toEqual(['본문 {{inlay::draw1}}', '태블릿 추가'])
    const db = phone.db(); await phone.service.arm(plan.transaction, echoOf(plan, applyPlanToDb(structuredClone(db), plan))); phone.save(applyPlanToDb(db, plan))
    expect((await phone.service.finish(plan.transaction, true)).state).toBe('applied')
    const chats = phone.db().characters[0].chats
    expect(chats.map((c: any) => c.message.at(-1).data)).toEqual(['폰의 미발행 편집', '태블릿 추가'])
    expect(phone.service.store().pendingApply()).toEqual([])
    await assertNoSentinel(phone.dataRoot)
})

test('arm refuses a plan whose prepared baseline a legitimate write changed (replan) and leaves the gate open; the newer local value is then a local edit, never disposable (Codex 21)', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await device(t, dav, 'phone', EMPTY_DB()); phone.service.enable({ workspaceId: 'ws-fixture' })
    await applyAll(phone)
    const tdb = tablet.db(); tdb.language = 'en'; tablet.save(tdb); await tablet.service.snapshot(); await tablet.service.publish()
    await phone.service.pull()
    // A write to something the plan does not touch (device-local field) is fine.
    const first = await phone.service.plan(); expect(first.settings.language).toBe('en'); expect(first.settings).not.toHaveProperty('textAreaSize')
    let db = phone.db(); db.textAreaSize = 99; phone.save(db)
    await phone.service.arm(first.transaction, echoOf(first, applyPlanToDb(structuredClone(db), first)))
    expect((await phone.service.finish(first.transaction, false)).state).toBe('rolled-back') // abandoned by the client; nothing saved
    // A write that reaches a planned entity between prepare and arm: replan, gate never moved, plan releasable.
    const second = await phone.service.plan(); db = phone.db(); db.language = 'fr'; phone.save(db)
    await expect(phone.service.arm(second.transaction, echoOf(second, applyPlanToDb(structuredClone(db), second)))).rejects.toMatchObject({ code: 'NAS_SYNC_REPLAN' })
    expect(await phone.service.recovery()).toEqual([{ transaction: second.transaction, phase: 'prepared' }])
    expect(() => phone.service.assertWrite({ path: '/api/db/flush', headers: {} })).not.toThrow()
    expect((await phone.service.finish(second.transaction, false)).state).toBe('rolled-back')
    expect(existsSync(join(phone.dataRoot, 'nas-sync', 'apply', second.transaction))).toBe(false)
    // Planning again sees the newer local value as an unpublished edit: pending, current value kept.
    const third = await phone.service.plan(); expect(third.empty).toBe(true); expect(third.pending).toEqual([expect.objectContaining({ reason: 'local-edit' })])
    expect(phone.db().language).toBe('fr')
    await phone.service.snapshot()
    const fourth = await phone.service.plan(); expect(fourth.pending).toEqual([expect.objectContaining({ reason: 'diverged' })]); expect(phone.db().language).toBe('fr')
})

test('a finish retry after the completion record is durable returns the same applied outcome and never disturbs a newer plan; a lost response is not a held client forever (Codex 20)', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    let lose = true
    const phone = await device(t, dav, 'phone', EMPTY_DB(), MASTER, { hooks: { afterCompletion: async () => { if (lose) { lose = false; throw new Error('response lost after the final manifest write') } } } })
    phone.service.enable({ workspaceId: 'ws-fixture' }); await phone.service.pull()
    const plan = await phone.service.plan(); const db = phone.db()
    await phone.service.arm(plan.transaction, echoOf(plan, applyPlanToDb(structuredClone(db), plan))); phone.save(applyPlanToDb(db, plan))
    await expect(phone.service.finish(plan.transaction, true)).rejects.toThrow('response lost')
    expect(await phone.service.recovery()).toEqual([]) // durable completion already recorded
    const retry = await phone.service.finish(plan.transaction, true)
    expect(retry).toMatchObject({ state: 'applied', transaction: plan.transaction, commits: 1, chats: 1, keptDeletions: [] }); expect(retry.completedAt).toBeTypeOf('number')
    expect(await phone.service.finish(plan.transaction, false)).toMatchObject({ state: 'applied', transaction: plan.transaction })
    // A newer plan is pending: the old transaction's retry still answers for itself only.
    const tdb = tablet.db(); tdb.language = 'en'; tablet.save(tdb); await tablet.service.snapshot(); await tablet.service.publish(); await phone.service.pull()
    const newer = await phone.service.plan(); expect(newer.transaction).not.toBe(plan.transaction)
    expect((await phone.service.finish(plan.transaction, true)).state).toBe('applied')
    expect(await phone.service.recovery()).toEqual([{ transaction: newer.transaction, phase: 'prepared' }])
    expect(existsSync(join(phone.dataRoot, 'nas-sync', 'apply', `${newer.transaction}.json`))).toBe(true)
})

test('bootstrap keeps the applied lineage until the resolution is applied: restart and a snapshot before apply publish nothing; a crash after the store commit completes the record on reopen (Codex 22)', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    let crash = true
    const phone = await device(t, dav, 'phone', { ...EMPTY_DB(), language: 'en', aiModel: 'phone-model' }, MASTER, { hooks: { afterBootstrapCommit: async () => { if (crash) { crash = false; throw new Error('crash after commit') } } } })
    phone.service.enable({ workspaceId: 'ws-fixture' })
    expect((await phone.service.snapshot()).committed).toMatchObject({ sequence: 1 })
    await phone.service.pull()
    const diverged = await phone.service.plan(); expect(diverged.pending.map((p: any) => p.reason)).toContain('diverged'); expect((await phone.service.finish(diverged.transaction)).state).toBe('rolled-back')
    const authority = tablet.service.store().identity().deviceId
    await expect(phone.service.bootstrap({ authorityDevice: authority })).rejects.toThrow('crash after commit')
    expect(phone.service.state().pendingBootstrap).toMatchObject({ authorityDevice: authority }); expect(phone.service.state().bootstraps).toEqual([])
    const before = structuredClone(phone.service.state().lineage)
    // Reopen: the intent completes from the store; lineage still points at the joining revisions (nothing applied yet).
    const reopened = phone.make()
    expect(reopened.state().pendingBootstrap).toBeNull(); expect(reopened.state().bootstraps).toHaveLength(1); expect(reopened.state().bootstraps[0].commit).toBeTypeOf('string')
    expect(reopened.state().lineage).toEqual(before)
    expect((await reopened.snapshot()).committed).toBeNull() // joining values equal their recorded head: no republish of the originals as authority descendants
    expect((await reopened.publish()).failed).toEqual([])
    // Normal apply of the resolution, then no echo.
    const plan = await reopened.plan(); expect(plan.settings.aiModel).toBe('gpt'); expect(plan.pending.filter((p: any) => p.reason === 'diverged')).toEqual([])
    const db = phone.db(); await reopened.arm(plan.transaction, echoOf(plan, applyPlanToDb(structuredClone(db), plan))); phone.save(applyPlanToDb(db, plan))
    expect((await reopened.finish(plan.transaction, true)).state).toBe('applied')
    expect(phone.db().aiModel).toBe('gpt'); expect(phone.db().openAIKey).toBe(S('openai'))
    expect((await reopened.snapshot()).committed).toBeNull()
    expect(reopened.state().lineage).not.toEqual(before)
    // A bootstrap that never reached the store leaves no intent and no archive.
    const archiveDirs = async () => (await readdir(join(phone.dataRoot, 'nas-sync', 'recovery'))).filter(n => n.startsWith('bootstrap-'))
    expect(await archiveDirs()).toHaveLength(1)
    await assertNoSentinel(phone.dataRoot)
})

test('identity-intact restore: A backed up → B applied → A restored with its recorded bases; new revisions continue A (never B), B survives as a sibling, a deleted chat comes back, absence is not deletion, the mark is consumed (Codex 22/23)', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    // State A (seq 2): a second chat and language ja. Its lineage file is what an app backup carries.
    let db = tablet.db(); db.characters[0].chats.push({ id: 'chat2', name: '둘째', note: '', localLore: [], message: [{ role: 'char', data: '둘째 대화' }] }); db.language = 'ja'; tablet.save(db)
    expect((await tablet.service.snapshot()).committed).toMatchObject({ sequence: 2 })
    const backupA = structuredClone(tablet.db()), lineageFileA = JSON.parse(await readFile(join(tablet.dataRoot, 'risubard', 'nas-sync', 'lineage.json'), 'utf8'))
    expect(lineageFileA.lineage).toEqual(tablet.service.state().lineage); const atA = now(); clock += 60_000
    // State B (seq 3): the chat edited, chat2 deleted, language en, a module added.
    db = tablet.db(); db.characters[0].chats[0].message.push({ role: 'user', data: 'B에서 추가' }); db.characters[0].chats = db.characters[0].chats.filter((c: any) => c.id !== 'chat2'); db.language = 'en'; db.modules.push({ id: 'late', name: '나중 모듈', lorebook: [] }); tablet.save(db)
    expect((await tablet.service.snapshot()).committed).toMatchObject({ sequence: 3, tombstones: 0 })
    expect(legacyDelete(tablet, ['play\nchat\nchat2']).committed).toMatchObject({ sequence: 4, tombstones: 1 })
    const s = tablet.service.store(), lineageB = tablet.service.state().lineage, chatKey = 'play\nchat\nchat#chat'
    const bChat = lineageB[chatKey]; expect(s.graph.classify('play\nchat\nchat2').state).toBe('deleted')
    const settingsKey = Object.keys(lineageB).find(k => k.startsWith('settings\n') && 'language' in (s.graph.get(lineageB[k])?.content ?? {}))!, bSettings = lineageB[settingsKey]
    // The app restores backup A into the same installation (identity + service lineage untouched). The mark resolves the bases
    // recorded with A — from the backup's lineage file (import) or from the lineage history at A's time (DB snapshot); both agree.
    expect(() => tablet.service.markRestore({ source: 'backup-import', restoreId: '../x' })).toThrow()
    tablet.service.markRestore({ source: 'backup-import', restoreId: 'backup-aborted' }); tablet.service.clearRestore('backup-aborted'); expect(tablet.service.status().pendingRestore).toBeNull()
    const byTime = tablet.service.markRestore({ source: 'db-snapshot', restoreId: 'snapshot-a', at: atA })
    expect(byTime.basesFrom).toBe('history'); expect(byTime.bases).toEqual(lineageFileA.lineage)
    expect(tablet.service.markRestore({ source: 'db-snapshot', restoreId: 'snapshot-0', at: 1 }).basesFrom).toBe('none') // nothing recorded that early: unknown origin
    const mark = tablet.service.markRestore({ source: 'backup-import', restoreId: 'backup-a', lineage: lineageFileA.lineage })
    expect(mark.basesFrom).toBe('recorded'); expect(tablet.service.status().pendingRestore).toMatchObject({ id: 'backup-a' })
    tablet.save(backupA)
    expect(existsSync(join(tablet.dataRoot, 'nas-sync', 'identity.json'))).toBe(true)
    const snap = await tablet.service.snapshot()
    expect(snap.provenance).toBe('restored-backup'); expect(snap.restore).toEqual(mark); expect(snap.committed).toMatchObject({ sequence: 5, tombstones: 0 })
    const lineageR = tablet.service.state().lineage
    expect(s.graph.revisions().filter((r: any) => r.parents.includes(bChat) || r.parents.includes(bSettings))).toEqual([]) // nothing descends from B
    // chat: A's content is re-published as a restored revision continuing A's recorded base; B stays a sibling head.
    const restoredChat = s.graph.get(lineageR[chatKey]); expect(restoredChat.parents).toEqual([lineageFileA.lineage[chatKey]]); expect(restoredChat.id).not.toBe(bChat)
    expect(s.graph.classify('play\nchat\nchat')).toMatchObject({ state: 'diverged' }); expect(s.graph.classify('play\nchat\nchat').liveHeads).toEqual(expect.arrayContaining([bChat, restoredChat.id]))
    // chat2: deleted in B, present in A → restored from the tombstone (un-delete), alive again.
    const chat2 = s.graph.classify('play\nchat\nchat2'); expect(chat2.state).toBe('live'); expect(s.graph.get(chat2.liveHeads[0]).parents.map((p: string) => !!s.graph.get(p).tombstone)).toEqual([true])
    expect(lineageR['play\nchat\nchat2#chat2']).toBe(chat2.liveHeads[0])
    // settings: ja continues A's recorded base; en (B) remains a head → diverged.
    expect(s.graph.get(lineageR[settingsKey]).parents).toEqual([lineageFileA.lineage[settingsKey]]); expect(s.graph.classify(settingsKey.split('#')[0]).state).toBe('diverged')
    // module added in B: absent from A → not a deletion; its lineage is dropped.
    expect(s.graph.classify('library\nmodule\nlate').state).toBe('live'); expect(Object.keys(lineageR).some(k => k.endsWith('#late'))).toBe(false)
    expect(tablet.service.status().pendingRestore).toBeNull()
    expect(JSON.parse(await readFile(join(tablet.dataRoot, 'risubard', 'nas-sync', 'lineage.json'), 'utf8')).lineage).toEqual(lineageR)
    // An edit after the restore continues the restored revision, not B.
    db = tablet.db(); db.characters[0].chats[0].message.push({ role: 'user', data: '복원 후 편집' }); tablet.save(db)
    expect((await tablet.service.snapshot()).provenance).toBe('edit')
    expect(s.graph.get(tablet.service.state().lineage[chatKey]).parents).toEqual([restoredChat.id])
    await assertNoSentinel(tablet.dataRoot)
})

test('a crash between the restore snapshot\'s store commit and its manifest write completes from the durable intent, consuming the restore without losing its provenance (Codex 23)', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    let db = tablet.db(); db.language = 'ja'; tablet.save(db); expect((await tablet.service.snapshot()).committed).toMatchObject({ sequence: 2 })
    const backupA = structuredClone(tablet.db()), lineageA = JSON.parse(await readFile(join(tablet.dataRoot, 'risubard', 'nas-sync', 'lineage.json'), 'utf8')).lineage
    db = tablet.db(); db.language = 'en'; tablet.save(db); expect((await tablet.service.snapshot()).committed).toMatchObject({ sequence: 3 })
    const crashing = tablet.make({ afterSnapshotCommit: async () => { throw new Error('power loss after commit') } })
    const mark = crashing.markRestore({ source: 'backup-import', restoreId: 'backup-a', lineage: lineageA }); tablet.save(backupA)
    await expect(crashing.snapshot()).rejects.toThrow('power loss')
    expect(crashing.state().pendingLineage).toMatchObject({ provenance: 'restored-backup', restore: mark }); expect(crashing.state().pendingRestore).toEqual(mark)
    const reopened = tablet.make()
    expect(reopened.state().pendingLineage).toBeNull(); expect(reopened.state().pendingRestore).toBeNull()
    const s = reopened.store(), settingsKey = Object.keys(lineageA).find(k => k.startsWith('settings\n') && 'language' in (s.graph.get(lineageA[k])?.content ?? {}))!
    const head = s.graph.get(reopened.state().lineage[settingsKey]); expect(head.content.language).toBe('ja'); expect(head.parents).toEqual([lineageA[settingsKey]])
    expect(JSON.parse(await readFile(join(tablet.dataRoot, 'risubard', 'nas-sync', 'lineage.json'), 'utf8')).lineage).toEqual(reopened.state().lineage)
    const again = await reopened.snapshot(); expect(again.provenance).toBe('edit'); expect(again.committed).toBeNull()
})

test('a crash before the restore snapshot\'s store commit leaves lineage and the restore mark untouched; the next snapshot does the restore (Codex 24)', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    let db = tablet.db(); db.language = 'ja'; tablet.save(db); expect((await tablet.service.snapshot()).committed).toMatchObject({ sequence: 2 })
    const backupA = structuredClone(tablet.db()), lineageA = JSON.parse(await readFile(join(tablet.dataRoot, 'risubard', 'nas-sync', 'lineage.json'), 'utf8')).lineage
    db = tablet.db(); db.language = 'en'; db.modules.push({ id: 'late', name: '나중 모듈', lorebook: [] }); tablet.save(db); expect((await tablet.service.snapshot()).committed).toMatchObject({ sequence: 3 })
    const lineageB = structuredClone(tablet.service.state().lineage)
    const crashing = tablet.make({ beforeSnapshotCommit: async () => { throw new Error('power loss before commit') } })
    const mark = crashing.markRestore({ source: 'backup-import', restoreId: 'backup-a', lineage: lineageA }); tablet.save(backupA)
    await expect(crashing.snapshot()).rejects.toThrow('power loss before commit')
    expect(crashing.state().pendingLineage).toMatchObject({ restore: mark }); expect(crashing.store().status().sequence).toBe(3) // nothing committed
    const reopened = tablet.make()
    expect(reopened.state().pendingLineage).toBeNull()
    expect(reopened.state().pendingRestore).toEqual(mark) // the restore is still pending
    expect(reopened.state().lineage).toEqual(lineageB) // nothing dropped (the module's lineage is still there)
    const snap = await reopened.snapshot()
    expect(snap.provenance).toBe('restored-backup'); expect(snap.restore).toEqual(mark); expect(snap.committed).toMatchObject({ sequence: 4 })
    expect(reopened.state().pendingRestore).toBeNull(); expect(Object.keys(reopened.state().lineage).some(k => k.endsWith('#late'))).toBe(false)
    const s = reopened.store(), settingsKey = Object.keys(lineageA).find(k => k.startsWith('settings\n') && 'language' in (s.graph.get(lineageA[k])?.content ?? {}))!
    expect(s.graph.get(reopened.state().lineage[settingsKey]).parents).toEqual([lineageA[settingsKey]])
})

test('publish and pull are single-flight on the server: a concurrent call joins the run in progress (no duplicate uploads), a failed or rejected run is not sticky, and a run in flight finishes after disable while the next call is refused until re-enable', async t => {
    const dav = fixtureDav()
    let hold: Promise<void> | null = null, release = () => {}, failPut = false, failList = false
    const tablet = await device(t, dav, 'tablet', baseDb(), MASTER, { fetch: async (url: string, init?: any) => {
        if (init?.method === 'PUT' && hold) await hold
        if (init?.method === 'PUT' && failPut) throw new Error('PUT refused') // transport catches per entry → report.failed (real helper behaviour)
        if (init?.method === 'PROPFIND' && failList) throw new Error('listing failed') // pull has no catch here → rejects
        return dav.fetch(url, init)
    } })
    tablet.storage.kvSet('assets/icon.png', Buffer.from('icon-bytes')); tablet.inlays.set('draw1', { metadata: { type: 'image', ext: 'png', name: '그림' }, data: Buffer.from('inlay-draw1-bytes') })
    tablet.storage.kvSet('inlay_meta/draw1', Buffer.from(JSON.stringify({ createdAt: 100, updatedAt: 200, charId: 'card', chatId: 'chat' })))
    tablet.service.enable({ workspaceId: 'ws-fixture' }); await tablet.service.snapshot()
    hold = new Promise<void>(r => { release = r })
    const first = tablet.service.publish(), second = tablet.service.publish()
    expect(second).toBe(first) // joined: one run, one result for both callers
    release(); hold = null
    const report = await first; expect(report.failed).toEqual([]); expect(report.stored).toHaveLength(1)
    const puts = dav.log.filter(l => l.startsWith('PUT ')); expect(new Set(puts).size).toBe(puts.length) // every object uploaded exactly once
    const again = tablet.service.publish(); expect(again).not.toBe(first); expect((await again).stored).toEqual([]) // a completed run is not sticky; awaited so nothing races the edits below
    const pullA = tablet.service.pull(), pullB = tablet.service.pull(); expect(pullB).toBe(pullA); expect((await pullA).admitted).toEqual([]) // pull joins the same way
    const renamed = (name: string) => { const db = baseDb(); db.characters[0].name = name; return db }
    tablet.save(renamed('표본2')); expect((await tablet.service.snapshot()).committed).not.toBeNull()
    failPut = true; const failed = await tablet.service.publish(); expect(failed.failed.length).toBeGreaterThan(0); expect(failed.stored).toEqual([])
    failPut = false; clock += 60 * 60 * 1000; const retried = await tablet.service.publish(); // past the store's retry schedule expect(retried.failed).toEqual([]); expect(retried.stored).toHaveLength(1) // fresh run after a failed report
    failList = true; await expect(tablet.service.pull()).rejects.toThrow('listing failed'); failList = false
    expect((await tablet.service.pull()).admitted).toEqual([]) // fresh run after a rejection
    tablet.save(renamed('표본3')); expect((await tablet.service.snapshot()).committed).not.toBeNull()
    hold = new Promise<void>(r => { release = r })
    const running = tablet.service.publish()
    tablet.service.disable()
    expect(() => tablet.service.publish()).toThrow('NAS 동기화가 꺼져 있어요') // refused while disabled; the run in flight is not killed
    release(); hold = null
    expect((await running).failed).toEqual([]); expect((await running).stored).toHaveLength(1) // the immutable upload finished safely
    tablet.service.enable({ workspaceId: 'ws-fixture' })
    expect((await tablet.service.publish()).stored).toEqual([]) // nothing left over, no duplicate
})

test('0.9.96-ver5: theme presets stay on each device — re-mirroring layout or editing a theme field commits nothing, and a joining device receives no theme presets', async t => {
    const dav = fixtureDav()
    const themed = (zoom: number, icon: number) => baseDb({ themePresets: [{ name: '테마', font: 'f', lineHeight: 1.4, zoomsize: zoom, iconsize: icon }], themePresetsId: 0 })
    const tablet = await device(t, dav, 'tablet', themed(100, 50))
    tablet.storage.kvSet('assets/icon.png', Buffer.from('icon-bytes')); tablet.inlays.set('draw1', { metadata: { type: 'image', ext: 'png', name: '그림' }, data: Buffer.from('inlay-draw1-bytes') })
    tablet.storage.kvSet('inlay_meta/draw1', Buffer.from(JSON.stringify({ createdAt: 100, updatedAt: 200, charId: 'card', chatId: 'chat' })))
    tablet.service.enable({ workspaceId: 'ws-fixture' })
    expect((await tablet.service.snapshot()).committed).toMatchObject({ sequence: 1 }); expect((await tablet.service.publish()).failed).toEqual([])
    // The device's own mirror rewrites layout fields of the active entry (zoom 100 → 70, icon 50 → 60): nothing to sync.
    tablet.save(themed(70, 60)); clock += 1000
    expect((await tablet.service.snapshot()).committed).toBeNull()
    // A change to a field that synced before 0.9.96-ver5 commits nothing either.
    const db = themed(70, 60); db.themePresets[0].lineHeight = 1.6; tablet.save(db); clock += 1000
    expect((await tablet.service.snapshot()).committed).toBeNull(); expect((await tablet.service.publish()).failed).toEqual([])
    const phone = await device(t, dav, 'phone', baseDb({ themePresets: undefined, themePresetsId: undefined }))
    phone.service.enable({ workspaceId: 'ws-fixture' }); await phone.service.pull(); clock += 1000
    const plan = await phone.service.plan()
    expect(plan.settings ?? {}).not.toHaveProperty('themePresets'); expect(plan.settings ?? {}).not.toHaveProperty('themePresetsId')
    expect(phone.service.store().graph.rootKeys()).not.toContain('settings\ngroup\ntheme')
})

test('the sync service pins the NAS route for a whole publish and a whole pull: a network flip mid-publish never moves a request to the other endpoint; the next run follows the new network; one credential, one namespace', async t => {
    const home = fixtureDav('https://nas-home.invalid:5006/home/RisuAI/'), external = fixtureDav('https://nas.invalid/home/RisuAI/')
    const hosts: string[] = [], auth = new Set<string>()
    const fetch = async (url: string, init?: any) => { hosts.push(new URL(url).host); auth.add(init?.headers?.Authorization ?? ''); return url.startsWith(home.base) ? home.fetch(url, init) : external.fetch(url, init) }
    const secrets = { get: async () => ({ url: external.base, homeUrl: home.base, username: 'fixture', password: 'fixture-password', homeSsids: ['Fixture Home'] }) }
    const { createNasRoute } = require('./nas-route.cjs')
    const nasRoute = createNasRoute({ secrets, probe: async () => false })
    nasRoute.report({ transport: 'wifi', ssid: 'Fixture Home' })
    const tablet = await device(t, home, 'tablet', baseDb(), MASTER, { secrets, fetch, nasRoute })
    tablet.storage.kvSet('assets/icon.png', Buffer.from('icon-bytes')); tablet.inlays.set('draw1', { metadata: { type: 'image', ext: 'png', name: '그림' }, data: Buffer.from('inlay-draw1-bytes') })
    tablet.storage.kvSet('inlay_meta/draw1', Buffer.from(JSON.stringify({ createdAt: 100, updatedAt: 200, charId: 'card', chatId: 'chat' })))
    tablet.service.enable({ workspaceId: 'ws-fixture' }); await tablet.service.snapshot()
    home.hooks.push(async ({ method }) => { if (method === 'PUT') nasRoute.report({ transport: 'wifi', ssid: 'Cafe' }); return null }) // flips during the first upload
    const report = await tablet.service.publish(); expect(report.failed).toEqual([]); expect(report.stored).toHaveLength(1)
    expect(new Set(hosts)).toEqual(new Set(['nas-home.invalid:5006'])); expect(external.log).toEqual([])
    hosts.length = 0
    expect((await tablet.service.pull()).admitted).toEqual([]) // the next run: unknown-to-home network → external, every request there
    expect(new Set(hosts)).toEqual(new Set(['nas.invalid']))
    expect(auth.size).toBe(1)
})

test('applying a plan with an asset keeps the admitted blob in the sync store (the KV import consumes a staged copy, never the blob): a later commit that pins the same asset plans without "missing material" and applies (live PC: 134 module assets)', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await device(t, dav, 'phone', { language: 'ko', botPresets: [], modules: [], personas: [], loreBook: [], plugins: [], characters: [], openAIKey: 'phone-local-key', textAreaSize: 33, account: { token: 'phone-account', id: 'p', data: {} } })
    phone.service.enable({ workspaceId: 'ws-fixture' }); await phone.service.pull()
    const iconHash = createHash('sha256').update('icon-bytes').digest('hex')
    const plan = await phone.service.plan(); expect(plan.pending).toEqual([])
    expect(phone.service.store().hasBlob(iconHash)).toBe(true) // media staged into the KV before the client saves
    expect(phone.storage.kvGet('assets/icon.png')).toEqual(Buffer.from('icon-bytes'))
    expect(phone.service.store().hasBlob(iconHash)).toBe(true) // regression: the real file KV import moved the blob file away
    const db = phone.db(); await phone.service.arm(plan.transaction, echoOf(plan, applyPlanToDb(structuredClone(db), plan))); phone.save(applyPlanToDb(db, plan))
    expect((await phone.service.finish(plan.transaction, true)).state).toBe('applied')
    // The tablet edits the character (same icon): the next plan pins the same asset blob and must not report it missing.
    const tdb = tablet.db(); tdb.characters[0].desc = '설명 수정'; tablet.save(tdb)
    const snap = await tablet.service.snapshot(); expect(snap.committed).toBeTruthy(); expect((await tablet.service.publish()).failed).toEqual([])
    const pulled = await phone.service.pull(); expect(pulled.admitted).toHaveLength(1)
    const next = await phone.service.plan()
    expect(next.pending).toEqual([]); expect(next.characters[0].fields.desc).toBe('설명 수정')
    const db2 = phone.db(); await phone.service.arm(next.transaction, echoOf(next, applyPlanToDb(structuredClone(db2), next))); phone.save(applyPlanToDb(db2, next))
    expect((await phone.service.finish(next.transaction, true)).state).toBe('applied'); expect(phone.service.store().hasBlob(iconHash)).toBe(true)
    expect(phone.db().characters[0].desc).toBe('설명 수정'); expect(phone.storage.kvGet('assets/icon.png')).toEqual(Buffer.from('icon-bytes'))
})

test('startup recovery of a persisted plan is independent of the auto-sync switch: while disabled, recovery() lists it, finish rolls back a prepared plan, commits a verified saving plan, retains a partial one for hold; sync is never re-enabled and no journal is dropped (live .77 tablet)', async t => {
    const dav = fixtureDav(); await seedTablet(t, dav)
    // Prepared plan, then the user disabled sync, then restart: rollback instead of "NAS 동기화가 꺼져 있어요".
    const a = await device(t, dav, 'phone-a', baseDb({ openAIKey: 'a-key' }))
    a.service.enable({ workspaceId: 'ws-fixture' }); await a.service.pull(); const planA = await a.service.plan()
    a.service.disable(); expect(a.service.status().enabled).toBe(false)
    const reA = a.make(); expect(await reA.recovery()).toEqual([{ transaction: planA.transaction, phase: 'prepared' }])
    expect((await reA.finish(planA.transaction)).state).toBe('rolled-back'); expect(reA.state().plan).toBeNull(); expect(reA.state().enabled).toBe(false)
    expect(() => reA.assertWrite({ path: '/api/db/flush', headers: {} })).not.toThrow()
    // Saving plan whose canonical save completed: commits while disabled, ACKs locally, stays disabled.
    const b = await device(t, dav, 'phone-b', baseDb({ openAIKey: 'b-key' }))
    b.service.enable({ workspaceId: 'ws-fixture' }); await b.service.pull(); const planB = await b.service.plan(); const dbB = b.db()
    await b.service.arm(planB.transaction, echoOf(planB, applyPlanToDb(structuredClone(dbB), planB))); b.save(applyPlanToDb(dbB, planB))
    b.service.disable(); const reB = b.make(); expect(reB.state().plan.phase).toBe('saving')
    expect((await reB.finish(planB.transaction)).state).toBe('applied'); expect(reB.store().pendingApply()).toEqual([]); expect(reB.state().enabled).toBe(false)
    // Saving plan whose save deviated: PARTIAL (not the disabled error), journal and recovery copy kept, hold works while disabled.
    const c = await device(t, dav, 'phone-c', baseDb({ openAIKey: 'c-key' }))
    c.service.enable({ workspaceId: 'ws-fixture' }); await c.service.pull(); const planC = await c.service.plan(); const dbC = c.db()
    await c.service.arm(planC.transaction, echoOf(planC, applyPlanToDb(structuredClone(dbC), planC)))
    // Deviate a PLANNED entity (a settings key this plan carries), not an unplanned local chat: the saved state then neither verifies nor equals the baseline.
    const plannedKey = Object.keys(planC.settings).find(k => typeof planC.settings[k] === 'string'); expect(plannedKey).toBeTruthy()
    const partial = applyPlanToDb(structuredClone(dbC), planC); partial[plannedKey!] = planC.settings[plannedKey!] + '-half-saved'; c.save(partial)
    c.service.disable(); const reC = c.make()
    expect(await reC.recovery()).toEqual([{ transaction: planC.transaction, phase: 'saving' }])
    await expect(reC.finish(planC.transaction)).rejects.toThrow(expect.objectContaining({ code: 'NAS_SYNC_PARTIAL' }))
    const journalC = join(c.dataRoot, 'nas-sync', 'apply', `${planC.transaction}.json`)
    expect(existsSync(journalC)).toBe(true); expect(reC.state().plan.phase).toBe('saving')
    expect(await reC.hold(planC.transaction)).toMatchObject({ state: 'recovery-held' })
    expect(reC.state().plan).toBeNull(); expect(reC.state().retained).toHaveLength(1); expect(reC.state().enabled).toBe(false)
    expect(existsSync(journalC)).toBe(true); expect(existsSync(join(c.dataRoot, 'nas-sync', 'recovery', planC.transaction, 'before.json'))).toBe(true)
    // Enabled-only operations are still refused while disabled.
    await expect(reC.plan()).rejects.toThrow(/꺼져 있어요/); await expect(reC.snapshot()).rejects.toThrow(/꺼져 있어요/)
    for (const d of [a, b, c]) await assertNoSentinel(d.dataRoot)
})

test('live .78 root cause: a joining device whose prompt-presets stayed vault-pending until its key arrived forks its own presets as a genesis sibling (conflict for bootstrap), never as the tablet head\'s successor; the tablet keeps its presets and sees the conflict', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const presetsRoot = 'settings\ngroup\nprompt-presets', tabletHead = tablet.service.store().graph.classify(presetsRoot).heads[0]
    // Phone: fresh install with one default preset and no shared key yet (its vault holds a locally generated master).
    const phone = await device(t, dav, 'phone', { language: 'ko', botPresets: [{ id: 'default', name: '기본', openAIKey: '' }], botPresetsId: 0, modules: [], personas: [], loreBook: [], plugins: [], characters: [], openAIKey: '', textAreaSize: 33, account: { token: '', id: 'p', data: {} } }, OTHER_MASTER)
    phone.service.enable({ workspaceId: 'ws-fixture' }); await phone.service.pull()
    const first = await phone.service.plan()
    expect(first.pending.map((p: any) => p.root)).toContain(presetsRoot); expect(first.pending.find((p: any) => p.root === presetsRoot).reason).toBe('vault') // keyless: public roots apply, secret groups wait
    // The plugin record is vault-pending (sealed realArg) while the public activation group names it: the group waits instead of planning an
    // enabled flag the client cannot apply (regression: finish verified {} against {plug: true} → PARTIAL; live phone had the plugin preinstalled).
    const activationRoot = 'settings\ngroup\nactivation'
    expect(first.pending.find((p: any) => p.root === 'library\nplugin\nplug')?.reason).toBe('vault')
    expect(first.pending.find((p: any) => p.root === activationRoot)).toMatchObject({ reason: 'plugin-pending', pending: ['plug'] })
    expect(first.pluginEnabled).toBeNull(); expect(first.settings).not.toHaveProperty('enabledModules'); expect(first.lineage).not.toHaveProperty(activationRoot + '#activation')
    const db = phone.db(); await phone.service.arm(first.transaction, echoOf(first, applyPlanToDb(structuredClone(db), first))); phone.save(applyPlanToDb(db, first))
    expect((await phone.service.finish(first.transaction, true)).state).toBe('applied'); expect(phone.db().botPresets.map((p: any) => p.id)).toEqual(['default'])
    // The key arrives (grant) → coordinator order: snapshot + publish BEFORE pull/apply.
    await vaultMasterStore(phone.dataRoot, androidProtector('11'.repeat(32))).importMaster(MASTER, { replace: true })
    const keyed = phone.make(); const snap = await keyed.snapshot(); expect(snap.committed).toBeTruthy()
    const mine = keyed.store().state().commits.flatMap((c: any) => c.revisions).map((id: string) => keyed.store().graph.get(id)).find((r: any) => r.root === 'prompt-presets')
    expect(mine).toBeTruthy(); expect(mine.parents).toEqual([]) // regression: was [tabletHead] — a linear successor every device then applied
    expect(keyed.store().graph.classify(presetsRoot)).toMatchObject({ state: 'diverged' })
    expect((await keyed.publish()).failed).toEqual([])
    // Tablet pulls: the root is a conflict, not a linear update; its presets stay and the conflict is reported for resolution.
    await tablet.service.pull(); const plan = await tablet.service.plan()
    expect(plan.settings?.botPresets).toBeUndefined(); expect(tablet.db().botPresets.map((p: any) => p.id)).toEqual(['p1']) // the plan is empty or carries no preset change
    const conflict = (await tablet.service.conflicts()).find((c: any) => c.root === presetsRoot); expect(conflict?.state).toBe('diverged'); expect(conflict.variants).toHaveLength(2)
    const heads = tablet.service.store().graph.classify(presetsRoot).heads; expect(heads).toHaveLength(2); expect(heads).toEqual(expect.arrayContaining([tabletHead, mine.id]))
    // restore-revision on the diverged root: duplicated heads are not "every head" (exact set); a device whose key cannot open the sealed
    // values is refused before anything is queued; with the exact set the tablet's revision becomes the resolution of both heads.
    await expect(tablet.service.restoreRevision({ root: presetsRoot, revision: tabletHead, expectedHeads: [tabletHead, tabletHead], confirmed: true })).rejects.toThrow(expect.objectContaining({ code: 'HEADS_CHANGED' }))
    const stranger = await device(t, dav, 'stranger', baseDb({ openAIKey: 'x-key' }), OTHER_MASTER); stranger.service.enable({ workspaceId: 'ws-fixture' }); await stranger.service.pull()
    await expect(stranger.service.restoreRevision({ root: presetsRoot, revision: tabletHead, expectedHeads: heads, confirmed: true })).rejects.toThrow(expect.objectContaining({ code: 'VAULT_PENDING' }))
    expect(stranger.service.state().localApply).toEqual([]); expect(stranger.service.store().graph.classify(presetsRoot).heads).toEqual(expect.arrayContaining(heads))
    const r = await tablet.service.restoreRevision({ root: presetsRoot, revision: tabletHead, expectedHeads: [...heads].reverse(), confirmed: true })
    expect(tablet.service.store().graph.get(r.restored).parents).toEqual(expect.arrayContaining(heads)); expect(tablet.service.store().graph.classify(presetsRoot)).toMatchObject({ state: 'live', heads: [r.restored] })
    // The designed joining path on the phone: bootstrap to the tablet's values resolves its genesis forks (activation included); the next plan
    // then carries the plugin record AND its enabled flag together, and the saved state verifies.
    const boot = await keyed.bootstrap({ authorityDevice: tablet.service.store().identity().deviceId }); expect(boot.resolved).toBeGreaterThan(0)
    const second = await keyed.plan(); expect(second.pending.filter((p: any) => p.reason === 'plugin-pending')).toEqual([])
    expect(second.plugins.map((p: any) => p.name)).toEqual(['plug']); expect(second.pluginEnabled).toEqual({ plug: true })
    const db2 = phone.db(); await keyed.arm(second.transaction, echoOf(second, applyPlanToDb(structuredClone(db2), second))); phone.save(applyPlanToDb(db2, second))
    expect((await keyed.finish(second.transaction, true)).state).toBe('applied'); expect(phone.db().plugins.map((p: any) => [p.name, p.enabled])).toEqual([['plug', true]])
    for (const d of [tablet, phone, stranger]) await assertNoSentinel(d.dataRoot)
})

test('restore-revision: a past settings-group revision is re-published as the successor of every current head with its own content/dependency references; the device materializes it through the plan and a peer applies it linearly; refusals: unconfirmed, non-settings root, foreign revision, stale heads, pending plan, already current', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const presetsRoot = 'settings\ngroup\nprompt-presets', graph = () => tablet.service.store().graph
    const original = graph().classify(presetsRoot).heads[0], originalRev = graph().get(original)
    // A later edit (the "wrong" linear successor, as the phone's publication was).
    const tdb = tablet.db(); tdb.botPresets = [{ id: 'default', name: '기본', openAIKey: '' }]; tdb.botPresetsId = 0; tablet.save(tdb)
    expect((await tablet.service.snapshot()).committed).toBeTruthy(); expect((await tablet.service.publish()).failed).toEqual([])
    const wrong = graph().classify(presetsRoot).heads; expect(wrong).toHaveLength(1); expect(wrong[0]).not.toBe(original)
    const pc = await device(t, dav, 'pc', baseDb({ openAIKey: 'pc-key' })); pc.service.enable({ workspaceId: 'ws-fixture' }); await pc.service.pull()
    const pcPlan = await pc.service.plan(); const pcDb = pc.db(); await pc.service.arm(pcPlan.transaction, echoOf(pcPlan, applyPlanToDb(structuredClone(pcDb), pcPlan))); pc.save(applyPlanToDb(pcDb, pcPlan))
    expect((await pc.service.finish(pcPlan.transaction, true)).state).toBe('applied'); expect(pc.db().botPresets.map((p: any) => p.id)).toEqual(['default'])
    // Refusals (nothing committed).
    const ok = { root: presetsRoot, revision: original, expectedHeads: wrong, confirmed: true }
    await expect(tablet.service.restoreRevision({ ...ok, confirmed: undefined })).rejects.toThrow(/confirmation/)
    await expect(tablet.service.restoreRevision({ ...ok, root: 'play\nchat\nchat' })).rejects.toThrow(/Only a settings group/)
    await expect(tablet.service.restoreRevision({ ...ok, root: 'library\ncharacter\ncard' })).rejects.toThrow(/Only a settings group/)
    const otherRoot = graph().rootKeys().find((k: string) => k.startsWith('settings\ngroup\n') && k !== presetsRoot)
    await expect(tablet.service.restoreRevision({ ...ok, root: otherRoot })).rejects.toThrow(/does not belong/)
    await expect(tablet.service.restoreRevision({ ...ok, revision: 'f'.repeat(64) })).rejects.toThrow(/does not belong/)
    await expect(tablet.service.restoreRevision({ ...ok, expectedHeads: [original] })).rejects.toThrow(expect.objectContaining({ code: 'HEADS_CHANGED', heads: wrong }))
    await expect(tablet.service.restoreRevision({ ...ok, expectedHeads: undefined })).rejects.toThrow(/heads changed/)
    await expect(tablet.service.restoreRevision({ ...ok, revision: wrong[0] })).rejects.toThrow(/already has this content/)
    expect(graph().classify(presetsRoot).heads).toEqual(wrong); expect(tablet.service.state().localApply).toEqual([])
    // The restore: new head, parents = all current heads, content/dependencies identical to the past revision (same hashes), queued for local apply.
    const r = await tablet.service.restoreRevision(ok)
    const restored = graph().get(r.restored)
    expect(restored.parents).toEqual(wrong); expect(restored.contentHash).toBe(originalRev.contentHash); expect(restored.dependencyHash).toBe(originalRev.dependencyHash); expect(restored.id).not.toBe(original)
    expect(graph().classify(presetsRoot)).toMatchObject({ state: 'live', heads: [r.restored] }); expect(tablet.service.state().localApply).toEqual([presetsRoot])
    // Production sequence: the browser was closed during the restores; the next UI cycle runs snapshot BEFORE plan. The unchanged local DB
    // (still the wrong content, equal to its recorded lineage head) publishes nothing and leaves the restored head and the queued apply intact.
    const idle = await tablet.service.snapshot(); expect(idle.committed).toBeNull()
    expect(graph().classify(presetsRoot)).toMatchObject({ state: 'live', heads: [r.restored] }); expect(tablet.service.state().localApply).toEqual([presetsRoot])
    const pcChatsBefore = pc.db().characters[0].chats.map((c: any) => c.id)
    // Pending plan blocks a second restore; the plan materializes the restored content locally.
    const plan = await tablet.service.plan(); expect(plan.settings.botPresets.map((p: any) => p.id)).toEqual(['p1'])
    await expect(tablet.service.restoreRevision({ ...ok, expectedHeads: [r.restored] })).rejects.toThrow(/pending sync apply/)
    const db2 = tablet.db(); await tablet.service.arm(plan.transaction, echoOf(plan, applyPlanToDb(structuredClone(db2), plan))); tablet.save(applyPlanToDb(db2, plan))
    expect((await tablet.service.finish(plan.transaction, true)).state).toBe('applied'); expect(tablet.db().botPresets.map((p: any) => p.id)).toEqual(['p1']); expect(tablet.service.state().localApply).toEqual([])
    expect((await tablet.service.publish()).failed).toEqual([])
    // The peer applies it as a linear descendant: presets (and their sealed key) are back, chats untouched.
    const pulled = await pc.service.pull(); expect(pulled.admitted).toHaveLength(1)
    const next = await pc.service.plan(); expect(next.pending).toEqual([]); expect(next.settings.botPresets.map((p: any) => p.id)).toEqual(['p1']); expect(next.chats).toEqual([])
    const db3 = pc.db(); await pc.service.arm(next.transaction, echoOf(next, applyPlanToDb(structuredClone(db3), next))); pc.save(applyPlanToDb(db3, next))
    expect((await pc.service.finish(next.transaction, true)).state).toBe('applied'); expect(pc.db().botPresets[0]).toMatchObject({ id: 'p1', openAIKey: S('preset') })
    expect(pc.db().characters[0].chats.map((c: any) => c.id)).toEqual(pcChatsBefore) // the recovery touched no chat
    for (const d of [tablet, pc]) await assertNoSentinel(d.dataRoot)
})

test('pending-roots: the admitted-but-unapplied work is listed by root (chat roots with their local chat ids, branches included) without creating a plan or consuming anything, and it is still there after a service restart; applying clears it', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await device(t, dav, 'phone', baseDb({ openAIKey: 'phone-key' }))
    phone.service.enable({ workspaceId: 'ws-fixture' })
    expect((await phone.service.pendingRoots()).roots).toEqual([]) // nothing pulled yet
    await phone.service.pull()
    const view = phone.service.pendingRoots()
    expect(view.plan).toBeNull(); expect(phone.service.state().plan).toBeNull() // read-only: no plan was prepared
    const chat = view.roots.find((r: any) => r.domain === 'play' && r.type === 'chat'); expect(chat).toMatchObject({ root: 'chat', chatIds: ['chat'] })
    expect(view.roots.some((r: any) => r.domain === 'settings' && r.root === 'prompt-presets')).toBe(true)
    expect(view.roots.some((r: any) => r.type === 'character' && r.root === 'card')).toBe(true)
    const again = phone.make(); expect(again.pendingRoots().roots.length).toBe(view.roots.length) // durable across restart: received work waits for a safe apply
    const plan = await again.plan(); expect(again.pendingRoots().plan).toBe(plan.transaction)
    const db = phone.db(); await again.arm(plan.transaction, echoOf(plan, applyPlanToDb(structuredClone(db), plan))); phone.save(applyPlanToDb(db, plan))
    expect((await again.finish(plan.transaction, true)).state).toBe('applied')
    expect(again.pendingRoots()).toEqual({ roots: [], plan: null })
    void tablet
})

test('personas: two devices add different entries, merge without a library choice, preserve local selection/note, restart and no echo', async t => {
    const dav = fixtureDav(); const a = { id: 'a', name: 'A', personaPrompt: 'A prompt', note: 'A note' };
    const initial = { characters: [], personas: [a], selectedPersona: 0, username: 'A', userIcon: '', personaPrompt: a.personaPrompt, userNote: a.note };
    const left = await device(t, dav, 'merge-left', initial), right = await device(t, dav, 'merge-right', initial);
    for (const d of [left, right]) d.service.enable({ workspaceId: 'persona-merge' });
    await left.service.snapshot(); await left.service.publish(); await right.service.pull(); await settle(right);
    const l = left.db(), r = right.db();
    l.personas.push({ id: 'b', name: 'B', personaPrompt: 'B prompt', note: 'B note' }); l.selectedPersona = 1; l.userNote = 'B note'; l.username = 'B'; l.personaPrompt = 'B prompt'; left.save(l);
    r.personas.push({ id: 'c', name: 'C', personaPrompt: 'C prompt', note: 'C note' }); right.save(r);
    for (const d of [left, right]) { await d.service.snapshot(); await d.service.publish(); }
    await right.service.pull(); const plan = await settle(right);
    expect(plan.pending).toEqual([]); expect(right.db().personas.map((p: any) => p.id)).toEqual(['a', 'c', 'b']); // local A,C order survives; only B is appended
    expect(right.db().personas[right.db().selectedPersona].id).toBe('a'); expect(right.db().userNote).toBe('A note');
    await right.service.publish(); await left.service.pull(); await settle(left);
    expect(left.db().personas.map((p: any) => p.id)).toEqual(['a', 'b', 'c']); expect(left.db().personas[left.db().selectedPersona].id).toBe('b'); expect(left.db().userNote).toBe('B note');
    expect((await left.make().snapshot()).committed).toBeNull(); expect((await right.service.snapshot()).committed).toBeNull();
    const changedSelection = left.db(); changedSelection.selectedPersona = 0; changedSelection.username = 'A'; changedSelection.userNote = 'A note'; changedSelection.personaPrompt = 'A prompt'; left.save(changedSelection);
    expect((await left.service.snapshot()).committed).toBeNull();
})

test('legacy userNote revisions are acknowledged without overwriting the selected persona or becoming conflicts', async t => {
    const { makeRevision } = require('./nas-sync-core.cjs'); const dav = fixtureDav();
    const d = await device(t, dav, 'note-legacy', { characters: [], personas: [{ id: 'p', name: 'P', personaPrompt: 'prompt', note: 'keep' }], selectedPersona: 0, userNote: 'keep' });
    d.service.enable({ workspaceId: 'note-legacy' });
    const legacy = makeRevision({ domain: 'settings', type: 'group', root: 'userNote', content: { userNote: 'another persona note' } });
    d.service.store().commit([legacy]);
    const peer = await device(t, dav, 'note-peer', { characters: [], personas: [], userNote: '' }); peer.service.enable({ workspaceId: 'note-legacy' });
    await d.service.publish(); await peer.service.pull(); await settle(peer);
    expect(peer.db().userNote).toBe(''); expect(peer.service.pendingRoots().roots).toEqual([]);
    expect((await d.service.conflicts()).some((c: any) => c.id === 'userNote')).toBe(false);
    await expect(peer.service.restoreRevision({ root: 'settings\ngroup\nuserNote', confirmed: true })).rejects.toThrow(/persona note/);
    expect(d.service.store().graph.get(legacy.id)).toBeTruthy();
})

// 0.9.96-ver5 (user, 2026-11-13): phone, tablet and PC screens differ, so the theme (the former 'theme' group) and the active app skin
// (appSkinId) stay on each device. The skin library (appSkins) still syncs. Records older versions keep publishing are history only.
const themeDb = (extra: any = {}) => ({ characters: [], personas: [], modules: [], plugins: [], botPresets: [], themePresets: [{ name: '내 테마', font: 'f', lineHeight: 1.4 }], themePresetsId: 0, theme: 'waifu', colorSchemeName: 'dark', customCSS: '.mine{}', textAreaTextSize: 2, classicMaxWidth: true, appSkins: [{ id: 'skin-a', name: 'A' }], appSkinId: 'skin-a', loreBook: [], ...extra })
const THEME_ROOT = 'settings\ngroup\ntheme', SKIN_ROOT = 'settings\ngroup\nappSkinId'
test('the theme and the active app skin are never published: theme edits commit nothing, no theme/appSkinId root exists, the skin library still syncs', async t => {
    const dav = fixtureDav(), d = await device(t, dav, 'theme-local', themeDb())
    d.service.enable({ workspaceId: 'theme-local' })
    expect((await d.service.snapshot()).committed).not.toBeNull()
    const roots = () => d.service.store().graph.rootKeys()
    expect(roots()).not.toContain(THEME_ROOT); expect(roots()).not.toContain(SKIN_ROOT); expect(roots()).toContain('settings\ngroup\nappSkins')
    expect(roots().some((k: string) => d.service.store().graph.heads(k).some((id: string) => JSON.stringify(d.service.store().graph.get(id).content ?? {}).includes('.mine{}')))).toBe(false)
    const changed = d.db(); Object.assign(changed, { theme: 'classic', colorSchemeName: 'light', customCSS: '.other{}', textAreaTextSize: 4, classicMaxWidth: false, appSkinId: 'skin-b', themePresets: [{ name: '바꾼 테마', font: 'g', lineHeight: 2 }] }); d.save(changed); clock += 1000
    expect((await d.service.snapshot()).committed).toBeNull()
    const skins = d.db(); skins.appSkins = [...skins.appSkins, { id: 'skin-b', name: 'B' }]; d.save(skins); clock += 1000
    expect((await d.service.snapshot()).committed).toMatchObject({ revisions: 1 })
    expect(roots()).not.toContain(THEME_ROOT); expect(roots()).not.toContain(SKIN_ROOT)
})

test('theme records older versions published (a diverged theme root too) are acknowledged without applying, are no conflict, list item or pending root, never block other roots of the same commit, and are never resolved, restored, bootstrapped or re-published', async t => {
    const { makeRevision } = require('./nas-sync-core.cjs'); const dav = fixtureDav()
    // An older-version device: its theme, active skin and an ordinary settings root travel in ONE commit.
    const old = await device(t, dav, 'theme-old', themeDb({ theme: 'classic', customCSS: '.old{}' })); old.service.enable({ workspaceId: 'theme-mixed' })
    const themeA = makeRevision({ domain: 'settings', type: 'group', root: 'theme', content: { theme: 'classic', customCSS: '.old{}', themePresets: [{ name: '옛 테마' }] } })
    const skinA = makeRevision({ domain: 'settings', type: 'group', root: 'appSkinId', content: { appSkinId: 'skin-old' } })
    const future = makeRevision({ domain: 'settings', type: 'group', root: 'someFutureKey', content: { someFutureKey: 'from-old' } })
    old.service.store().commit([themeA, skinA, future]); await old.service.publish()
    // This device before the update published its own theme (a second genesis head → diverged theme root on every device).
    const neo = await device(t, dav, 'theme-new', themeDb()); neo.service.enable({ workspaceId: 'theme-mixed' })
    const themeB = makeRevision({ domain: 'settings', type: 'group', root: 'theme', content: { theme: 'waifu', customCSS: '.mine{}' } })
    neo.service.store().commit([themeB]); await neo.service.publish()
    await neo.service.pull(); await old.service.pull()
    expect(neo.service.store().graph.classify(THEME_ROOT).state).toBe('diverged')
    const plan = await settle(neo)
    expect(plan.settings).toEqual({ someFutureKey: 'from-old' }) // the other root of the same commit applies; nothing of the theme
    expect(neo.db()).toMatchObject({ theme: 'waifu', customCSS: '.mine{}', colorSchemeName: 'dark', appSkinId: 'skin-a', someFutureKey: 'from-old' })
    expect(neo.db().themePresets).toEqual([{ name: '내 테마', font: 'f', lineHeight: 1.4 }])
    expect(neo.service.store().pendingApply()).toEqual([]); expect(neo.service.pendingRoots().roots).toEqual([]) // commit acknowledged, nothing waits
    expect((await neo.service.plan()).empty).toBe(true)
    expect((await neo.service.conflicts()).map((c: any) => c.root)).toEqual([]); expect(neo.service.status().conflicts).toBe(0)
    expect((await neo.service.overview()).items.map((i: any) => i.root)).not.toEqual(expect.arrayContaining([THEME_ROOT]))
    expect((await neo.service.overview()).items.map((i: any) => i.root)).not.toContain(SKIN_ROOT)
    await expect(neo.service.resolveConflict({ root: THEME_ROOT, keep: themeA.id })).rejects.toThrow(/theme stays on each device/)
    await expect(neo.service.restoreRevision({ root: THEME_ROOT, revision: themeB.id, expectedHeads: neo.service.store().graph.classify(THEME_ROOT).heads, confirmed: true })).rejects.toThrow(/theme stays on each device/)
    await expect(neo.service.restoreRevision({ root: SKIN_ROOT, revision: skinA.id, expectedHeads: [skinA.id], confirmed: true })).rejects.toThrow(/theme stays on each device/)
    const oldId = old.service.store().identity().deviceId
    for (const result of [await neo.service.resolveAll({ prefer: 'current' }), await neo.service.resolveAll({ prefer: 'authority', authorityDevice: oldId })]) {
        expect(result.roots).not.toContain(THEME_ROOT); expect(result.skipped.map((x: any) => x.root)).not.toContain(THEME_ROOT)
    }
    expect((await neo.service.bootstrap({ authorityDevice: oldId })).resolved).toBe(0) // the joining-device bootstrap leaves the theme root alone
    // A restored backup whose recorded lineage still names the theme root: no theme revision, no error.
    neo.service.markRestore({ source: 'backup-import', restoreId: 'theme-backup', lineage: { [THEME_ROOT + '#theme']: themeB.id } })
    await neo.service.snapshot(); expect(neo.service.status().pendingRestore).toBeNull()
    await neo.service.publish(); await old.service.pull()
    // Nothing new about the theme ever left this device: the older device sees exactly the two heads it already had.
    for (const store of [neo.service.store(), old.service.store()]) {
        expect(store.graph.revisions().filter((x: any) => x.root === 'theme' || x.root === 'appSkinId').map((x: any) => x.id).sort()).toEqual([themeA.id, themeB.id, skinA.id].sort())
        expect(store.graph.classify(THEME_ROOT).heads.sort()).toEqual([themeA.id, themeB.id].sort())
    }
})

test('a plan journal an older version wrote with theme values never writes them: a prepared plan is returned without them (same transaction); a saving plan whose other values were saved and whose theme was not finishes, leaving the theme as it is', async t => {
    const { makeRevision } = require('./nas-sync-core.cjs'); const dav = fixtureDav()
    const old = await device(t, dav, 'theme-plan-old', themeDb()); old.service.enable({ workspaceId: 'theme-plan' })
    old.service.store().commit([makeRevision({ domain: 'settings', type: 'group', root: 'someFutureKey', content: { someFutureKey: 'v1' } })]); await old.service.publish()
    const neo = await device(t, dav, 'theme-plan-new', themeDb()); neo.service.enable({ workspaceId: 'theme-plan' }); await neo.service.pull()
    const first = await neo.service.plan()
    const planFile = join(neo.dataRoot, 'nas-sync', 'apply', first.transaction + '.json')
    const inject = async (mutate: (journal: any) => void) => { const journal = JSON.parse(await readFile(planFile, 'utf8')); mutate(journal); await writeFile(planFile, JSON.stringify(journal)) }
    // What an older version left behind: the prepared journal also plans a theme value (and hashed it in its prepared state).
    await inject(j => { expect(j.phase).toBe('prepared'); j.settings.customCSS = '.from-old-plan{}'; j.prepared.settings.customCSS = 'f'.repeat(64); j.settings.menuSideBar = true; j.settings.memoryLimitThickness = 99; j.prepared.settings.memoryLimitThickness = 'f'.repeat(64) })
    const again = await neo.service.plan()
    expect(again.transaction).toBe(first.transaction); expect(again.settings).toEqual({ someFutureKey: 'v1' })
    // The client arms it; then (as if the older version had armed a theme value too) the journal expects and baselines a theme value.
    const db = applyPlanToDb(neo.db(), again); await neo.service.arm(again.transaction, echoOf(again, db))
    await inject(j => { expect(j.phase).toBe('saving'); j.settings.customCSS = '.from-old-plan{}'; j.expected.settings.customCSS = 'e'.repeat(64); j.baseline.settings.customCSS = 'b'.repeat(64); j.settings.memoryLimitThickness = 99; j.expected.settings.memoryLimitThickness = 'e'.repeat(64) })
    neo.save(db) // the other value was saved; the theme was not
    expect((await neo.service.finish(again.transaction, true)).state).toBe('applied')
    expect(neo.db()).toMatchObject({ customCSS: '.mine{}', someFutureKey: 'v1' }); expect(neo.service.store().pendingApply()).toEqual([])
    expect(neo.db()).not.toHaveProperty('menuSideBar'); expect(neo.db()).not.toHaveProperty('memoryLimitThickness')
})

// 0.9.96-ver5 (user, 2026-11-13 16:20/16:50): every value of the Display settings page stays on each device — besides the theme and the
// active skin, display keys that were their own roots and two fields of the memory group (showMemoryLimit, memoryLimitThickness). The
// group's other keys keep syncing; its wire content keeps the fields of the revision it continues, so older devices (which clear a group
// key a received revision lacks) keep their own values.
const WIKI_ROOT = 'settings\ngroup\nmemory'
const SCREEN_KEYS = ['guiHTML', 'hideRealm', 'useAdditionalAssetsPreview', 'unformatQuotes', 'blockquoteStyling', 'customQuotes', 'customQuotesData', 'hideApiKey', 'menuSideBar', 'betaMobileGUI', 'useChatSticker', 'tagAutocomplete', 'useChatCopy', 'useLegacyGUI', 'realmHomeMode', 'characterAppSkins']
const WIKI_FIELDS = ['showMemoryLimit', 'memoryLimitThickness']
const screenOf = (n: number): any => ({ guiHTML: `<div>${n}</div>`, hideRealm: n % 2 === 0, useAdditionalAssetsPreview: n % 2 === 1, unformatQuotes: n % 2 === 0, blockquoteStyling: n % 2 === 1, customQuotes: n % 2 === 0, customQuotesData: [`«${n}`, '»', '‹', '›'], hideApiKey: n % 2 === 1, menuSideBar: n % 2 === 0, betaMobileGUI: n % 2 === 1, useChatSticker: n % 2 === 0, tagAutocomplete: { enabled: n % 2 === 0, n }, useChatCopy: n % 2 === 1, useLegacyGUI: n % 2 === 0, realmHomeMode: ['show', 'collapsed', 'removed'][n % 3], characterAppSkins: { bot: 'skin-' + n } })
const fieldsOf = (n: number) => ({ showMemoryLimit: n % 2 === 0, memoryLimitThickness: 10 + n })
const restOf = (v: string, count = 10) => ({ hypaV3PresetId: count, hypaModel: v })
const screenDb = (n: number, rest: any = restOf('a')) => ({ characters: [], personas: [], modules: [], plugins: [], botPresets: [], loreBook: [], ...screenOf(n), ...fieldsOf(n), ...rest })
const pick = (o: any, keys: string[]) => Object.fromEntries(keys.filter(k => k in o).map(k => [k, o[k]]))
const wikiHeads = (d: any) => d.service.store().graph.classify(WIKI_ROOT).liveHeads.map((id: string) => d.service.store().graph.get(id))
const wikiRev = (content: any, parents: string[] = []) => require('./nas-sync-core.cjs').makeRevision({ domain: 'settings', type: 'group', root: 'memory', parents, content })

test('screen settings are never published: no root for the display keys; the memory group carries its two device fields only as its first values on the NAS, edits to them commit nothing and later revisions keep those values, while its other keys still sync', async t => {
    const dav = fixtureDav(), d = await device(t, dav, 'screen-local', screenDb(1)); d.service.enable({ workspaceId: 'screen-local' })
    expect((await d.service.snapshot()).committed).not.toBeNull()
    expect(d.service.store().graph.rootKeys()).not.toContain(WIKI_ROOT) // held until a pull shows the root is new on the NAS
    await d.service.pull(); expect((await d.service.snapshot()).committed).toMatchObject({ revisions: 1 })
    for (const k of SCREEN_KEYS) expect(d.service.store().graph.rootKeys()).not.toContain('settings\ngroup\n' + k)
    expect(wikiHeads(d).map((x: any) => x.content)).toEqual([{ ...restOf('a'), ...fieldsOf(1) }]) // a root new on the NAS: as an older device would have published it
    d.save({ ...d.db(), ...screenOf(2), ...fieldsOf(2) }); clock += 1000
    expect((await d.service.snapshot()).committed).toBeNull()
    d.save({ ...d.db(), hypaV3PresetId: 30 }); clock += 1000
    expect((await d.service.snapshot()).committed).toMatchObject({ revisions: 1 })
    expect(wikiHeads(d).map((x: any) => x.content)).toEqual([{ ...restOf('a', 30), ...fieldsOf(1) }]) // never this device's later values
    for (const k of SCREEN_KEYS) expect(d.service.store().graph.rootKeys()).not.toContain('settings\ngroup\n' + k)
})
test('a memory group without history here is held until a pull of this workspace and store left nothing waiting; disabling or re-enabling clears that mark', async t => {
    const dav = fixtureDav(), d = await device(t, dav, 'screen-mark', screenDb(1)); d.service.enable({ workspaceId: 'screen-mark' })
    await d.service.pull(); d.service.disable(); d.service.enable({ workspaceId: 'screen-mark' })
    await d.service.snapshot(); expect(d.service.store().graph.rootKeys()).not.toContain(WIKI_ROOT)
    await d.service.pull(); await d.service.snapshot(); expect(wikiHeads(d).map((x: any) => x.content)).toEqual([{ ...restOf('a'), ...fieldsOf(1) }])
})

test('a pull that fails midway clears the received mark: the memory group stays held until a pull completes', async t => {
    const dav = fixtureDav(); let down = false
    const d = await device(t, dav, 'screen-mark-fail', screenDb(1), MASTER, { fetch: (...a: any[]) => down ? Promise.reject(new Error('NAS unreachable')) : (dav.fetch as any)(...a) })
    d.service.enable({ workspaceId: 'screen-mark-fail' }); await d.service.pull()
    down = true; await expect(d.service.pull()).rejects.toThrow(); down = false
    await d.service.snapshot(); expect(d.service.store().graph.rootKeys()).not.toContain(WIKI_ROOT)
    await d.service.pull(); await d.service.snapshot(); expect(wikiHeads(d).map((x: any) => x.content)).toEqual([{ ...restOf('a'), ...fieldsOf(1) }])
})

test('older-version screen records: the display roots and the two group fields are acknowledged without applying, the group\'s other keys apply, this device\'s group revisions carry the fields of the revision they continue (an older device keeps its own), a change of only those fields upstream applies as nothing and is never echoed; a restored backup adds nothing', async t => {
    const dav = fixtureDav()
    const old = await device(t, dav, 'screen-old', screenDb(1)); old.service.enable({ workspaceId: 'screen-mixed' })
    const X = wikiRev({ ...restOf('a'), ...fieldsOf(1) })
    const roots = SCREEN_KEYS.map(k => require('./nas-sync-core.cjs').makeRevision({ domain: 'settings', type: 'group', root: k, content: { [k]: screenOf(1)[k] } }))
    old.service.store().commit([X, ...roots]); await old.service.publish()
    const neo = await device(t, dav, 'screen-new', screenDb(2, {})); neo.service.enable({ workspaceId: 'screen-mixed' }); await neo.service.pull()
    const plan = await settle(neo)
    expect(plan.settings).toEqual(restOf('a')) // (b) the group's other keys apply; no device field, no screen root
    expect(pick(neo.db(), [...SCREEN_KEYS, ...WIKI_FIELDS])).toEqual({ ...screenOf(2), ...fieldsOf(2) })
    expect(neo.service.store().pendingApply()).toEqual([]); expect(neo.service.pendingRoots().roots).toEqual([])
    expect(await neo.service.conflicts()).toEqual([]); expect(neo.service.status().conflicts).toBe(0)
    const items = (await neo.service.overview()).items
    for (const k of SCREEN_KEYS) expect(items.map((i: any) => i.root)).not.toContain('settings\ngroup\n' + k)
    expect(items.find((i: any) => i.root === WIKI_ROOT)?.state).toBe('recorded')
    await neo.service.snapshot(); expect(wikiHeads(neo).map((x: any) => x.id)).toEqual([X.id]) // the fields here differ from X's: still nothing of the group to publish (the other groups of this device are published now)
    // (a)/(d) An edit of a synced key continues X with X's fields: every field present, with the values the older device already has.
    neo.save({ ...neo.db(), hypaV3PresetId: 40 }); clock += 1000
    expect((await neo.service.snapshot()).committed).toMatchObject({ revisions: 1 }); await neo.service.publish()
    const [Z] = wikiHeads(neo)
    expect(Z.parents).toEqual([X.id]); expect(Z.content).toEqual({ ...restOf('a', 40), ...fieldsOf(1) })
    // (b) An older device changes only its own memory-limit display: applied here as nothing, never echoed back.
    await old.service.pull()
    const Y = wikiRev({ ...restOf('a', 40), ...fieldsOf(3) }, [Z.id]); old.service.store().commit([Y]); await old.service.publish(); await neo.service.pull()
    const newDisplayRoots = SCREEN_KEYS.slice(-2)
    const updatedRoots = newDisplayRoots.map(k => require('./nas-sync-core.cjs').makeRevision({
        domain: 'settings', type: 'group', root: k,
        parents: [roots[SCREEN_KEYS.indexOf(k)].id], content: { [k]: screenOf(3)[k] },
    }))
    old.service.store().commit(updatedRoots); await old.service.publish(); await neo.service.pull()
    const next = await settle(neo)
    expect(pick(next.settings ?? {}, newDisplayRoots)).toEqual({})
    expect(pick(neo.db(), newDisplayRoots)).toEqual(pick(screenOf(2), newDisplayRoots))
    for (const k of WIKI_FIELDS) expect(next.settings ?? {}).not.toHaveProperty(k)
    expect(pick(neo.db(), WIKI_FIELDS)).toEqual(fieldsOf(2)); expect(neo.service.store().pendingApply()).toEqual([])
    expect((await neo.service.snapshot()).committed).toBeNull()
    neo.save({ ...neo.db(), ...fieldsOf(4), ...screenOf(4) }); clock += 1000
    expect((await neo.service.snapshot()).committed).toBeNull()
    // The display roots are never resolved or restored here.
    await expect(neo.service.restoreRevision({ root: 'settings\ngroup\nmenuSideBar', revision: roots[8].id, expectedHeads: [roots[8].id], confirmed: true })).rejects.toThrow(/stays on each device/)
    await expect(neo.service.resolveConflict({ root: 'settings\ngroup\nhideRealm', keep: roots[1].id })).rejects.toThrow(/stays on each device/)
    // A restored backup whose recorded lineage names the display roots and the group's current head: no revision, no error.
    neo.service.markRestore({ source: 'backup-import', restoreId: 'screen-backup', lineage: { ...Object.fromEntries(SCREEN_KEYS.map((k, i) => [`settings\ngroup\n${k}#${k}`, roots[i].id])), [WIKI_ROOT + '#memory']: Y.id } })
    expect((await neo.service.snapshot()).committed).toBeNull(); expect(neo.service.status().pendingRestore).toBeNull()
    await neo.service.publish(); await old.service.pull()
    for (const store of [neo.service.store(), old.service.store()]) {
        expect(store.graph.revisions().filter((x: any) => SCREEN_KEYS.includes(x.root)).map((x: any) => x.id).sort()).toEqual([...roots, ...updatedRoots].map((x: any) => x.id).sort())
        expect(store.graph.classify(WIKI_ROOT).liveHeads).toEqual([Y.id])
    }
})
test('(c) memory heads that differ only in the two device fields are no conflict here: applied and acknowledged, no review item, left to the older devices by resolve-all and bootstrap; a real difference still is a conflict', async t => {
    const dav = fixtureDav()
    const old = await device(t, dav, 'screen-c-old', screenDb(1)); old.service.enable({ workspaceId: 'screen-c' })
    const X = wikiRev({ ...restOf('a'), ...fieldsOf(1) }), Y1 = wikiRev({ ...restOf('a'), ...fieldsOf(5) }, [X.id]), Y2 = wikiRev({ ...restOf('a'), ...fieldsOf(6) }, [X.id])
    old.service.store().commit([X]); old.service.store().commit([Y1]); old.service.store().commit([Y2]); await old.service.publish()
    const neo = await device(t, dav, 'screen-c-new', screenDb(2)); neo.service.enable({ workspaceId: 'screen-c' }); await neo.service.pull()
    expect(neo.service.store().graph.classify(WIKI_ROOT).state).toBe('diverged')
    // Before any apply (no lineage): equal synced keys match those heads — no LINEAGE_LOST, nothing of the group published.
    await neo.service.snapshot(); expect(wikiHeads(neo).map((x: any) => x.id).sort()).toEqual([Y1.id, Y2.id].sort())
    await expect(neo.service.resolveConflict({ root: WIKI_ROOT, keep: Y1.id })).rejects.toThrow(/differ only in screen settings/)
    await expect(neo.service.restoreRevision({ root: WIKI_ROOT, revision: X.id, expectedHeads: [Y1.id, Y2.id], confirmed: true })).rejects.toThrow(/already has this content/)
    expect(wikiHeads(neo).map((x: any) => x.id).sort()).toEqual([Y1.id, Y2.id].sort())
    const plan = await settle(neo)
    expect(plan.settings ?? {}).toEqual(pick(plan.settings ?? {}, Object.keys(restOf('a')))); expect(neo.db()).toMatchObject(restOf('a')); expect(pick(neo.db(), WIKI_FIELDS)).toEqual(fieldsOf(2))
    expect(neo.service.store().pendingApply()).toEqual([]); expect(neo.service.pendingRoots().roots).toEqual([])
    expect(await neo.service.conflicts()).toEqual([]); expect(neo.service.status().conflicts).toBe(0)
    expect((await neo.service.overview()).items.find((i: any) => i.root === WIKI_ROOT)?.state).not.toBe('review')
    const oldId = old.service.store().identity().deviceId
    for (const result of [await neo.service.resolveAll({ prefer: 'current' }), await neo.service.resolveAll({ prefer: 'authority', authorityDevice: oldId })]) {
        expect(result.roots).not.toContain(WIKI_ROOT); expect(result.skipped.map((x: any) => x.root)).not.toContain(WIKI_ROOT)
    }
    expect((await neo.service.bootstrap({ authorityDevice: oldId })).resolved).toBe(0)
    await neo.service.snapshot(); expect(wikiHeads(neo).map((x: any) => x.id).sort()).toEqual([Y1.id, Y2.id].sort()) // nothing of the group (the other groups of this device are published now)
    await neo.service.publish(); await old.service.pull()
    expect(old.service.store().graph.classify(WIKI_ROOT).liveHeads.sort()).toEqual([Y1.id, Y2.id].sort()) // nothing decided for the older devices
    // A synced key differs as well: an ordinary conflict, as before.
    const Y3 = wikiRev({ ...restOf('b'), ...fieldsOf(5) }, [Y1.id]); old.service.store().commit([Y3]); await old.service.publish(); await neo.service.pull()
    expect((await neo.service.conflicts()).map((c: any) => c.root)).toEqual([WIKI_ROOT]); expect(neo.service.status().conflicts).toBe(1)
    expect((await neo.service.plan()).pending ?? []).toEqual(expect.arrayContaining([expect.objectContaining({ root: WIKI_ROOT, reason: 'diverged' })]))
})

test('restoring a past memory revision brings back its synced keys and keeps the device fields of the revision this device continues; a past revision that differs only there is already current', async t => {
    const dav = fixtureDav()
    const old = await device(t, dav, 'screen-r-old', screenDb(1)); old.service.enable({ workspaceId: 'screen-r' })
    const X = wikiRev({ ...restOf('a'), ...fieldsOf(1) }); old.service.store().commit([X]); await old.service.publish()
    const neo = await device(t, dav, 'screen-r-new', screenDb(2, {})); neo.service.enable({ workspaceId: 'screen-r' }); await neo.service.pull(); await settle(neo)
    neo.save({ ...neo.db(), hypaV3PresetId: 40 }); clock += 1000; await neo.service.snapshot(); await neo.service.publish()
    const [Z] = wikiHeads(neo); await old.service.pull()
    const W = wikiRev({ ...restOf('a', 40), ...fieldsOf(7) }, [Z.id]); old.service.store().commit([W]); await old.service.publish(); await neo.service.pull(); await settle(neo)
    await expect(neo.service.restoreRevision({ root: WIKI_ROOT, revision: Z.id, expectedHeads: [W.id], confirmed: true })).rejects.toThrow(/already has this content/)
    const restored = await neo.service.restoreRevision({ root: WIKI_ROOT, revision: X.id, expectedHeads: [W.id], confirmed: true })
    expect(neo.service.store().graph.get(restored.restored).content).toEqual({ ...restOf('a'), ...fieldsOf(7) })
    await settle(neo)
    expect(neo.db()).toMatchObject({ ...restOf('a'), ...fieldsOf(2) })
})

test('a joining device of this version: equal synced keys match the single NAS head (no fork, whatever its own fields); different ones fork a genesis carrying that head\'s fields, and the bootstrap resolution applies without touching its fields', async t => {
    const dav = fixtureDav()
    const old = await device(t, dav, 'screen-j-old', screenDb(1)); old.service.enable({ workspaceId: 'screen-j' })
    const X = wikiRev({ ...restOf('a'), ...fieldsOf(1) }); old.service.store().commit([X]); await old.service.publish()
    const same = await device(t, dav, 'screen-j-same', screenDb(2)); same.service.enable({ workspaceId: 'screen-j' }); await same.service.pull()
    await same.service.snapshot(); expect(wikiHeads(same).map((x: any) => x.id)).toEqual([X.id])
    const join = await device(t, dav, 'screen-j-new', screenDb(3, restOf('b'))); join.service.enable({ workspaceId: 'screen-j' }); await join.service.pull()
    await join.service.snapshot()
    const genesis = wikiHeads(join).find((x: any) => x.id !== X.id)
    expect(genesis.parents).toEqual([]); expect(genesis.content).toEqual({ ...restOf('b'), ...fieldsOf(1) })
    const oldId = old.service.store().identity().deviceId
    expect((await join.service.bootstrap({ authorityDevice: oldId })).resolved).toBe(1)
    await settle(join)
    expect(join.db()).toMatchObject({ ...restOf('a'), ...fieldsOf(3), ...screenOf(3) })
    expect(join.service.store().graph.classify(WIKI_ROOT).state).toBe('live'); expect((await join.service.snapshot()).committed).toBeNull()
})
test('receipt-only message differences are state conflicts, not new conversation branches', async t => {
    const dav = fixtureDav(), left = await seedTablet(t, dav)
    const right = await device(t, dav, 'receipt-right', { characters: [], personas: [], modules: [], plugins: [], botPresets: [] })
    right.service.enable({ workspaceId: 'ws-fixture' }); await right.service.pull(); await settle(right)
    const receipts = new Map()
    for (const [d, eventId] of [[left, 'left-event'], [right, 'right-event']] as const) {
        const db = d.db(), receipt = { sourceMessageIds: ['m1'], eventIds: [eventId], changes: [], warnings: [], recordedAt: '2026-10-22T00:00:00Z' }
        db.characters[0].chats[0].message[0].risubardCanonicalReceipt = receipt; d.save(db); receipts.set(d, receipt)
        await d.service.snapshot(); await d.service.publish()
    }
    await left.service.pull(); await right.service.pull()
    const conflict = (await left.service.conflicts()).find((c: any) => c.type === 'chat')
    expect(conflict.sameMessages).toBe(true); expect(conflict.differs).toContain('state'); expect(conflict.differs).not.toContain('messages')
    expect(conflict.state).not.toBe('branches-preserved')
    const plan = await right.service.plan()
    expect(plan.chats ?? []).toHaveLength(0); expect(plan.pending.some((p: any) => p.reason === 'same-messages')).toBe(true)
    for (const d of [left, right]) {
        expect(d.db().characters[0].chats).toHaveLength(1)
        expect(d.db().characters[0].chats[0].message[0].risubardCanonicalReceipt).toEqual(receipts.get(d))
    }
    const edited = right.db(); edited.characters[0].chats[0].message[0].data += ' 실제 본문 변경'; right.save(edited)
    await right.service.snapshot(); await right.service.publish(); await left.service.pull()
    expect((await left.service.conflicts()).find((c: any) => c.type === 'chat')).toMatchObject({ sameMessages: false, differs: expect.arrayContaining(['messages']) })
})

test('same messages with two Wiki revisions do not create duplicate chats, expose no message content, and show Wiki counts after receipt', async t => {
    const dav = fixtureDav();
    const left = await seedTablet(t, dav); const right = await device(t, dav, 'wiki-right', { characters: [], personas: [], modules: [], plugins: [], botPresets: [] });
    right.service.enable({ workspaceId: 'ws-fixture' }); await right.service.pull(); await settle(right);
    for (const [d, text] of [[left, '왼쪽 기억'], [right, '오른쪽 기억']] as const) {
        await d.memory.saveMarkdownWikiTurn({ characterId: 'card', chatId: 'chat', sourceMessageIds: ['m1'], markdown: '## 사건\n\n' + text });
        await d.service.snapshot(); await d.service.publish();
    }
    await left.service.pull(); await right.service.pull();
    const conflict = (await left.service.conflicts()).find((c: any) => c.type === 'chat');
    expect(conflict.sameMessages).toBe(true); expect(conflict.differs).toContain('wiki'); expect(conflict.title).toContain('표본');
    expect(conflict.variants.every((v: any) => !('content' in v))).toBe(true);
    const overview = await right.service.overview(); expect(overview.peerApplied).toBe('unconfirmed'); expect(overview.chats[0].wikiFiles).toBeGreaterThan(0);
    const plan = await right.service.plan(); expect(plan.chats ?? []).toHaveLength(0); expect(plan.pending.some((p: any) => p.reason === 'same-messages')).toBe(true);
    expect(right.db().characters[0].chats).toHaveLength(1);
    const newcomer = await device(t, dav, 'wiki-newcomer', { characters: [], personas: [], modules: [], plugins: [], botPresets: [] });
    newcomer.service.enable({ workspaceId: 'ws-fixture' }); await newcomer.service.pull();
    const held = await settle(newcomer); expect(held.pending.some((p: any) => p.reason === 'same-messages')).toBe(true);
    const choice = (await newcomer.service.conflicts()).find((c: any) => c.type === 'chat');
    expect(choice.title).toContain('표본'); expect(choice.sameMessages).toBe(true);
    await newcomer.service.resolveConflict({ root: choice.root, keep: choice.variants[0].heads[0] }); await settle(newcomer);
    expect(newcomer.db().characters[0].chats).toHaveLength(1);
})


test('last applied timestamp requires saved data and finished memory, survives reopen, and is not changed by receiving', async t => {
    const dav = fixtureDav(); await seedTablet(t, dav)
    const phone = await device(t, dav, 'last-apply', { characters: [], personas: [], modules: [], plugins: [], botPresets: [] })
    phone.service.enable({ workspaceId: 'ws-fixture' })
    expect(phone.service.status().lastAppliedAt).toBeNull()
    await phone.service.pull(); expect(phone.service.status().lastAppliedAt).toBeNull()
    const plan = await phone.service.plan(), db = applyPlanToDb(phone.db(), plan)
    await phone.service.arm(plan.transaction, echoOf(plan, db))
    expect(phone.service.status().lastAppliedAt).toBeNull()
    phone.save(db); await phone.service.finish(plan.transaction, true)
    expect(phone.service.status().lastAppliedAt).toBe(clock)
    await phone.service.pull(); expect(phone.service.status().lastAppliedAt).toBe(clock)
    expect((await phone.service.finish(plan.transaction, true)).completedAt).toBe(clock)
    expect(phone.make().status().lastAppliedAt).toBe(clock)
})


test('a lost rollback response has a durable receipt and never clears a newer plan, including orphan journal cleanup', async t => {
    const dav = fixtureDav(); await seedTablet(t, dav)
    const phone = await device(t, dav, 'rollback-receipt', { characters: [], personas: [], modules: [], plugins: [], botPresets: [] })
    phone.service.enable({ workspaceId: 'ws-fixture' }); await phone.service.pull()
    const plan = await phone.service.plan(), before = JSON.stringify(phone.db())
    await phone.service.arm(plan.transaction, echoOf(plan, applyPlanToDb(structuredClone(phone.db()), plan)))
    // Capture the actual journal path through the fixture tree, not a second copy of production path construction.
    const journal = (await walk(join(phone.dataRoot, 'nas-sync'))).find(p => p.endsWith(plan.transaction + '.json') && !p.includes('recovery'))!
    expect(journal).toBeTruthy(); const journalBytes = await readFile(journal)
    expect((await phone.service.finish(plan.transaction, false)).state).toBe('rolled-back') // pretend this reply was lost
    await writeFile(journal, journalBytes) // crash after durable verdict but before journal cleanup
    const reopened = phone.make()
    expect(reopened.status().plan).toBeNull(); expect(existsSync(journal)).toBe(false)
    expect((await reopened.finish(plan.transaction, false)).state).toBe('rolled-back')
    expect(reopened.status().lastAppliedAt).toBeNull(); expect(JSON.stringify(phone.db())).toBe(before)
    const next = await reopened.plan()
    expect((await reopened.finish(plan.transaction, false)).state).toBe('rolled-back')
    expect(reopened.status().plan.transaction).toBe(next.transaction)
    await reopened.finish(next.transaction, false)
})


test('card-only upload publishes a downloaded card without hydrating its stub and keeps the preference after restart', async t => {
    const dav = fixtureDav()
    const input: any = { characters: [{ chaId: 'downloaded', name: 'Downloaded card', type: 'character', description: 'card prompt', chats: [{ id: 'not-started', name: 'Chat 1', _stub: true }] }] }
    const before = structuredClone(input)
    const sender = await device(t, dav, 'card-only', { characters: [] }, MASTER, { readDatabase: async () => structuredClone(input) })
    sender.service.enable({ workspaceId: 'card-only-ws' })
    await expect(sender.service.snapshot()).rejects.toMatchObject({ code: 'CHAT_NOT_HYDRATED' })
    await sender.service.setCardOnlyUpload({ characterId: 'downloaded', enabled: true })
    expect(sender.make().status().cardOnlyUploads).toEqual(['downloaded'])
    expect((await sender.service.overview()).chats[0].state).toBe('card-only')
    await sender.service.snapshot(); await sender.service.publish()
    expect(input).toEqual(before)
    expect(sender.service.store().graph.classify('play\nchat\nnot-started').state).toBe('absent')
    const receiver = await device(t, dav, 'card-only-receiver', { characters: [] })
    receiver.service.enable({ workspaceId: 'card-only-ws' }); await receiver.service.pull(); await settle(receiver)
    expect(receiver.db().characters[0]).toMatchObject({ chaId: 'downloaded', description: 'card prompt', chats: [] })
    // A different unresolved character remains an error, not a silently omitted conversation.
    input.characters.push({ chaId: 'other', chats: [{ id: 'other-chat', _stub: true }] })
    await expect(sender.service.snapshot()).rejects.toMatchObject({ code: 'CHAT_NOT_HYDRATED' })
    input.characters.pop()
    await sender.service.setCardOnlyUpload({ characterId: 'downloaded', enabled: false })
    await expect(sender.service.snapshot()).rejects.toMatchObject({ code: 'CHAT_NOT_HYDRATED' })
    input.characters[0].chats = [{ id: 'not-started', name: 'Chat 1', message: [{ role: 'user', data: 'Started playing' }] }]
    await sender.service.snapshot(); await sender.service.publish(); await receiver.service.pull(); await settle(receiver)
    expect(receiver.db().characters[0].chats[0].message[0].data).toBe('Started playing')
})

test('card-only updates preserve published chat membership, history and Wiki instead of emitting deletions', async t => {
    const dav = fixtureDav(), sender = await seedTablet(t, dav)
    const graph = sender.service.store().graph, key = 'play\nchat\nchat'
    const heads = [...graph.classify(key).liveHeads]
    const receiver = await device(t, dav, 'card-history-receiver', { characters: [] })
    receiver.service.enable({ workspaceId: 'ws-fixture' }); await receiver.service.pull(); await settle(receiver)
    const receivedChats = structuredClone(receiver.db().characters[0].chats)
    await sender.service.setCardOnlyUpload({ characterId: 'card', enabled: true })
    const edited = sender.db(); edited.characters[0].description = 'new card description'; edited.characters[0].chats = []
    sender.save(edited)
    await sender.service.snapshot(); await sender.service.publish()
    expect(graph.classify(key).liveHeads).toEqual(heads)
    expect(graph.classify(key).tombstoneHeads).toEqual([])
    const ck = 'library\ncharacter\ncard'
    expect(graph.get(graph.classify(ck).liveHeads[0]).content.chatIds).toContain('chat')
    await receiver.service.pull(); await settle(receiver)
    expect(receiver.db().characters[0].description).toBe('new card description')
    expect(receiver.db().characters[0].chats).toEqual(receivedChats)
    expect(Object.keys(graph.get(heads[0]).dependencies).some(k => k.startsWith('bard:'))).toBe(true)
})

test('upstream .84 automatic trash backup (trashTime copy with a fresh id-less empty chat, later an id, later no chats) is never published as an ordinary card and never blocks the snapshot; the in-place update of the original card still publishes', async t => {
    const dav = fixtureDav(), state: any = baseDb()
    // readDatabase hands the service exactly what the app holds, so a chat that has no id yet (upstream backupOf before any save) reaches it as-is.
    const sender = await device(t, dav, 'trash-backup-sender', structuredClone(state), MASTER, { readDatabase: async () => structuredClone(state) })
    sender.storage.kvSet('assets/icon.png', Buffer.from('icon-bytes'))
    sender.inlays.set('draw1', { metadata: { type: 'image', ext: 'png', name: '그림' }, data: Buffer.from('inlay-draw1-bytes') })
    sender.storage.kvSet('inlay_meta/draw1', Buffer.from(JSON.stringify({ createdAt: 100, updatedAt: 200, charId: 'card', chatId: 'chat' })))
    await sender.memory.saveMarkdownWikiTurn({ characterId: 'card', chatId: 'chat', sourceMessageIds: ['m1'], markdown: '## 사건\n\n위키' })
    sender.service.enable({ workspaceId: 'trash-backup-ws' })
    expect((await sender.service.snapshot()).committed).toMatchObject({ sequence: 1 }); expect((await sender.service.publish()).failed).toEqual([])
    const receiver = await device(t, dav, 'trash-backup-receiver', EMPTY_DB()); receiver.service.enable({ workspaceId: 'trash-backup-ws' }); await applyAll(receiver)
    expect(receiver.db().characters.map((c: any) => c.chaId)).toEqual(['card'])
    const graph = sender.service.store().graph, ck = 'library\ncharacter\ncard', chk = 'play\nchat\nchat'
    const chatHeads = graph.classify(chk).heads, chatDeps = Object.keys(graph.get(chatHeads[0]).dependencies)
    expect(chatDeps.some(k => k.startsWith('inlay:'))).toBe(true); expect(chatDeps.some(k => k.startsWith('bard:'))).toBe(true)
    // Exactly upstream backupOf's shape: the card without chats/chatFolders, a new id, the suffixed name, ONE empty chat that has no id yet, trashTime.
    const { chats: _chats, chatFolders: _folders, ...card } = state.characters[0]
    const backup: any = { ...structuredClone(card), chaId: 'backup-copy', name: `${card.name} (백업)`, chats: [{ message: [], note: '', name: 'Chat 1', localLore: [] }], chatFolders: [], chatPage: 0, trashTime: now() }
    state.characters.push(backup)
    state.characters[0].description = 'updated card prompt' // tryUpdateExistingCharacter replaces the original in place: an ordinary edit
    const rootsBefore = graph.rootKeys(), cardHeads = graph.classify(ck).heads
    const snap = await sender.service.snapshot()
    expect(snap.committed).toMatchObject({ tombstones: 0 }) // the card edit (and the chat's pin on its owner card) continue linearly; nothing else
    expect(graph.rootKeys()).toEqual(rootsBefore); expect(graph.rootKeys().filter(k => k.includes('backup-copy'))).toEqual([])
    expect(graph.get(graph.classify(ck).heads[0]).parents).toEqual(cardHeads)
    expect(graph.classify(chk).heads).toHaveLength(1); expect(graph.get(graph.classify(chk).heads[0]).parents).toEqual(chatHeads)
    expect(graph.classify(ck).tombstoneHeads).toEqual([]); expect(graph.classify(chk).tombstoneHeads).toEqual([])
    expect((await sender.service.publish()).failed).toEqual([]); await applyAll(receiver)
    expect(receiver.db().characters.map((c: any) => c.chaId)).toEqual(['card'])
    expect(receiver.db().characters[0].description).toBe('updated card prompt')
    // After an ordinary save the backup's chat carries an id; a card-only backup has no chats at all. Neither becomes a revision.
    backup.chats[0].id = 'backup-chat'
    expect((await sender.service.snapshot()).committed).toBeNull()
    backup.chats = []
    expect((await sender.service.snapshot()).committed).toBeNull()
    expect(graph.rootKeys().filter(k => k.includes('backup'))).toEqual([])
    expect(Object.keys(sender.service.state().lineage).filter(k => k.includes('backup'))).toEqual([])
    expect(sender.service.store().trash()).toEqual([])
    expect(receiver.db().characters.map((c: any) => c.chaId)).toEqual(['card'])
    // The REAL card-only upload setting on the trashed backup (the setting checks the card exists in the database) changes nothing:
    // a trashed card is excluded before the card-only rule, so neither its id-less chat, nor an id, nor an empty list makes a revision.
    const settled = { roots: graph.rootKeys(), lineage: structuredClone(sender.service.state().lineage), card: graph.classify(ck).heads, chat: graph.classify(chk).heads }
    backup.chats = [{ message: [], note: '', name: 'Chat 1', localLore: [] }]
    await sender.service.setCardOnlyUpload({ characterId: 'backup-copy', enabled: true })
    expect(sender.service.status().cardOnlyUploads).toEqual(['backup-copy']); expect(sender.make().status().cardOnlyUploads).toEqual(['backup-copy'])
    expect((await sender.service.snapshot()).committed).toBeNull()
    backup.chats[0].id = 'backup-chat'
    expect((await sender.service.snapshot()).committed).toBeNull()
    backup.chats = []
    expect((await sender.service.snapshot()).committed).toBeNull()
    expect(graph.rootKeys()).toEqual(settled.roots); expect(sender.service.state().lineage).toEqual(settled.lineage)
    expect(graph.classify(ck).heads).toEqual(settled.card); expect(graph.classify(chk).heads).toEqual(settled.chat); expect(sender.service.store().trash()).toEqual([])
    expect((await sender.service.publish()).failed).toEqual([]); expect(await applyAll(receiver)).toMatchObject({ empty: true })
    expect(receiver.db().characters.map((c: any) => c.chaId)).toEqual(['card']); expect(receiver.db().characters[0].description).toBe('updated card prompt')
    await assertNoSentinel(sender.dataRoot)
})

test('a previously published card trashed locally: no tombstone, lineage/heads/media kept; a peer edit waits as local-edit, untrash resumes the same ancestry, local absence rejoins the union', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await device(t, dav, 'trash-phone', EMPTY_DB()); phone.service.enable({ workspaceId: 'ws-fixture' }); await applyAll(phone)
    const graph = tablet.service.store().graph, ck = 'library\ncharacter\ncard', chk = 'play\nchat\nchat'
    const before = { card: graph.classify(ck).heads, chat: graph.classify(chk).heads, lineage: structuredClone(tablet.service.state().lineage), commits: tablet.service.store().state().commits.length }
    const chatDeps = Object.keys(graph.get(before.chat[0]).dependencies)
    expect(chatDeps.some(k => k.startsWith('inlay:'))).toBe(true); expect(chatDeps.some(k => k.startsWith('bard:'))).toBe(true); expect(chatDeps.some(k => k.startsWith('slot:'))).toBe(true)
    // The tablet user trashes the card (upstream sets trashTime; the chats stay inside the card).
    const trashedDb = tablet.db(); trashedDb.characters[0].trashTime = now(); tablet.save(trashedDb)
    expect((await tablet.service.snapshot()).committed).toBeNull()
    expect(graph.classify(ck).heads).toEqual(before.card); expect(graph.classify(chk).heads).toEqual(before.chat)
    expect(graph.classify(ck).state).toBe('live'); expect(graph.classify(chk).state).toBe('live')
    expect(tablet.service.state().lineage).toEqual(before.lineage); expect(tablet.service.store().trash()).toEqual([]); expect(tablet.service.store().state().commits).toHaveLength(before.commits)
    expect(Object.keys(graph.get(graph.classify(chk).heads[0]).dependencies)).toEqual(chatDeps)
    expect((await tablet.service.publish()).failed).toEqual([]); expect(await applyAll(phone)).toMatchObject({ empty: true })
    expect(phone.db().characters[0]).toMatchObject({ chaId: 'card', name: '표본' }); expect(phone.db().characters[0].trashTime).toBeUndefined()
    // The phone edits the card while it is trashed on the tablet: the uncompared local card is not overwritten; the root waits, unacknowledged.
    const edited = phone.db(); edited.characters[0].description = 'phone edit'; phone.save(edited)
    await phone.service.snapshot(); await phone.service.publish()
    await tablet.service.pull(); const waiting = await tablet.service.plan()
    expect(waiting.empty).toBe(true); expect(waiting.pending).toEqual(expect.arrayContaining([expect.objectContaining({ root: ck, reason: 'local-edit' })]))
    expect(tablet.db().characters[0].trashTime).toBe(now()); expect(tablet.db().characters[0].description).toBeUndefined(); expect(tablet.service.store().pendingApply()).toHaveLength(1)
    // Untrash: equal to the recorded base, so nothing new is published; the waiting peer edit now applies linearly.
    const restored = tablet.db(); delete restored.characters[0].trashTime; tablet.save(restored)
    expect((await tablet.service.snapshot()).committed).toBeNull()
    expect((await applyAll(tablet)).empty).not.toBe(true)
    expect(tablet.db().characters[0].description).toBe('phone edit'); expect(tablet.db().characters[0].trashTime).toBeUndefined(); expect(tablet.service.store().pendingApply()).toHaveLength(0)
    expect(graph.classify(ck).state).toBe('live'); expect(graph.get(graph.classify(ck).heads[0]).parents).toEqual(before.card)
    // The phone's card edit re-pinned the chat (a linear child of the old chat head); the tablet applied it, so its chat lineage sits there now.
    const appliedChat = graph.classify(chk).heads; expect(appliedChat).toHaveLength(1); expect(graph.get(appliedChat[0]).parents).toEqual(before.chat)
    // A local edit after untrash continues that same ancestry (no genesis root, no sibling) and reaches the phone.
    const again = tablet.db(); again.characters[0].chats[0].message.push({ role: 'user', data: '복구 후 이어 쓴 대화' }); tablet.save(again)
    expect((await tablet.service.snapshot()).committed).toMatchObject({ tombstones: 0 })
    const chatHeads = graph.classify(chk).heads; expect(chatHeads).toHaveLength(1); expect(graph.get(chatHeads[0]).parents).toEqual(appliedChat); expect(graph.isAncestor(before.chat[0], chatHeads[0])).toBe(true)
    expect((await tablet.service.publish()).failed).toEqual([]); await applyAll(phone)
    expect(phone.db().characters[0].chats[0].message).toHaveLength(2)
    // 2026-12-06 user decision: cards and chats are the union of every device.
    const deleted = tablet.db(); deleted.characters = []; tablet.save(deleted)
    expect((await tablet.service.snapshot()).committed).toBeNull(); expect(tablet.service.store().trash()).toEqual([])
    expect(graph.classify(ck).state).toBe('live'); expect(graph.classify(chk).state).toBe('live')
    expect((await tablet.service.publish()).failed).toEqual([]); await phone.service.pull(); const removal = await phone.service.plan()
    expect(removal.deletions ?? []).toEqual([]); expect(phone.db().characters[0].chats).toHaveLength(1)
    const rejoin = await settle(tablet)
    expect(rejoin.newCharacters.map((c: any) => c.chaId)).toEqual(['card']); expect(rejoin.chats.map((c: any) => c.chat.id)).toEqual(['chat'])
    await assertNoSentinel(tablet.dataRoot); await assertNoSentinel(phone.dataRoot)
})

test('a trashed backup never blocks the snapshot, but an active card with an unresolved stub still fails closed, leaving the input and lineage untouched', async t => {
    const dav = fixtureDav()
    const input: any = { characters: [
        { chaId: 'active', name: 'Active', type: 'character', chats: [{ id: 'started', name: 'Chat', message: [{ role: 'user', data: 'hi' }] }] },
        { chaId: 'backup', name: 'Active (백업)', type: 'character', trashTime: 5, chats: [{ message: [], note: '', name: 'Chat 1', localLore: [] }] },
    ] }
    const sender = await device(t, dav, 'trash-strict', { characters: [] }, MASTER, { readDatabase: async () => structuredClone(input) })
    sender.service.enable({ workspaceId: 'trash-strict-ws' })
    expect((await sender.service.snapshot()).committed).toMatchObject({ sequence: 1, tombstones: 0 })
    const lineage = structuredClone(sender.service.state().lineage), roots = sender.service.store().graph.rootKeys()
    expect(Object.keys(lineage)).toEqual(expect.arrayContaining(['library\ncharacter\nactive#active', 'play\nchat\nstarted#started']))
    expect(Object.keys(lineage).some(k => k.includes('backup'))).toBe(false); expect(roots.some(k => k.includes('backup'))).toBe(false)
    input.characters[0].chats.push({ id: 'not-started', name: 'Chat 2', _stub: true })
    const before = structuredClone(input)
    await expect(sender.service.snapshot()).rejects.toMatchObject({ code: 'CHAT_NOT_HYDRATED' })
    expect(input).toEqual(before)
    expect(sender.service.state().lineage).toEqual(lineage); expect(sender.service.store().graph.rootKeys()).toEqual(roots); expect(sender.service.state().pendingLineage).toBeNull()
})


for (const corrupted of [false, true]) test(`character order normalization ${corrupted ? 'rejects a different reorder' : 'finishes a saved legacy-client plan after restart'}`, async t => {
    const dav = fixtureDav(), sender = await seedTablet(t, dav)
    const source = sender.db(); source.characterOrder = ['card']; sender.save(source)
    await sender.service.snapshot(); await sender.service.publish()
    const receiver = await device(t, dav, 'order-normalization-' + corrupted, { characters: [{ chaId: 'local-card', name: 'Local', type: 'character', chats: [] }], characterOrder: ['local-card'] })
    receiver.service.enable({ workspaceId: 'ws-fixture' }); await receiver.service.pull()
    const plan = await receiver.service.plan(), db = applyPlanToDb(receiver.db(), plan)
    expect(plan.settings.characterOrder).toEqual(['card'])
    await receiver.service.arm(plan.transaction, echoOf(plan, db))
    // The real client's checkCharOrder appends retained local cards after arming.
    db.characterOrder = corrupted ? ['local-card', 'card'] : ['card', 'local-card']
    receiver.save(db)
    const reopened = receiver.make()
    if (corrupted) {
        await expect(reopened.finish(plan.transaction, true)).rejects.toThrow('Saved state does not match')
        expect(reopened.status().plan.phase).toBe('saving')
    } else {
        expect((await reopened.finish(plan.transaction, true)).state).toBe('applied')
        expect(reopened.status().plan).toBeNull()
        expect(receiver.db().characterOrder).toEqual(['card', 'local-card'])
        expect(receiver.db().characters.find((c: any) => c.chaId === 'local-card')).toBeTruthy()
    }
})


test('shared character order keeps folder metadata and array identity while removing stale IDs and appending retained cards', () => {
    const { checkCharacterOrder } = require('../../shared/play-set/characterOrder.ts')
    const folder = { name: 'Folder', color: 'blue', data: ['first', 'stale', 'trashed'] }
    const order: any[] = [folder, null, 'missing']
    const db = { characterOrder: order, characters: [{ chaId: 'first' }, { chaId: 'local' }, { chaId: '§temp' }, { chaId: '§playground' }, { chaId: 'trashed', trashTime: 1 }] }
    checkCharacterOrder(db)
    expect(db.characterOrder).toBe(order)
    expect(db.characterOrder).toEqual([{ name: 'Folder', color: 'blue', data: ['first'] }, 'local'])
    expect(db.characterOrder[0]).toBe(folder)
})

for (const recovery of [
    { name: 'untouched baseline rolls back without ACK', card: { chaId: 'synthetic-card', name: 'local-before' }, confirmed: false, outcome: 'rolled-back' },
    { name: 'missing field plus partial edit retains the gate', card: { chaId: 'synthetic-card', name: 'edited-after-arm' }, confirmed: false, outcome: 'partial' },
    { name: 'confirmed save with a missing field retains the gate', card: { chaId: 'synthetic-card', name: 'local-before' }, confirmed: true, outcome: 'mismatch' },
    { name: 'complete expected fields finish normally', card: { chaId: 'synthetic-card', name: 'local-before', desc: 'remote-expected' }, confirmed: false, outcome: 'applied' },
    { name: 'present wrong field retains the gate', card: { chaId: 'synthetic-card', name: 'local-before', desc: 'wrong-value' }, confirmed: false, outcome: 'partial' },
    { name: 'missing whole character retains the gate', card: null, confirmed: false, outcome: 'partial' },
]) test(`finish recovery with missing expected character fields: ${recovery.name}`, async t => {
    const { card, confirmed, outcome } = recovery
    const { atomicWriteJson } = require('./file-store.cjs')
    const { createManifest } = require('./transfer-sync/nas-sync-manifest.cjs')
    const { canonical } = require('../../shared/play-set/protocol.ts')
    const hash = (value: any) => sha(canonical(value, true))
    const dataRoot = await mkdtemp(join(tmpdir(), 'bard-finish-field-'))
    t.onTestFinished(() => rm(dataRoot, { recursive: true, force: true }))
    const db = { characters: card ? [{ ...card, chats: [] }] : [], modules: [], plugins: [] }, beforeDb = structuredClone(db)
    const fetch = () => { throw new Error('No network permitted') }
    const make = () => createNasSyncService({ dataRoot, readDatabase: async () => db, memory: {}, storage: {}, secrets: {}, protect: async (v: any) => v, fetch })
    make()
    const transaction = randomUUID(), root = join(dataRoot, 'nas-sync')
    const baseline = { chaId: 'synthetic-card', name: 'local-before' }, expected = { ...baseline, desc: 'remote-expected' }
    const journal = { transaction, workspaceId: 'synthetic-only', phase: 'saving', chats: [], settings: {}, characters: [{ chaId: baseline.chaId, fields: expected }], newCharacters: [], modules: [], plugins: [], deletions: [], pluginEnabled: null,
        baseline: { chats: [], settings: {}, characters: [hash(baseline)], modules: [], plugins: [], deletions: [] },
        expected: { chats: [], settings: {}, characters: [{ chaId: baseline.chaId, fields: Object.keys(expected), hash: hash(expected) }], modules: [], plugins: [], pluginEnabled: null, deletions: [], keptDeletions: [] },
        media: [], workspaces: [], progress: { workspaces: {}, acked: [] }, lineage: {}, branches: {}, appliedRoots: [], commits: [], pending: [] }
    atomicWriteJson(root, `apply/${transaction}.json`, journal)
    createManifest({ root, name: 'service.json' }).transact((s: any) => { s.plan = { transaction, phase: 'saving', workspaceId: 'synthetic-only' } })
    const service = make(), manifestFile = join(root, 'service.json'), beforeManifest = await readFile(manifestFile)
    if (outcome === 'partial') await expect(service.finish(transaction, confirmed)).rejects.toMatchObject({ code: 'NAS_SYNC_PARTIAL' })
    else if (outcome === 'mismatch') await expect(service.finish(transaction, confirmed)).rejects.toThrow('Saved state does not match')
    else expect((await service.finish(transaction, confirmed)).state).toBe(outcome)
    const state = JSON.parse(await readFile(manifestFile, 'utf8'))
    expect(db).toEqual(beforeDb)
    expect(state.retained).toEqual([])
    expect(state.applied).toHaveLength(outcome === 'applied' ? 1 : 0)
    if (outcome === 'partial' || outcome === 'mismatch') {
        expect(await readFile(manifestFile)).toEqual(beforeManifest)
        expect(state.plan.transaction).toBe(transaction)
        expect(JSON.parse(await readFile(join(root, `apply/${transaction}.json`), 'utf8'))).toEqual(journal)
        expect(() => service.assertWrite({ path: '/api/write', headers: {} })).toThrow(expect.objectContaining({ code: 'NAS_SYNC_BUSY' }))
    } else {
        expect(state.plan).toBeNull()
        expect(state.rolledBack ?? []).toHaveLength(outcome === 'rolled-back' ? 1 : 0)
        expect(existsSync(join(root, `apply/${transaction}.json`))).toBe(false)
        expect(() => service.assertWrite({ path: '/api/write', headers: {} })).not.toThrow()
    }
})

/** A durable synthetic saving journal: classification must not rewrite the journal or acknowledge anything. */
async function partialDetailFixture(t: any, options: { other?: string; order?: 'valid' | 'corrupt'; deletion?: boolean; confirmed?: boolean; both?: boolean; newCharacter?: boolean } = {}) {
    const { atomicWriteJson } = require('./file-store.cjs')
    const { createManifest } = require('./transfer-sync/nas-sync-manifest.cjs')
    const { canonical } = require('../../shared/play-set/protocol.ts')
    const hash = (value: any) => sha(canonical(value, true))
    const dataRoot = await mkdtemp(join(tmpdir(), 'bard-partial-detail-'))
    t.onTestFinished(() => rm(dataRoot, { recursive: true, force: true }))
    const oldChat = { id: 'chat', name: 'Before chat', message: [] }, newChat = { ...oldChat, note: 'EXPECTED-CHAT-NOT-IN-DETAIL' }
    const oldCard = { chaId: 'card', name: 'Before card' }, newCard = { ...oldCard, desc: 'EXPECTED-CARD-NOT-IN-DETAIL' }
    const oldModule = { id: 'module', name: 'Before module' }, newModule = { ...oldModule, name: 'EXPECTED-MODULE-NOT-IN-DETAIL' }
    const oldPlugin = { name: 'plugin', script: 'before', enabled: true }, newPlugin = { ...oldPlugin, script: 'EXPECTED-PLUGIN-NOT-IN-DETAIL' }
    const db: any = { maxContext: 2, characters: [{ ...oldCard, chats: [oldChat] }], modules: [oldModule], plugins: [oldPlugin] }
    if (options.other === 'character') db.characters[0].name = 'LOCAL-EDIT-NOT-IN-DETAIL'
    if (options.other === 'missing-character') db.characters = []
    if (options.other === 'pluginEnabled') db.plugins[0].enabled = false
    const transaction = randomUUID(), root = join(dataRoot, 'nas-sync')
    const settings: any = { maxContext: 2 }, baselineSettings: any = { maxContext: hash(options.both ? 2 : 1) }, expectedSettings: any = { maxContext: hash(2) }
    if (options.both) { Object.assign(newModule, oldModule); settings.temperature = 2; baselineSettings.temperature = hash(1); expectedSettings.temperature = hash(2); db.temperature = 2 }
    if (options.order) {
        settings.characterOrder = ['card']; baselineSettings.characterOrder = hash(['local']); expectedSettings.characterOrder = hash(['card'])
        db.characters.push({ chaId: 'local', name: 'Retained local', chats: [] })
        db.characterOrder = options.order === 'valid' ? ['card', 'local'] : ['local', 'card']
    }
    const deletions = options.deletion ? [{ kind: 'module', id: 'obsolete' }] : []
    if (options.deletion) db.modules.push({ id: 'obsolete', name: 'Must not delete after unknown edits' })
    const journal: any = { transaction, workspaceId: 'synthetic-only', phase: 'saving', chats: [{ characterId: 'card', chat: newChat }], settings,
        characters: [{ chaId: 'card', fields: newCard, chatIds: ['chat'] }], newCharacters: [], modules: [newModule], plugins: [newPlugin], deletions, pluginEnabled: { plugin: true },
        baseline: { chats: [hash(oldChat)], settings: baselineSettings, characters: [hash(oldCard)], modules: [hash(oldModule)], plugins: [hash(oldPlugin)], deletions: deletions.map(() => true) },
        expected: { chats: [{ characterId: 'card', chatId: 'chat', fields: Object.keys(newChat), hash: hash(newChat) }], settings: expectedSettings,
            characters: [{ chaId: 'card', fields: Object.keys(newCard), hash: hash(newCard) }], modules: [{ id: 'module', hash: hash(newModule) }], plugins: [{ name: 'plugin', hash: hash(newPlugin) }], pluginEnabled: hash({ plugin: true }), deletions, keptDeletions: [] },
        media: [], workspaces: [], progress: { workspaces: {}, acked: [] }, lineage: {}, branches: {}, appliedRoots: [], commits: [], pending: [] }
    if (options.newCharacter) { db.characters = []; journal.characters = []; journal.newCharacters = [{ ...newCard, chats: [] }]; journal.baseline.characters = [null]; journal.chats = []; journal.expected.chats = []; journal.baseline.chats = [] }
    const make = () => createNasSyncService({ dataRoot, readDatabase: async () => db, memory: {}, storage: {}, secrets: {}, protect: async (v: any) => v, fetch: () => { throw new Error('No network permitted') } })
    make(); atomicWriteJson(root, `apply/${transaction}.json`, journal)
    createManifest({ root, name: 'service.json' }).transact((s: any) => { s.plan = { transaction, phase: 'saving', workspaceId: 'synthetic-only' } })
    const service = make(), manifestFile = join(root, 'service.json'), planFile = join(root, `apply/${transaction}.json`)
    const before = { manifest: await readFile(manifestFile), plan: await readFile(planFile), db: structuredClone(db) }
    const failure = () => service.finish(transaction, options.confirmed === true).then(() => { throw new Error('Expected retained partial') }, (error: any) => error)
    const preserved = async () => { expect(await readFile(manifestFile)).toEqual(before.manifest); expect(await readFile(planFile)).toEqual(before.plan); expect(db).toEqual(before.db); expect(service.state().applied).toEqual([]); expect(service.state().retained).toEqual([]); expect(() => service.assertWrite({ path: '/api/write', headers: {} })).toThrow(expect.objectContaining({ code: 'NAS_SYNC_BUSY' })) }
    return { service, transaction, failure, preserved, hash, journal, db }
}

test('partial classification returns exact expected/before units with hashes, missing-field guards, and no journal or ACK changes', async t => {
    const f = await partialDetailFixture(t), error = await f.failure()
    expect(error.code).toBe('NAS_SYNC_PARTIAL')
    expect(error.detail).toMatchObject({ resumable: true })
    const unit = (kind: string) => error.detail.units.find((u: any) => u.kind === kind)
    expect(unit('setting')).toMatchObject({ id: 'maxContext', key: 'maxContext', state: 'expected', expectedHash: f.hash(2), beforeHash: f.hash(1) })
    expect(unit('character')).toMatchObject({ id: 'card', state: 'before', expectedHash: f.journal.expected.characters[0].hash, beforeHash: f.journal.baseline.characters[0], fields: ['chaId', 'name', 'desc'] })
    expect(unit('chat')).toMatchObject({ id: 'chat', characterId: 'card', state: 'before', expectedHash: f.journal.expected.chats[0].hash, beforeHash: f.journal.baseline.chats[0], fields: ['id', 'name', 'message', 'note'] })
    expect(unit('module')).toMatchObject({ id: 'module', state: 'before' })
    expect(unit('plugin')).toMatchObject({ id: 'plugin', state: 'before' })
    expect(unit('pluginEnabled')).toMatchObject({ state: 'expected', expectedHash: f.hash({ plugin: true }), beforeHash: null })
    expect(JSON.stringify(error.detail)).not.toContain('NOT-IN-DETAIL')
    await f.preserved()
})

for (const other of ['character', 'missing-character', 'pluginEnabled']) test(`partial classification blocks other state: ${other}`, async t => {
    const f = await partialDetailFixture(t, { other }), error = await f.failure()
    expect(error.detail.resumable).toBe(false)
    expect(error.detail.units.some((u: any) => u.state === 'other')).toBe(true)
    if (other === 'pluginEnabled') expect(error.detail.units.find((u: any) => u.kind === 'pluginEnabled')).toMatchObject({ state: 'other', beforeHash: null })
    await f.preserved()
})

for (const order of ['valid', 'corrupt'] as const) test(`partial classification preserves existing characterOrder normalization: ${order}`, async t => {
    const f = await partialDetailFixture(t, { order }), error = await f.failure()
    expect(error.detail.units.find((u: any) => u.kind === 'setting' && u.key === 'characterOrder')).toMatchObject({ state: order === 'valid' ? 'expected' : 'other' })
    expect(error.detail.resumable).toBe(order === 'valid')
    await f.preserved()
})

test('before deletion is classified but cannot automatically resume because existence baseline cannot prove its content is untouched', async t => {
    const f = await partialDetailFixture(t, { deletion: true }), error = await f.failure()
    expect(error.detail.units.find((u: any) => u.kind === 'deletion')).toMatchObject({ id: 'obsolete', key: 'module', state: 'before', expectedHash: f.hash(false), beforeHash: f.hash(true) })
    expect(error.detail.resumable).toBe(false)
    await f.preserved()
})

test('confirmed mismatch keeps its existing error and read-only detail; HTTP finish forwards the same detail', async t => {
    const f = await partialDetailFixture(t, { confirmed: true }), error = await f.failure()
    expect(error.message).toBe('Saved state does not match the prepared sync apply; recovery retained')
    expect(error.code).toBeUndefined()
    expect(error.detail.resumable).toBe(true)
    const routes = new Map<string, any>(), app = { get: (p: string, h: any) => routes.set(p, h), post: (p: string, h: any) => routes.set(p, h) }
    f.service.registerRoutes(app, { auth: async () => true, activeSession: () => true })
    let status = 0, body: any
    const response = { headersSent: false, status: (n: number) => { status = n; return response }, json: (v: any) => { body = v } }
    await routes.get('/api/nas-sync/finish')({ body: { transaction: f.transaction } }, response)
    expect(status).toBe(400); expect(body.code).toBe('NAS_SYNC_PARTIAL'); expect(body.detail).toEqual(error.detail)
    await f.preserved()
})


test('classification calls an unchanged both-before-and-expected unit expected, never before', async t => {
    const f = await partialDetailFixture(t, { both: true }), error = await f.failure()
    for (const kind of ['setting', 'module']) {
        const unit = error.detail.units.find((u: any) => u.kind === kind)
        expect(unit.state).toBe('expected'); expect(unit.beforeHash).toBe(unit.expectedHash)
    }
    expect(error.detail.resumable).toBe(true)
    await f.preserved()
})

test('classification recognizes a new character that is still absent as before while preserving the missing entity', async t => {
    const f = await partialDetailFixture(t, { newCharacter: true }), error = await f.failure()
    expect(error.detail.units.find((u: any) => u.kind === 'character')).toMatchObject({ id: 'card', state: 'before', beforeHash: null, expectedHash: f.journal.expected.characters[0].hash })
    expect(error.detail.resumable).toBe(true)
    await f.preserved()
})


test('partial classification exposes the current whole-entity fingerprint for expected, before and third-party values', async t => {
    const f = await partialDetailFixture(t, { other: 'character' }), error = await f.failure()
    const unit = (kind: string) => error.detail.units.find((u: any) => u.kind === kind)
    expect(unit('setting')).toMatchObject({ state: 'expected', currentHash: f.hash(f.db.maxContext) })
    const { chats: _chats, ...characterMetadata } = f.db.characters[0]
    expect(unit('character')).toMatchObject({ state: 'other', currentHash: f.hash(characterMetadata) })
    expect(unit('chat')).toMatchObject({ state: 'before', currentHash: f.hash(f.db.characters[0].chats[0]) })
    expect(unit('module')).toMatchObject({ state: 'before', currentHash: f.hash(f.db.modules[0]) })
    expect(unit('plugin')).toMatchObject({ state: 'before', currentHash: f.hash(f.db.plugins[0]) })
    expect(unit('pluginEnabled')).toMatchObject({ state: 'expected', currentHash: f.hash({ plugin: true }) })
    expect(error.detail.resumable).toBe(false)
    await f.preserved()
})

// Windows limits ordinary paths to 260 characters. Node's fs handles longer ones, but fs.mkdtemp and fs.openAsBlob do not
// (output/risubard-weekly-20261028/openblob-path-probe-result.json, claude-longpath-report.md). A data root that long must
// still snapshot (snapshot- work dir, Wiki/slot/inlay/asset staging) and plan (plan-check- work dir), and no namespaced
// path may be persisted anywhere.
test('NAS snapshot and plan-check under a data root longer than 260 characters carry Wiki, slot, inlay and asset bytes and persist no namespaced path', async t => {
    const dav = fixtureDav()
    const tablet = await device(t, dav, 'long-tablet', baseDb(), MASTER, { longRoot: true })
    expect(tablet.dataRoot.length).toBeGreaterThan(260)
    const iconBytes = Buffer.from('icon-bytes-long'), inlayBytes = Buffer.from('inlay-draw1-bytes-long')
    tablet.storage.kvSet('assets/icon.png', iconBytes)
    tablet.inlays.set('draw1', { metadata: { type: 'image', ext: 'png', name: '그림' }, data: inlayBytes })
    tablet.storage.kvSet('inlay_meta/draw1', Buffer.from(JSON.stringify({ createdAt: 100, updatedAt: 200, charId: 'card', chatId: 'chat' })))
    await tablet.memory.saveMarkdownWikiTurn({ characterId: 'card', chatId: 'chat', sourceMessageIds: ['m1'], markdown: '## 사건\n\n장경로 위키' })
    const slotChat = { id: 'chat', name: '슬롯', note: '', localLore: [], scriptstate: { day: 3 }, message: [{ role: 'char', data: '슬롯 전용 {{inlay::slot-only}}' }] }
    tablet.inlays.set('slot-only', { metadata: { type: 'image', ext: 'png' }, data: Buffer.from('slot-only-bytes') })
    await createMemorySaveSlot({ userDataDirectory: tablet.dataRoot, characterId: 'card', sourceChatId: 'chat', saveId: 'slot', sourceChatName: '슬롯', turnCount: 1, chatBytes: encodeMemorySaveChat(slotChat as any) })
    tablet.service.enable({ workspaceId: 'ws-long' })
    expect((await tablet.service.snapshot()).committed).toMatchObject({ sequence: 1, tombstones: 0 })
    const s = tablet.service.store(), graph = s.graph, chk = 'play\nchat\nchat'
    const headDeps = (key: string) => graph.get(graph.classify(key).heads[0]).dependencies, chatDeps = headDeps(chk)
    const assetOwner = graph.rootKeys().find((key: string) => 'asset:assets/icon.png' in headDeps(key)) // the card (or persona) root that pins the icon
    expect(assetOwner, 'asset:assets/icon.png root').toBeTruthy()
    const deps = { ...headDeps(assetOwner), ...chatDeps }
    for (const prefix of ['inlay:', 'bard:', 'slot:']) expect(Object.keys(chatDeps).some(k => k.startsWith(prefix)), prefix).toBe(true)
    // Material dependencies are content-addressed blobs; `pin:`/`envelope:` dependencies name revisions and secret identities instead.
    for (const [k, h] of Object.entries(deps)) if (/^(?:asset|inlay|inlay-metadata|bard|slot):/.test(k)) { expect(s.hasBlob(h), k).toBe(true); expect(sha(await readFile(s.blobFile(h)))).toBe(h) }
    expect(await readFile(s.blobFile(deps['asset:assets/icon.png']))).toEqual(iconBytes)
    expect(await readFile(s.blobFile(deps['inlay:draw1']))).toEqual(inlayBytes)
    const leftovers = async () => (await readdir(join(tablet.dataRoot, 'nas-sync'))).filter(n => n.startsWith('snapshot-') || n.startsWith('plan-check-'))
    const namespaced = async () => { const hits: string[] = []; for (const f of await walk(join(tablet.dataRoot, 'nas-sync'))) if ((await readFile(f)).toString('latin1').includes('\\\\?\\')) hits.push(f); return hits }
    expect(await leftovers()).toEqual([]); expect(await namespaced()).toEqual([])
    expect((await tablet.service.publish()).failed).toEqual([])
    const phone = await device(t, dav, 'long-phone', EMPTY_DB()); phone.service.enable({ workspaceId: 'ws-long' })
    expect((await applyAll(phone)).empty).not.toBe(true)
    expect(phone.db().characters.map((c: any) => c.chaId)).toEqual(['card'])
    expect(phone.inlays.get('draw1')?.data).toEqual(inlayBytes)
    expect(Buffer.from(phone.storage.kvGet('assets/icon.png'))).toEqual(iconBytes)
    // Plan-check at the long root: the phone publishes a chat edit; the tablet edits the same chat without snapshotting, so plan() must
    // compare the local chat (plan-check- work dir, Wiki material) and keep it as an unacknowledged local edit.
    const edited = phone.db(); edited.characters[0].chats[0].message.push({ role: 'user', data: '폰에서 이어 쓴 대화' }); phone.save(edited)
    expect((await phone.service.snapshot()).committed).toMatchObject({ tombstones: 0 }); expect((await phone.service.publish()).failed).toEqual([])
    const local = tablet.db(); local.characters[0].chats[0].message.push({ role: 'user', data: '태블릿에서 이어 쓴 대화' }); tablet.save(local)
    await tablet.service.pull(); const plan = await tablet.service.plan()
    expect(plan.empty).toBe(true); expect(plan.pending).toEqual(expect.arrayContaining([expect.objectContaining({ root: chk, reason: 'local-edit' })]))
    expect(tablet.db().characters[0].chats[0].message.at(-1).data).toBe('태블릿에서 이어 쓴 대화')
    expect(await leftovers()).toEqual([]); expect(await namespaced()).toEqual([])
    await assertNoSentinel(tablet.dataRoot); await assertNoSentinel(phone.dataRoot)
})

test('the trash lists the newest three deletions by name and refuses to restore an older one, even after a newer one was restored', async t => {
    const card = (n: number) => ({ chaId: `card${n}`, type: 'character', name: `캐릭터${n}`, chatPage: 0, chats: [{ id: `chat${n}`, name: `대화${n}`, note: '', localLore: [], scriptstate: {}, message: [{ role: 'char', data: `본문${n}` }] }] })
    const d = await device(t, fixtureDav(), 'trash-cap', baseDb({ characters: [1, 2, 3, 4].map(card) }))
    d.service.enable({ workspaceId: 'ws-trash' }); await d.service.snapshot()
    // The character renamed before its deletion is listed under its last name.
    clock += 1000; const renamed = d.db(); renamed.characters[3].name = '새이름4'; d.save(renamed); await d.service.snapshot()
    for (const n of [1, 2, 3, 4]) { clock += 1000; const db = d.db(); db.characters = db.characters.filter((c: any) => c.chaId !== `card${n}`); d.save(db); legacyDelete(d, [`library\ncharacter\ncard${n}`]) }
    const store = d.service.store(), all = Object.keys(store.state().trash)
    const listed = store.trash().map((x: any) => x.root).sort()
    expect(listed).toEqual(['card2', 'card3', 'card4', 'chat2', 'chat3', 'chat4'])
    // Titles come from the last live state; a chat shows its character's current name, not an older one.
    expect((await d.service.trashList()).map((x: any) => x.title)).toEqual(expect.arrayContaining(['새이름4', '새이름4 · 대화4', '캐릭터2 · 대화2', '캐릭터3']))
    const oldest = all.find(id => store.graph.get(id).root === 'card1')!
    await expect(d.service.restoreTrash({ id: oldest })).rejects.toThrow(/no longer in the trash/)
    const newest = store.trash().find((x: any) => x.root === 'card4')!
    await d.service.restoreTrash({ id: newest.id })
    expect(d.service.store().trash().map((x: any) => x.root)).not.toContain('card1')
    await expect(d.service.restoreTrash({ id: oldest })).rejects.toThrow(/no longer in the trash/)
})

test('a chat deleted in the same snapshot as its character rename is listed under the new character name', async t => {
    const card = { chaId: 'card5', type: 'character', name: '옛이름', chatPage: 0, chats: [{ id: 'chat5', name: '대화5', note: '', localLore: [], scriptstate: {}, message: [{ role: 'char', data: '본문' }] }, { id: 'chat6', name: '대화6', note: '', localLore: [], scriptstate: {}, message: [{ role: 'char', data: '본문6' }] }] }
    const d = await device(t, fixtureDav(), 'trash-rename', baseDb({ characters: [card] }))
    d.service.enable({ workspaceId: 'ws-trash-rename' }); await d.service.snapshot()
    clock += 1000; const db = d.db(); db.characters[0].name = '새이름'; db.characters[0].chats = db.characters[0].chats.filter((c: any) => c.id !== 'chat5'); d.save(db)
    const graph = d.service.store().graph, old = graph.get(graph.classify('library\ncharacter\ncard5').liveHeads[0])
    const renamed = makeRevision({ domain: 'library', type: 'character', root: 'card5', parents: [old.id], content: { ...old.content, name: '새이름' }, dependencies: old.dependencies })
    legacyDelete(d, ['play\nchat\nchat5'], [renamed])
    expect((await d.service.trashList()).map((x: any) => x.title)).toEqual(['새이름 · 대화5'])
})

// Revision metadata (name/chatIds) behind trash, conflict and overview titles is read on the shared reader thread, verified, cached by id.
const readerCard = (chaId: string, name: string, chats: string[]) => ({ chaId, type: 'character', name, chatPage: 0, chats: chats.map(id => ({ id, name: `대화-${id}`, note: '', localLore: [], scriptstate: {}, message: [{ role: 'char', data: `본문-${id}` }] })) })
const dropChat = async (d: any, id: string) => { clock += 1000; const db = d.db(); db.characters[0].chats = db.characters[0].chats.filter((c: any) => c.id !== id); d.save(db); legacyDelete(d, [`play\nchat\n${id}`]) }
const renameCard = async (d: any, name: string) => { clock += 1000; const db = d.db(); db.characters[0].name = name; d.save(db); await d.service.snapshot() }
const titles = async (d: any) => (await d.service.trashList()).map((x: any) => x.title).sort()

test('trash titles are read once on the shared reader thread: concurrent cold calls share one read, a repeat reads nothing, a new revision reads only itself', async t => {
    const reads: { ids: string[]; thread: number }[] = []
    const d = await device(t, fixtureDav(), 'trash-reader', baseDb({ characters: [readerCard('card7', '이름0', ['r1', 'r2', 'r3'])] }), MASTER, { hooks: { beforeMetaRead: ({ ids, worker }: any) => { reads.push({ ids, thread: worker.threadId }) } } })
    d.service.enable({ workspaceId: 'ws-trash-reader' }); await d.service.snapshot()
    for (let n = 1; n <= 5; n++) await renameCard(d, `이름${n}`)
    for (const id of ['r1', 'r2', 'r3']) await dropChat(d, id)
    const expected = ['이름5 · 대화-r1', '이름5 · 대화-r2', '이름5 · 대화-r3']
    const [a, b, c] = await Promise.all([d.service.trashList(), d.service.trashList(), d.service.conflicts()])
    expect(a.map((x: any) => x.title).sort()).toEqual(expected); expect(b).toEqual(a); expect(c).toEqual([])
    const read = reads.flatMap(r => r.ids)
    expect(new Set(read).size).toBe(read.length) // concurrent cold callers never read the same revision twice
    expect(reads.length).toBeGreaterThan(0); expect(reads.every(r => r.thread > 0 && r.thread !== mainThreadId)).toBe(true)
    const characters = d.service.store().graph.revisions().filter((r: any) => r.type === 'character').map((r: any) => r.id)
    expect(characters.every((id: string) => read.includes(id))).toBe(true)
    reads.length = 0
    expect(await d.service.trashList()).toEqual(a); expect(reads).toEqual([]) // a repeat reads nothing
    await renameCard(d, '새이름')
    expect(await titles(d)).toEqual(expected.map(x => x.replace('이름5', '새이름')))
    expect(reads.flatMap(r => r.ids)).toEqual(d.service.store().graph.classify('library\ncharacter\ncard7').liveHeads) // only the new revision
})

test('a damaged or substituted stored revision fails the listing on the reader thread, is never cached, and lists again once restored', async t => {
    const d = await device(t, fixtureDav(), 'trash-damage', baseDb({ characters: [readerCard('card8', 'Alpha', ['d1'])] }))
    d.service.enable({ workspaceId: 'ws-trash-damage' }); await d.service.snapshot()
    await renameCard(d, 'Beta'); await dropChat(d, 'd1')
    const [first, second] = d.service.store().graph.revisions().filter((r: any) => r.type === 'character').map((r: any) => r.id)
    const root = join(d.dataRoot, 'nas-sync'), headerFile = (id: string) => join(root, 'revisions', `${id}.json`)
    const hash = JSON.parse(await readFile(headerFile(first), 'utf8')).contentHash, blob = join(root, 'blobs', hash.slice(0, 2), hash), original = await readFile(blob)
    await writeFile(blob, original.toString('utf8').replace('Alpha', 'Alphb'))
    await expect(d.service.trashList()).rejects.toThrow(/Revision hash mismatch/)
    await expect(d.service.trashList()).rejects.toThrow(/Revision hash mismatch/) // the failure was not cached as a value
    await writeFile(blob, original)
    expect(await titles(d)).toEqual(['Beta · 대화-d1'])
    // Another valid revision placed at a requested path decodes cleanly but is not the requested id (fresh service: cold cache; its store
    // is opened first because opening checks every header path).
    const fresh = d.make(); fresh.store()
    const saved = await readFile(headerFile(first))
    await writeFile(headerFile(first), await readFile(headerFile(second)))
    await expect(fresh.trashList()).rejects.toThrow(/Revision hash mismatch/)
    await writeFile(headerFile(first), saved)
    expect(await titles({ service: fresh })).toEqual(['Beta · 대화-d1'])
})

test('a reader thread that stops mid-read fails only that read and the next call starts a new one; a rename landing during a read is listed by its new name', async t => {
    const threads: number[] = []
    let stop = false, gate: Promise<void> | null = null, parked: (() => void) | null = null
    const hooks = { beforeMetaRead: async ({ worker }: any) => { threads.push(worker.threadId); if (stop) { stop = false; await worker.terminate() } if (gate) { parked?.(); await gate } } }
    const d = await device(t, fixtureDav(), 'trash-thread', baseDb({ characters: [readerCard('card9', 'Gamma', ['g1'])] }), MASTER, { hooks })
    d.service.enable({ workspaceId: 'ws-trash-thread' }); await d.service.snapshot(); await dropChat(d, 'g1')
    stop = true
    await expect(d.service.trashList()).rejects.toThrow(/reader thread stopped/)
    expect(await titles(d)).toEqual(['Gamma · 대화-g1'])
    expect(threads.at(-1)).not.toBe(threads[0]) // a new thread, no main-thread fallback
    // Race: the read of the first rename is parked; a second rename commits meanwhile; the listing reads that head too and shows it.
    await renameCard(d, 'Delta1')
    let release!: () => void; gate = new Promise<void>(resolve => { release = resolve })
    const entered = new Promise<void>(resolve => { parked = resolve })
    const listing = titles(d); await entered
    await renameCard(d, 'Delta2')
    gate = null; release()
    expect(await listing).toEqual(['Delta2 · 대화-g1'])
    expect(await d.service.trashList()).toHaveLength(1)
})

// Records whether the service left a reader thread referenced (Node's ref/unref is a flag); the own-property overrides on the shared
// thread are removed when the test ends.
const watchRef = (t: any, worker: any, refd: Map<any, boolean>) => {
    if (refd.has(worker)) return
    refd.set(worker, false) // the service unrefs a thread when it is created and after every settled read
    for (const [name, on] of [['ref', true], ['unref', false]] as const) { const call = worker[name].bind(worker); worker[name] = () => { refd.set(worker, on); call() } }
    t.onTestFinished(() => { delete worker.ref; delete worker.unref; delete worker.postMessage })
}

test('a request the reader thread cannot be sent rejects only that read and leaves the thread unreferenced; the next request reads on it', async t => {
    const workers: any[] = [], refd = new Map<any, boolean>()
    let fail = false
    const hooks = { beforeMetaRead: ({ worker }: any) => {
        workers.push(worker); watchRef(t, worker, refd)
        if (fail) { fail = false; worker.postMessage = () => { delete worker.postMessage; throw new Error('post failed') } }
    } }
    const d = await device(t, fixtureDav(), 'trash-post', baseDb({ characters: [readerCard('card10', 'Eta', ['p1'])] }), MASTER, { hooks })
    d.service.enable({ workspaceId: 'ws-trash-post' }); await d.service.snapshot(); await dropChat(d, 'p1')
    for (let n = 0; n < 5; n++) {
        fail = true
        await expect(d.service.trashList()).rejects.toThrow(/post failed/)
        expect(refd.get(workers.at(-1))).toBe(false)
    }
    expect(await titles(d)).toEqual(['Eta · 대화-p1'])
    expect(new Set(workers).size).toBe(1); expect(refd.get(workers[0])).toBe(false)
})

test('a reader thread stopped right after a read was sent rejects that read and its concurrent waiter without a second batch, five times; then a new thread reads', async t => {
    const workers: any[] = [], cuts: any[] = [], refd = new Map<any, boolean>()
    let cut = false
    const hooks = { beforeMetaRead: ({ worker }: any) => {
        workers.push(worker); watchRef(t, worker, refd)
        if (cut) { cuts.push(worker); const post = worker.postMessage.bind(worker); worker.postMessage = (m: any) => { delete worker.postMessage; post(m); void worker.terminate() } }
    } }
    const d = await device(t, fixtureDav(), 'trash-cut', baseDb({ characters: [readerCard('card11', 'Theta', ['c1'])] }), MASTER, { hooks })
    d.service.enable({ workspaceId: 'ws-trash-cut' }); await d.service.snapshot(); await dropChat(d, 'c1')
    cut = true
    for (let n = 0; n < 5; n++) {
        const batches = workers.length
        const results = await Promise.allSettled([d.service.trashList(), d.service.trashList()])
        expect(results.map(r => r.status)).toEqual(['rejected', 'rejected'])
        for (const r of results) expect(String((r as PromiseRejectedResult).reason)).toMatch(/reader thread stopped/)
        expect(workers.length - batches).toBe(1) // the waiter shared the failed batch instead of running its own
    }
    cut = false
    expect(await titles(d)).toEqual(['Theta · 대화-c1'])
    const last = workers.at(-1)
    expect(new Set([...cuts, last]).size).toBe(6) // every stopped thread was replaced, no main-thread fallback
    expect(refd.get(last)).toBe(false)
})


// S-D2: a received chat revision owns its complete Wiki/slot dependency set, including absence.
test('sync removes an absent slot recoverably without touching another chat or the shared page store (S-D2)', async t => {
    const dav = fixtureDav(), sender = await seedTablet(t, dav)
    const receiver = await device(t, dav, 'slot-delete-receiver', EMPTY_DB()); receiver.service.enable({ workspaceId: 'ws-fixture' })
    await receiver.service.pull(); await settle(receiver)
    await receiver.memory.saveMarkdownWikiTurn({ characterId: 'card', chatId: 'other-chat', sourceMessageIds: ['other-m1'], markdown: '## Other chat\n\nKeep this Wiki' })
    await createMemorySaveSlot({ userDataDirectory: receiver.dataRoot, characterId: 'card', sourceChatId: 'other-chat', saveId: 'other-slot', sourceChatName: 'Other', turnCount: 1, chatBytes: encodeMemorySaveChat({ id: 'other-chat', name: 'Other', message: [] } as any) })
    const otherDir = resolveMemoryWorkspace(receiver.dataRoot, 'card', 'other-chat').directory
    const otherSlotDir = resolveMemoryWorkspace(receiver.dataRoot, 'card', memorySaveWorkspaceId('other-slot')).directory
    const sharedStore = saveStoreDirectory(otherSlotDir)
    const preserved = new Map<string, Buffer>()
    for (const base of [otherDir, otherSlotDir, sharedStore]) for (const f of await walk(base)) preserved.set(f, await readFile(f))
    const removedDir = resolveMemoryWorkspace(receiver.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory
    const original = await readFile(join(removedDir, 'chat.bin'))
    await rm(resolveMemoryWorkspace(sender.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory, { recursive: true })
    expect((await sender.service.snapshot()).committed).not.toBeNull(); await sender.service.publish(); await receiver.service.pull()
    const plan = await settle(receiver)
    expect(existsSync(removedDir)).toBe(false)
    const recovery = await walk(join(receiver.dataRoot, 'nas-sync', 'recovery', plan.transaction))
    expect((await Promise.all(recovery.map(f => readFile(f)))).some(bytes => bytes.equals(original))).toBe(true)
    for (const [f, bytes] of preserved) expect(await readFile(f)).toEqual(bytes)
    expect((await receiver.service.snapshot()).committed).toBeNull()
    expect(await receiver.make().finish(plan.transaction, true)).toMatchObject({ state: 'applied' })
})

// 2026-12-16 (1.1.3-ver1): a native 1.1.3 story-tree slot (schema 3) this device made and published is removed by a later received
// revision: its recovery copy keeps the slot folder as it is and both kinds of its store pages (Wiki pages and chat shell/message blobs),
// verified, so it can load again.
test('sync moves a removed schema-3 slot into recovery with its Wiki pages and chat blobs (S-D2, 1.1.3 story tree)', async t => {
    const dav = fixtureDav(), sender = await seedTablet(t, dav)
    const receiver = await device(t, dav, 'slot3-delete-receiver', EMPTY_DB()); receiver.service.enable({ workspaceId: 'ws-fixture' })
    await receiver.service.pull(); await settle(receiver)
    const saved = { id: 'chat', name: '로컬 분기', note: '', localLore: [], scriptstate: { day: 9 }, message: [{ role: 'char', data: '이 기기만 가진 분기' }, { role: 'user', data: '둘째' }] }
    await createMemorySaveSlot({ userDataDirectory: receiver.dataRoot, characterId: 'card', sourceChatId: 'chat', saveId: 'local3', storageSchema: 3, sourceChatName: '로컬 분기', nodeRole: 'checkpoint', turnCount: 2, chatBytes: encodeMemorySaveChat(saved as any) })
    const localDir = resolveMemoryWorkspace(receiver.dataRoot, 'card', memorySaveWorkspaceId('local3')).directory
    const folder = new Map<string, Buffer>(); for (const f of await walk(localDir)) folder.set(f.slice(localDir.length), await readFile(f))
    expect([...folder.keys()].map(k => k.slice(1)).sort()).toEqual([SAVE_FILES, SAVE_MESSAGES, 'risubard-save.json'])
    const lists = { files: parseSavedFiles(folder.get(sep + SAVE_FILES)!.toString()), messages: parseSavedChatMessages(folder.get(sep + SAVE_MESSAGES)!.toString()) }
    const hashes = new Set([...lists.files.map(e => e.hash), lists.messages.shell.hash, ...lists.messages.messages.map(e => e.hash)])
    // Published (the schema-3 slot travels in the schema-2 wire shape), the sender takes it and then removes every slot of the chat.
    expect((await receiver.service.snapshot()).committed).not.toBeNull(); expect((await receiver.service.publish()).failed).toEqual([])
    await sender.service.pull(); await settle(sender)
    const senderCopy = resolveMemoryWorkspace(sender.dataRoot, 'card', memorySaveWorkspaceId('local3')).directory
    expect(JSON.parse(await readFile(join(senderCopy, 'risubard-save.json'), 'utf8'))).toMatchObject({ schemaVersion: 2, nodeRole: 'checkpoint' }); expect(existsSync(join(senderCopy, 'chat.bin'))).toBe(true)
    expect(decodeMemorySaveChat(await readFile(join(senderCopy, 'chat.bin')))).toEqual(saved)
    await rm(senderCopy, { recursive: true }); await rm(resolveMemoryWorkspace(sender.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory, { recursive: true })
    expect((await sender.service.snapshot()).committed).not.toBeNull(); await sender.service.publish(); await receiver.service.pull()
    const plan = await settle(receiver)
    expect(plan.empty).not.toBe(true); expect(existsSync(localDir)).toBe(false)
    expect(await listMemorySaveSlots({ userDataDirectory: receiver.dataRoot, characterId: 'card', sourceChatId: 'chat' })).toEqual([])
    const recoverySlot = join(receiver.dataRoot, 'nas-sync', 'recovery', plan.transaction, Buffer.from('card').toString('base64url'), 'slot', Buffer.from('local3').toString('base64url'))
    for (const [name, bytes] of folder) expect(await readFile(join(recoverySlot, name))).toEqual(bytes) // the slot folder, unchanged (schema 3, no chat.bin)
    const recoveryStore = saveStoreDirectory(recoverySlot)
    expect(hashes.size).toBeGreaterThan(lists.files.length)
    for (const hash of hashes) expect(sha(await readFile(join(recoveryStore, hash.slice(0, 2), hash)))).toBe(hash) // Wiki pages and chat blobs alike
    expect(await receiver.make().finish(plan.transaction, true)).toMatchObject({ state: 'applied' })
})

// 2026-12-16 (1.1.3-ver1): a slot's SAVE_TREE sidecar is a peer's file (a 1.0.2 device forwards it without reading it). A malformed one with a
// valid hash is found by plan(), before the app saves anything: the chat waits ('slot metadata'), app data and slots stay as they were, and
// a later revision with a valid sidecar applies normally.
test('1.1.3: a received slot whose SAVE_TREE is malformed holds that chat at plan time; app data and slots untouched; a corrected revision applies', async t => {
    const dav = fixtureDav(), sender = await seedTablet(t, dav)
    const receiver = await device(t, dav, 'bad-tree-receiver', EMPTY_DB()); receiver.service.enable({ workspaceId: 'ws-fixture' })
    await receiver.service.pull(); await settle(receiver)
    const senderSlot = resolveMemoryWorkspace(sender.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory, receiverSlot = resolveMemoryWorkspace(receiver.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory
    const turn = async (text: string) => { const db = sender.db(); db.characters[0].chats[0].message.push({ role: 'user', data: text }); sender.save(db); expect((await sender.service.snapshot()).committed).not.toBeNull(); expect((await sender.service.publish()).failed).toEqual([]) }
    await writeFile(join(senderSlot, 'risubard-save-tree.json'), '{"schemaVersion":1,"nodeRole":"invalid"}')
    await turn('나쁜 보조 파일과 함께 온 턴')
    const dbBefore = JSON.stringify(receiver.db()), slotBefore: Record<string, string> = {}
    for (const f of await walk(receiverSlot)) slotBefore[f] = sha(await readFile(f))
    await receiver.service.pull()
    const held = await receiver.service.plan()
    expect(held.pending).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'slot metadata', error: 'Invalid memory save nodeRole' })]))
    expect((held.chats ?? []).map((row: any) => row.chat.id)).not.toContain('chat')
    if (!held.empty) { const db = applyPlanToDb(receiver.db(), held); await receiver.service.arm(held.transaction, echoOf(held, db)); receiver.save(db); await receiver.service.finish(held.transaction, true) }
    expect(JSON.stringify(receiver.db())).toBe(dbBefore)
    const slotAfter: Record<string, string> = {}; for (const f of await walk(receiverSlot)) slotAfter[f] = sha(await readFile(f))
    expect(slotAfter).toEqual(slotBefore)
    // Corrected upstream: the sidecar carries valid Story Tree fields; the next revision applies and the slot surfaces them.
    await writeFile(join(senderSlot, 'risubard-save-tree.json'), '{"schemaVersion":1,"originSaveId":"slot","nodeRole":"checkpoint","memo":"고친 메모"}') // as splitSlotTree writes it
    await turn('고친 뒤의 턴')
    await receiver.service.pull(); const applied = await settle(receiver)
    expect(applied.chats.map((row: any) => row.chat.id)).toContain('chat')
    expect(receiver.db().characters[0].chats[0].message.at(-1).data).toBe('고친 뒤의 턴')
    expect(await readdir(receiverSlot)).not.toContain('risubard-save-tree.json')
    expect(await listMemorySaveSlots({ userDataDirectory: receiver.dataRoot, characterId: 'card', sourceChatId: 'chat' })).toEqual([expect.objectContaining({ saveId: 'slot', nodeRole: 'checkpoint', memo: '고친 메모' })])
    // A hash-valid successor whose slot manifest names another slot or another chat than its dependency key / root: held at plan, nothing written.
    const key = 'play\nchat\nchat', store = sender.service.store()
    const head = store.graph.get(sender.service.state().lineage[key + '#chat']), good = JSON.parse(fs.readFileSync(store.blobFile(head.dependencies['slot:slot:risubard-save.json']), 'utf8'))
    for (const [n, wrong] of [{ saveId: 'other' }, { sourceChatId: 'elsewhere' }].entries()) {
        const bytes = Buffer.from(JSON.stringify({ ...good, ...wrong })), hash = sha(bytes), path = join(sender.dataRoot, 'bad-manifest-' + n)
        await writeFile(path, bytes)
        const content = structuredClone(head.content); content.message.push({ role: 'user', data: '잘못된 슬롯 ID ' + n })
        expect(store.commit([makeRevision({ domain: 'play', type: 'chat', root: 'chat', parents: [head.id], content, dependencies: { ...head.dependencies, 'slot:slot:risubard-save.json': hash } })], { blobs: { [hash]: path } })).not.toBeNull()
        await sender.service.publish(); await receiver.service.pull()
        const dbNow = JSON.stringify(receiver.db()), slotNow: Record<string, string> = {}
        for (const f of await walk(receiverSlot)) slotNow[f] = sha(await readFile(f))
        const mismatched = await receiver.service.plan()
        expect(mismatched.pending).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'slot metadata', error: 'Memory save identity does not match its slot: slot' })]))
        expect((mismatched.chats ?? []).map((row: any) => row.chat.id)).not.toContain('chat')
        if (!mismatched.empty) { const db = applyPlanToDb(receiver.db(), mismatched); await receiver.service.arm(mismatched.transaction, echoOf(mismatched, db)); receiver.save(db); await receiver.service.finish(mismatched.transaction, true) }
        expect(JSON.stringify(receiver.db())).toBe(dbNow)
        const slotThen: Record<string, string> = {}; for (const f of await walk(receiverSlot)) slotThen[f] = sha(await readFile(f))
        expect(slotThen).toEqual(slotNow); expect(existsSync(resolveMemoryWorkspace(receiver.dataRoot, 'card', memorySaveWorkspaceId('other')).directory)).toBe(false)
    }
})

// 2026-12-16 (1.1.3-ver1): a local branch (chat~seg, slot~seg8) is published in root identity space through the outgoing relink; its story-tree
// slots must stay in the wire shape there (strict 1.0.2 manifest + SAVE_TREE), never folded inline, or a 1.0.2 peer refuses them.
test('1.1.3: a branch chat with a story-tree child slot is published in root ids with a strict manifest and SAVE_TREE; a repeat snapshot publishes nothing', async t => {
    const dav = fixtureDav(), a = await seedTablet(t, dav)
    const leafChat = { id: 'chat', name: '잎', note: '', localLore: [], scriptstate: { day: 4 }, message: [{ role: 'char', data: '잎 슬롯 본문' }] }
    await createMemorySaveSlot({ userDataDirectory: a.dataRoot, characterId: 'card', sourceChatId: 'chat', saveId: 'leaf', storageSchema: 3, sourceChatName: '잎', parentSaveId: 'slot', memo: '잎 메모', turnCount: 1, chatBytes: encodeMemorySaveChat(leafChat as any) })
    expect((await a.service.snapshot()).committed).not.toBeNull(); await a.service.publish()
    const b = await device(t, dav, 'phone', EMPTY_DB()), c = await device(t, dav, 'third', EMPTY_DB())
    b.service.enable({ workspaceId: 'ws-fixture' }); c.service.enable({ workspaceId: 'ws-fixture' })
    await applyAll(b); await applyAll(c)
    for (const [dev, text] of [[a, 'A의 편집'], [b, 'B의 편집']] as const) { const db = dev.db(); db.characters[0].chats[0].message.push({ role: 'user', data: text }); dev.save(db); await dev.service.snapshot(); await dev.service.publish() }
    await applyAll(c)
    const sibling = c.db().characters[0].chats.map((ch: any) => ch.id).find((id: string) => id !== 'chat'), seg = sibling.slice(5)
    const localLeaf = (await listMemorySaveSlots({ userDataDirectory: c.dataRoot, characterId: 'card', sourceChatId: sibling })).find((s: any) => s.saveId === `leaf~${seg}`)
    expect(localLeaf).toMatchObject({ parentSaveId: `slot~${seg}`, memo: '잎 메모' }) // installed on C with the tree folded, in branch ids
    const next = c.db(); next.characters[0].chats.find((ch: any) => ch.id === sibling).message.push({ role: 'user', data: 'C가 가지에서 이어감' }); c.save(next)
    expect((await c.service.snapshot()).committed).not.toBeNull()
    const store = c.service.store(), published = store.state().commits.at(-1).revisions.map((id: string) => store.graph.get(id)).find((r: any) => r.dependencies['slot:leaf:risubard-save-tree.json'])
    expect(published).toBeTruthy()
    const blob = (key: string) => JSON.parse(fs.readFileSync(store.blobFile(published.dependencies[key]), 'utf8'))
    const manifest = blob('slot:leaf:risubard-save.json')
    expect(manifest).toMatchObject({ schemaVersion: 2, saveId: 'leaf', sourceChatId: 'chat' })
    expect(Object.keys(manifest).sort()).toEqual(['createdAt', 'saveId', 'schemaVersion', 'sourceChatId', 'sourceChatName', 'turnCount']) // the 1.0.2 key set only
    expect(blob('slot:leaf:risubard-save-tree.json')).toEqual({ schemaVersion: 1, originSaveId: 'leaf', parentSaveId: 'slot', memo: '잎 메모' })
    expect(decodeMemorySaveChat(fs.readFileSync(store.blobFile(published.dependencies['slot:leaf:chat.bin']))).message).toEqual(leafChat.message)
    await c.service.publish()
    expect((await c.service.snapshot()).committed).toBeNull() // nothing changed: no new revision
})

test('sync applies an empty Wiki and empty slot set and does not resurrect them on the next snapshot (S-D2)', async t => {
    const dav = fixtureDav(), sender = await seedTablet(t, dav)
    const receiver = await device(t, dav, 'empty-wiki-receiver', EMPTY_DB()); receiver.service.enable({ workspaceId: 'ws-fixture' })
    await receiver.service.pull(); await settle(receiver)
    const chatDir = resolveMemoryWorkspace(receiver.dataRoot, 'card', 'chat').directory
    const oldFiles = new Map<string, Buffer>()
    for (const f of await walk(chatDir)) oldFiles.set(f.slice(chatDir.length), await readFile(f))
    await rm(resolveMemoryWorkspace(sender.dataRoot, 'card', 'chat').directory, { recursive: true })
    await rm(resolveMemoryWorkspace(sender.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory, { recursive: true })
    expect((await sender.service.snapshot()).committed).not.toBeNull(); await sender.service.publish(); await receiver.service.pull()
    const plan = await settle(receiver)
    expect(await walk(chatDir)).toEqual([])
    expect(existsSync(resolveMemoryWorkspace(receiver.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory)).toBe(false)
    const recovery = await walk(join(receiver.dataRoot, 'nas-sync', 'recovery', plan.transaction))
    const backedUp = await Promise.all(recovery.map(f => readFile(f)))
    for (const bytes of oldFiles.values()) expect(backedUp.some(b => b.equals(bytes))).toBe(true)
    expect((await receiver.service.snapshot()).committed).toBeNull()
    expect((await receiver.service.publish()).stored).toEqual([])
    await sender.service.pull(); expect(await sender.service.plan()).toEqual({ empty: true, pending: [] })
})


test('sync empty Wiki also moves legacy source fallbacks aside so they cannot revive deleted dependencies (S-D2)', async t => {
    const dav = fixtureDav(), sender = await seedTablet(t, dav)
    const sourceDir = resolveMemoryWorkspace(sender.dataRoot, 'card', 'chat').directory
    await writeFile(join(sourceDir, 'source-snapshot.json'), '{"source":"old snapshot"}')
    await writeFile(join(sourceDir, 'baseline-summary.txt'), 'Old baseline')
    await sender.service.snapshot(); await sender.service.publish()
    const receiver = await device(t, dav, 'legacy-empty-wiki-receiver', EMPTY_DB()); receiver.service.enable({ workspaceId: 'ws-fixture' })
    await receiver.service.pull(); await settle(receiver)
    const legacy = resolveLegacySourceSnapshotWorkspace(receiver.dataRoot, 'card', 'chat')
    await mkdir(legacy.directory, { recursive: true })
    await writeFile(legacy.sourceSnapshotFile, '{"source":"old snapshot"}')
    await writeFile(legacy.baselineFile, 'Old baseline')
    await writeFile(join(legacy.directory, 'unrelated.txt'), 'Keep unrelated legacy data')
    const siblingFiles = new Map<string, Buffer>()
    for (const active of [legacy.sourceSnapshotFile, legacy.baselineFile]) for (const suffix of ['.sha256', '.bak', '.bak.sha256']) {
        const bytes = Buffer.from('Keep inactive fallback sibling ' + suffix)
        await writeFile(active + suffix, bytes); siblingFiles.set(active + suffix, bytes)
    }
    await rm(sourceDir, { recursive: true })
    await rm(resolveMemoryWorkspace(sender.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory, { recursive: true })
    await sender.service.snapshot(); await sender.service.publish(); await receiver.service.pull()
    const plan = await settle(receiver)
    expect(existsSync(legacy.sourceSnapshotFile)).toBe(false)
    expect(existsSync(legacy.baselineFile)).toBe(false)
    expect(await readFile(join(legacy.directory, 'unrelated.txt'), 'utf8')).toBe('Keep unrelated legacy data')
    // 1.1.3 removed the stock source-snapshot adapter; the same assertion on the files it read (the workspace fallback pair).
    const receiverWorkspace = resolveMemoryWorkspace(receiver.dataRoot, 'card', 'chat').directory
    expect(existsSync(join(receiverWorkspace, 'source-snapshot.json'))).toBe(false)
    expect(existsSync(join(receiverWorkspace, 'baseline-summary.txt'))).toBe(false)
    for (const [f, bytes] of siblingFiles) expect(await readFile(f)).toEqual(bytes)
    const backup = await walk(join(receiver.dataRoot, 'nas-sync', 'recovery', plan.transaction))
    expect((await Promise.all(backup.map(f => readFile(f, 'utf8')))).includes('Old baseline')).toBe(true)
    expect((await receiver.service.snapshot()).committed).toBeNull()
})

for (const boundary of ['before', 'after']) test(`sync resumes a slot removal interrupted ${boundary} rename without deleting recovery bytes or shared pages (S-D2)`, async t => {
    const dav = fixtureDav(), sender = await seedTablet(t, dav)
    const receiver = await device(t, dav, 'slot-rename-crash-receiver', EMPTY_DB()); receiver.service.enable({ workspaceId: 'ws-fixture' })
    await receiver.service.pull(); await settle(receiver)
    const slotDir = resolveMemoryWorkspace(receiver.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory
    const original = await readFile(join(slotDir, 'chat.bin'))
    const pages = new Map<string, Buffer>()
    for (const f of await walk(saveStoreDirectory(slotDir))) pages.set(f, await readFile(f))
    await rm(resolveMemoryWorkspace(sender.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory, { recursive: true })
    await sender.service.snapshot(); await sender.service.publish(); await receiver.service.pull()
    let crashed = false
    receiver.service = receiver.make({ beforeMoveAside: async (source: string, destination: string) => {
        if (source !== slotDir || crashed) return
        crashed = true; if (boundary === 'after') { await mkdir(join(destination, '..'), { recursive: true }); await rename(source, destination) }; throw new Error('S-D2 interrupted at rename')
    } })
    const plan = await receiver.service.plan(), db = applyPlanToDb(receiver.db(), plan)
    await receiver.service.arm(plan.transaction, echoOf(plan, db)); receiver.save(db)
    await expect(receiver.service.finish(plan.transaction, true)).rejects.toThrow('S-D2 interrupted at rename')
    expect(crashed).toBe(true); expect(existsSync(slotDir)).toBe(boundary === 'before')
    receiver.service = receiver.make()
    expect(await receiver.service.finish(plan.transaction, true)).toMatchObject({ state: 'applied' })
    expect(await receiver.service.finish(plan.transaction, true)).toMatchObject({ state: 'applied' })
    const backup = await walk(join(receiver.dataRoot, 'nas-sync', 'recovery', plan.transaction))
    expect((await Promise.all(backup.map(f => readFile(f)))).some(bytes => bytes.equals(original))).toBe(true)
    for (const [f, bytes] of pages) expect(await readFile(f)).toEqual(bytes)
    expect((await receiver.service.snapshot()).committed).toBeNull()
})


for (const action of ['removed', 'overwritten']) test(`a ${action} slot remains fully recoverable after the active shared store garbage-collects its last pages (S-D2)`, async t => {
    const dav = fixtureDav(), sender = await seedTablet(t, dav)
    const receiver = await device(t, dav, 'slot-page-recovery-receiver', EMPTY_DB()); receiver.service.enable({ workspaceId: 'ws-fixture' })
    await receiver.service.pull(); await settle(receiver)
    const slotDir = resolveMemoryWorkspace(receiver.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory
    const sharedStore = saveStoreDirectory(slotDir), files = parseSavedFiles(await readFile(join(slotDir, SAVE_FILES), 'utf8'))
    expect(files.length).toBeGreaterThan(0)
    const originalFiles = new Map<string, Buffer>()
    for (const f of await walk(slotDir)) originalFiles.set(f.slice(slotDir.length), await readFile(f))
    const originalPages = new Map<string, Buffer>()
    for (const f of files) originalPages.set(f.hash, await readFile(join(sharedStore, f.hash.slice(0, 2), f.hash)))
    if (action === 'removed') await rm(resolveMemoryWorkspace(sender.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory, { recursive: true })
    else {
        await sender.memory.saveMarkdownWikiTurn({ characterId: 'card', chatId: 'chat', sourceMessageIds: ['m2'], markdown: '## New Wiki\n\nNew slot content' })
        await createMemorySaveSlot({ userDataDirectory: sender.dataRoot, characterId: 'card', sourceChatId: 'chat', saveId: 'slot', sourceChatName: 'New', turnCount: 2, chatBytes: encodeMemorySaveChat({ id: 'chat', name: 'New slot', message: [] } as any), overwrite: true })
    }
    await sender.service.snapshot(); await sender.service.publish(); await receiver.service.pull()
    const plan = await settle(receiver)
    const recoverySlot = join(receiver.dataRoot, 'nas-sync', 'recovery', plan.transaction, Buffer.from('card').toString('base64url'), 'slot', Buffer.from('slot').toString('base64url'))
    const recoveryStore = saveStoreDirectory(recoverySlot)
    for (const [hash, bytes] of originalPages) expect(await readFile(join(recoveryStore, hash.slice(0, 2), hash))).toEqual(bytes)
    await releaseStorePages(memoryFs, sharedStore, originalPages.keys(), action === 'overwritten' ? [slotDir] : [])
    expect([...originalPages.keys()].some(hash => !existsSync(join(sharedStore, hash.slice(0, 2), hash)))).toBe(true)
    const restoredWiki = join(receiver.root, 'recovered-slot-wiki')
    await restoreWorkspaceFromStore(memoryFs, files, recoveryStore, restoredWiki)
    for (const f of files) expect(await readFile(join(restoredWiki, f.path))).toEqual(originalPages.get(f.hash))
    if (action === 'overwritten') await rm(slotDir, { recursive: true })
    await cp(recoverySlot, slotDir, { recursive: true })
    for (const [hash, bytes] of originalPages) {
        const destination = join(sharedStore, hash.slice(0, 2), hash)
        await mkdir(join(destination, '..'), { recursive: true }); await copyFile(join(recoveryStore, hash.slice(0, 2), hash), destination)
        expect(await readFile(destination)).toEqual(bytes)
    }
    for (const [relative, bytes] of originalFiles) expect(await readFile(slotDir + relative)).toEqual(bytes)
    expect(decodeMemorySaveChat(await readFile(join(slotDir, 'chat.bin'))).name).toBe('슬롯')
})


test('one transaction can retire the same saveId owned by two different characters without recovery collision (S-D2)', async t => {
    const dav = fixtureDav(), db: any = EMPTY_DB()
    db.characters = ['card', 'card2'].map(id => ({ chaId: id, type: 'character', name: id, chats: [{ id: id + '-chat', name: id, message: [], note: '', localLore: [], scriptstate: {} }] }))
    const sender = await device(t, dav, 'same-saveid-source', db)
    for (const id of ['card', 'card2']) {
        await sender.memory.saveMarkdownWikiTurn({ characterId: id, chatId: id + '-chat', sourceMessageIds: ['m-' + id], markdown: '## Wiki\n\n' + id })
        await createMemorySaveSlot({ userDataDirectory: sender.dataRoot, characterId: id, sourceChatId: id + '-chat', saveId: 'slot', sourceChatName: id, turnCount: 1, chatBytes: encodeMemorySaveChat({ id: id + '-chat', name: id + ' slot', message: [] } as any) })
    }
    sender.service.enable({ workspaceId: 'ws-fixture' }); await sender.service.snapshot(); await sender.service.publish()
    const receiver = await device(t, dav, 'same-saveid-receiver', EMPTY_DB()); receiver.service.enable({ workspaceId: 'ws-fixture' }); await receiver.service.pull(); await settle(receiver)
    expect((await receiver.service.snapshot()).committed).toBeNull()
    const originals = new Map<string, Buffer>()
    for (const id of ['card', 'card2']) {
        const slot = resolveMemoryWorkspace(receiver.dataRoot, id, memorySaveWorkspaceId('slot')).directory
        originals.set(id, await readFile(join(slot, 'chat.bin')))
        await rm(resolveMemoryWorkspace(sender.dataRoot, id, memorySaveWorkspaceId('slot')).directory, { recursive: true })
    }
    expect((await sender.service.snapshot()).committed).not.toBeNull(); await sender.service.publish(); await receiver.service.pull()
    const plan = await settle(receiver)
    expect(plan.pending).toEqual([])
    for (const id of ['card', 'card2']) expect(existsSync(resolveMemoryWorkspace(receiver.dataRoot, id, memorySaveWorkspaceId('slot')).directory)).toBe(false)
    const recovered = await Promise.all((await walk(join(receiver.dataRoot, 'nas-sync', 'recovery', plan.transaction))).map(f => readFile(f)))
    for (const bytes of originals.values()) expect(recovered.some(b => b.equals(bytes))).toBe(true)
    expect((await receiver.service.snapshot()).committed).toBeNull()
})


test('a corrupt existing recovery page retains the active slot and plan until the page is repaired (S-D2)', async t => {
    const dav = fixtureDav(), sender = await seedTablet(t, dav)
    const receiver = await device(t, dav, 'bad-recovery-page', EMPTY_DB()); receiver.service.enable({ workspaceId: 'ws-fixture' }); await receiver.service.pull(); await settle(receiver)
    const slotDir = resolveMemoryWorkspace(receiver.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory
    const chatBytes = await readFile(join(slotDir, 'chat.bin')), page = parseSavedFiles(await readFile(join(slotDir, SAVE_FILES), 'utf8'))[0]
    const pageBytes = await readFile(join(saveStoreDirectory(slotDir), page.hash.slice(0, 2), page.hash))
    await rm(resolveMemoryWorkspace(sender.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory, { recursive: true })
    await sender.service.snapshot(); await sender.service.publish(); await receiver.service.pull()
    const plan = await receiver.service.plan(), db = applyPlanToDb(receiver.db(), plan)
    await receiver.service.arm(plan.transaction, echoOf(plan, db)); receiver.save(db)
    const recoverySlot = join(receiver.dataRoot, 'nas-sync', 'recovery', plan.transaction, Buffer.from('card').toString('base64url'), 'slot', Buffer.from('slot').toString('base64url'))
    const badPage = join(saveStoreDirectory(recoverySlot), page.hash.slice(0, 2), page.hash)
    await mkdir(join(badPage, '..'), { recursive: true }); await writeFile(badPage, 'Damaged recovery page')
    await expect(receiver.service.finish(plan.transaction, true)).rejects.toThrow('Existing removed slot recovery page is damaged')
    expect(await readFile(join(slotDir, 'chat.bin'))).toEqual(chatBytes)
    expect(await readFile(badPage, 'utf8')).toBe('Damaged recovery page')
    expect(await receiver.service.recovery()).toHaveLength(1)
    await writeFile(badPage, pageBytes)
    expect(await receiver.make().finish(plan.transaction, true)).toMatchObject({ state: 'applied' })
    expect(existsSync(slotDir)).toBe(false)
})

test('a committed old-layout slot replacement resumes with its original unscoped backup left intact (S-D2)', async t => {
    const dav = fixtureDav(), sender = await seedTablet(t, dav)
    const receiver = await device(t, dav, 'old-layout-recovery', EMPTY_DB()); receiver.service.enable({ workspaceId: 'ws-fixture' }); await receiver.service.pull(); await settle(receiver)
    const slotDir = resolveMemoryWorkspace(receiver.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory
    const original = await readFile(join(slotDir, 'chat.bin'))
    await createMemorySaveSlot({ userDataDirectory: sender.dataRoot, characterId: 'card', sourceChatId: 'chat', saveId: 'slot', sourceChatName: 'Updated slot', turnCount: 2, chatBytes: encodeMemorySaveChat({ id: 'chat', name: 'Updated slot', message: [] } as any), overwrite: true })
    await sender.service.snapshot(); await sender.service.publish(); await receiver.service.pull()
    let oldBackup = '', interrupted = false
    receiver.service = receiver.make({ beforeMoveAside: async (source: string) => {
        if (source !== slotDir || interrupted) return
        interrupted = true; await mkdir(join(oldBackup, '..'), { recursive: true }); await rename(source, oldBackup); throw new Error('old-layout replacement interrupted after rename')
    } })
    const plan = await receiver.service.plan(); oldBackup = join(receiver.dataRoot, 'nas-sync', 'recovery', plan.transaction, 'slot', Buffer.from('slot').toString('base64url'))
    const db = applyPlanToDb(receiver.db(), plan); await receiver.service.arm(plan.transaction, echoOf(plan, db)); receiver.save(db)
    await expect(receiver.service.finish(plan.transaction, true)).rejects.toThrow('old-layout replacement interrupted after rename')
    expect(existsSync(slotDir)).toBe(false)
    expect(await readFile(join(oldBackup, 'chat.bin'))).toEqual(original)
    receiver.service = receiver.make()
    expect(await receiver.service.finish(plan.transaction, true)).toMatchObject({ state: 'applied' })
    expect(decodeMemorySaveChat(await readFile(join(slotDir, 'chat.bin'))).name).toBe('Updated slot')
    expect(await readFile(join(oldBackup, 'chat.bin'))).toEqual(original)
    expect(await receiver.service.recovery()).toEqual([])
})


test('slot overwrite preserves a malformed old manifest raw while still protecting its valid page list (S-D2)', async t => {
    const dav = fixtureDav(), sender = await seedTablet(t, dav)
    const receiver = await device(t, dav, 'malformed-old-slot-repair', EMPTY_DB()); receiver.service.enable({ workspaceId: 'ws-fixture' }); await receiver.service.pull(); await settle(receiver)
    const slotDir = resolveMemoryWorkspace(receiver.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory
    const pages = parseSavedFiles(await readFile(join(slotDir, SAVE_FILES), 'utf8'))
    await createMemorySaveSlot({ userDataDirectory: sender.dataRoot, characterId: 'card', sourceChatId: 'chat', saveId: 'slot', sourceChatName: 'Repaired slot', turnCount: 2, chatBytes: encodeMemorySaveChat({ id: 'chat', name: 'Repaired slot', message: [] } as any), overwrite: true })
    await sender.service.snapshot(); await sender.service.publish(); await receiver.service.pull()
    const plan = await receiver.service.plan(), db = applyPlanToDb(receiver.db(), plan)
    await receiver.service.arm(plan.transaction, echoOf(plan, db)); receiver.save(db)
    await writeFile(join(slotDir, 'risubard-save.json'), '{malformed old manifest')
    expect(await receiver.service.finish(plan.transaction, true)).toMatchObject({ state: 'applied' })
    const recovered = join(receiver.dataRoot, 'nas-sync', 'recovery', plan.transaction, Buffer.from('card').toString('base64url'), 'slot', Buffer.from('slot').toString('base64url'))
    expect(await readFile(join(recovered, 'risubard-save.json'), 'utf8')).toBe('{malformed old manifest')
    for (const p of pages) expect(sha(await readFile(join(saveStoreDirectory(recovered), p.hash.slice(0, 2), p.hash)))).toBe(p.hash)
    expect(decodeMemorySaveChat(await readFile(join(slotDir, 'chat.bin'))).name).toBe('Repaired slot')
})

test('a valid schema2 slot with a missing page list already blocks capture before a plan can arm (S-D2)', async t => {
    const dav = fixtureDav(), sender = await seedTablet(t, dav)
    const receiver = await device(t, dav, 'missing-slot-list', EMPTY_DB()); receiver.service.enable({ workspaceId: 'ws-fixture' }); await receiver.service.pull(); await settle(receiver)
    const slotDir = resolveMemoryWorkspace(receiver.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory
    const original = await readFile(join(slotDir, 'chat.bin'))
    await rm(join(slotDir, SAVE_FILES))
    const updated = sender.db(); updated.characters[0].chats[0].name = 'Updated remote chat'; sender.save(updated)
    await sender.service.snapshot(); await sender.service.publish(); await receiver.service.pull()
    await expect(receiver.service.plan()).rejects.toThrow(/Invalid memory save|Memory save/)
    expect(await receiver.service.recovery()).toEqual([])
    expect(await readFile(join(slotDir, 'chat.bin'))).toEqual(original)
})

test('slot retirement and character-scoped recovery work beyond the Windows MAX_PATH boundary (S-D2)', async t => {
    const dav = fixtureDav(), sender = await seedTablet(t, dav)
    const receiver = await device(t, dav, 'long-slot-retirement', EMPTY_DB(), MASTER, { longRoot: true }); receiver.service.enable({ workspaceId: 'ws-fixture' }); await receiver.service.pull(); await settle(receiver)
    const slotDir = resolveMemoryWorkspace(receiver.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory
    expect(slotDir.length).toBeGreaterThan(260)
    const original = await readFile(join(slotDir, 'chat.bin'))
    await rm(resolveMemoryWorkspace(sender.dataRoot, 'card', memorySaveWorkspaceId('slot')).directory, { recursive: true })
    await sender.service.snapshot(); await sender.service.publish(); await receiver.service.pull()
    const plan = await settle(receiver)
    const recovered = join(receiver.dataRoot, 'nas-sync', 'recovery', plan.transaction, Buffer.from('card').toString('base64url'), 'slot', Buffer.from('slot').toString('base64url'))
    expect(recovered.length).toBeGreaterThan(260)
    expect(await readFile(join(recovered, 'chat.bin'))).toEqual(original)
    expect(existsSync(slotDir)).toBe(false)
    expect((await receiver.service.snapshot()).committed).toBeNull()
})

test('a plugin the same plan enables: the arm echo the client sends before applying still proves the save (finish applied, not retained)', async t => {
    const dav = fixtureDav(); await seedTablet(t, dav)
    const phone = await device(t, dav, 'plugin-echo', EMPTY_DB())
    phone.service.enable({ workspaceId: 'ws-fixture' }); await phone.service.pull()
    const plan = await phone.service.plan()
    expect(plan.pluginEnabled).toEqual({ plug: true }); expect(plan.plugins.map((p: any) => [p.name, p.enabled])).toEqual([['plug', true]])
    // Real client order (nasSync.ts): the echo carries the plan objects as received, the database is mutated afterwards on its own copies.
    const sent = structuredClone(plan), db = applyPlanToDb(phone.db(), structuredClone(plan))
    await phone.service.arm(plan.transaction, echoOf(sent, db)); phone.save(db)
    expect((await phone.service.finish(plan.transaction, true)).state).toBe('applied')
    expect(phone.db().plugins.find((p: any) => p.name === 'plug').enabled).toBe(true)
})

test('0.9.91-ver3 chat labels: the device that first recorded a chat and the device that continued each sibling copy (display only, read-only)', async t => {
    const dav = fixtureDav(), a = await seedTablet(t, dav)
    const b = await device(t, dav, 'label-phone', EMPTY_DB()), c = await device(t, dav, 'label-pc', EMPTY_DB())
    b.service.enable({ workspaceId: 'ws-fixture' }); c.service.enable({ workspaceId: 'ws-fixture' })
    a.service.store().setProfile({ kind: 'tablet' }); b.service.store().setProfile({ kind: 'phone' })
    await applyAll(b); await applyAll(c)
    const ea = a.db(); ea.characters[0].chats[0].message.push({ role: 'user', data: 'A의 편집' }); a.save(ea)
    const eb = b.db(); eb.characters[0].chats[0].message.push({ role: 'user', data: 'B의 편집' }); b.save(eb)
    await a.service.snapshot(); await a.service.publish(); await b.service.snapshot(); await b.service.publish()
    await applyAll(c)
    const sibling = c.db().characters[0].chats.find((ch: any) => ch.id !== 'chat')
    expect(sibling.id).toMatch(/^chat~[a-f0-9]{8}$/)
    const commits = c.service.store().state().commits.length
    const labels = await c.service.chatLabels()
    const lineOf = (chat: any) => chat.message.at(-1).data === 'A의 편집' ? 'tablet' : 'phone'
    const main = c.db().characters[0].chats.find((ch: any) => ch.id === 'chat')
    expect(labels).toEqual({ origin: { chat: 'tablet', [sibling.id]: 'tablet' }, branch: { chat: lineOf(main), [sibling.id]: lineOf(sibling) }, self: null })
    expect(new Set(Object.values(labels.branch))).toEqual(new Set(['tablet', 'phone'])) // whichever variant got the original id, each shows its own device
    expect(c.service.store().state().commits.length).toBe(commits) // nothing recorded
    // A keeps its own chat; B's copy arrives there as a sibling marked with the phone.
    await applyAll(a)
    const aSibling = a.db().characters[0].chats.find((ch: any) => ch.id !== 'chat')
    expect(aSibling.message.at(-1).data).toBe('B의 편집')
    expect(await a.service.chatLabels()).toEqual({ origin: { chat: 'tablet', [aSibling.id]: 'tablet' }, branch: { chat: 'tablet', [aSibling.id]: 'phone' }, self: 'tablet' })
    // A later resolution of the root moves no mark: lines are read from where they split, not from which heads are still live.
    const variants = c.service.store().graph.classify('play\nchat\nchat').variants
    await c.service.resolveConflict({ root: 'play\nchat\nchat', keep: variants[0][0] })
    expect(c.service.store().graph.classify('play\nchat\nchat').liveHeads).toHaveLength(1)
    expect(await c.service.chatLabels()).toEqual(labels)
    // Over HTTP too.
    const routes = new Map<string, any>()
    a.service.registerRoutes({ get: (path: string, handler: any) => routes.set(path, handler), post: (path: string, handler: any) => routes.set(path, handler) }, { auth: async () => true, activeSession: () => true })
    let body: any; await routes.get('/api/nas-sync/chat-labels')({}, { json: (value: any) => { body = value } })
    expect(body).toEqual(await a.service.chatLabels())
    // History without any device profile gives no mark.
    const plain = await device(t, fixtureDav(), 'label-plain', { ...EMPTY_DB(), characters: [{ chaId: 'solo', type: 'character', name: '혼자', chatPage: 0, chats: [{ id: 'solo-chat', name: 'New Chat 1', note: '', localLore: [], message: [{ role: 'user', data: '안녕' }] }] }] }); plain.service.enable({ workspaceId: 'ws-fixture' }); await plain.service.snapshot()
    expect(await plain.service.chatLabels()).toEqual({ origin: {}, branch: {}, self: null })
})

// ---------------------------------------------------------------- 2026-11-21 chats-only sync scope (user decision: share chats only) ----------------------------------------------------------------
const { CHATS_ONLY_PIN } = require('./nas-sync-projection.cjs')
/** Every asset key this device's storage reads for a projection: storage.kvExportFile (v0.9.102-ver2 snapshot/plan check) and
 *  storage.kvVerifiedAssetFile (0.9.103-ver1 N1: snapshot and plan check read assets through it, no temporary copy). */
const countExports = (dev: any) => {
    const keys: string[] = []
    for (const name of ['kvExportFile', 'kvVerifiedAssetFile']) {
        const original = dev.storage[name]?.bind(dev.storage)
        if (original) dev.storage[name] = async (key: string, ...rest: any[]) => { keys.push(key); return original(key, ...rest) }
    }
    return keys
}
const lastCommitRoots = (dev: any) => { const s = dev.service.store(), commit = s.state().commits.at(-1); return commit.revisions.map((id: string) => { const r = s.graph.get(id); return `${r.domain}/${r.type}/${r.root}${r.tombstone ? ' (deleted)' : ''}` }).sort() }
const pinsOf = (rev: any) => Object.fromEntries(Object.entries(rev.dependencies).filter(([k]) => k.startsWith('pin:')))
const headOf = (dev: any, key: string) => { const s = dev.service.store(); return s.graph.get(s.graph.classify(key).liveHeads[0]) }
const tombstoneCount = (dev: any) => { const s = dev.service.store(); return s.graph.rootKeys().filter((k: string) => s.graph.classify(k).tombstoneHeads.length).length }
/** A phone that already has the same card id with its own (different) card content, image, module and settings. */
const phoneWithCard = () => ({ ...EMPTY_DB(), aiModel: 'phone-model', modules: [{ id: 'mod', name: '폰 모듈', lorebook: [] }], enabledModules: ['mod'],
    characters: [{ chaId: 'card', type: 'character', name: '표본', description: 'phone card', image: 'assets/phone-icon.png', chatPage: 0, chats: [] }] })
async function chatsOnlyPhone(t: any, dav: any, name: string, db: any) {
    const phone = await device(t, dav, name, db)
    phone.storage.kvSet('assets/phone-icon.png', Buffer.from('phone-icon-bytes'))
    phone.service.setSyncScope({ scope: 'chats' }); phone.service.enable({ workspaceId: 'ws-fixture' })
    return phone
}

test('chats-only scope (1): a snapshot publishes only chats, reads no card asset, pins only the owner; the setting is device-local, validated and served over HTTP', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    expect(tablet.service.status().syncScope).toBe('all')
    // Over HTTP, an unknown scope is refused and changes nothing.
    const routes = new Map<string, any>()
    tablet.service.registerRoutes({ get: (path: string, handler: any) => routes.set(path, handler), post: (path: string, handler: any) => routes.set(path, handler) }, { auth: async () => true, activeSession: () => true })
    let refused: any; await routes.get('/api/nas-sync/scope')({ body: { scope: 'cards' } }, { status: () => ({ json: (value: any) => { refused = value } }), json: () => {} })
    expect(refused.error).toBeTruthy(); expect(tablet.service.status().syncScope).toBe('all')
    let body: any; await routes.get('/api/nas-sync/scope')({ body: { scope: 'chats' } }, { json: (value: any) => { body = value } })
    expect(body.syncScope).toBe('chats'); expect(tablet.make().status().syncScope).toBe('chats') // persisted in service.json
    const reads = countExports(tablet)
    const db = tablet.db()
    db.characters[0].description = 'card edited on the tablet'; db.modules[0].name = '바뀐 모듈'; db.aiModel = 'other-model'
    db.characters[0].chats[0].message.push({ role: 'user', data: '채팅만 범위의 새 메시지' })
    tablet.save(db); tablet.storage.kvSet('assets/icon.png', Buffer.from('icon-bytes-2'))
    const snap = await tablet.service.snapshot()
    expect(snap.committed).toMatchObject({ revisions: 1, tombstones: 0 })
    expect(lastCommitRoots(tablet)).toEqual(['play/chat/chat'])
    expect(reads.filter(k => k.startsWith('assets/'))).toEqual([]) // the card image is neither read nor hashed
    expect(pinsOf(headOf(tablet, 'play\nchat\nchat'))).toEqual({ 'pin:character:card': CHATS_ONLY_PIN })
    expect(Object.keys(headOf(tablet, 'play\nchat\nchat').dependencies).some(k => k.startsWith('bard:'))).toBe(true) // Wiki still travels with the chat
    // Nothing else changed is ever published while the scope stays 'chats'.
    expect((await tablet.service.snapshot()).committed).toBeNull()
    // Back to 'all': the same edits are published as before (card, module, settings), and the card asset is read again.
    await tablet.service.setSyncScope({ scope: 'all' })
    const again = await tablet.service.snapshot()
    expect(again.committed.tombstones).toBe(0)
    expect(lastCommitRoots(tablet)).toEqual(expect.arrayContaining(['library/character/card', 'library/module/mod', 'settings/group/provider-main']))
    expect(lastCommitRoots(tablet)).not.toContain('play/chat/chat') // a chats-only head asks for no pins: equal content is that head
    expect(reads.filter(k => k.startsWith('assets/')).length).toBeGreaterThan(0)
})
test('chats-only scope (2): switching from all to chats deletes nothing — no tombstone for a card, module, plugin or chat removed here', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    await tablet.service.setSyncScope({ scope: 'chats' })
    expect((await tablet.service.snapshot()).committed).toBeNull() // switch alone: no revision, no tombstone
    const added = tablet.db(); added.characters[0].chats.push({ id: 'chat2', name: '둘째', note: '', localLore: [], message: [{ role: 'user', data: '둘째 대화' }] }); tablet.save(added)
    expect((await tablet.service.snapshot()).committed).toMatchObject({ revisions: 1, tombstones: 0 })
    const removedChat = tablet.db(); removedChat.characters[0].chats = removedChat.characters[0].chats.filter((c: any) => c.id !== 'chat2'); tablet.save(removedChat)
    // 2026-12-06 user decision: cards and chats are the union of every device.
    expect((await tablet.service.snapshot()).committed).toBeNull()
    expect(tablet.service.store().graph.classify('play\nchat\nchat2').state).toBe('live')
    // The card, the module and the plugin vanish here (e.g. a card re-imported under another id): nothing is deleted on the NAS.
    const gone = tablet.db(); gone.characters = []; gone.modules = []; gone.plugins = []; gone.enabledModules = []; tablet.save(gone)
    expect((await tablet.service.snapshot()).committed).toBeNull()
    for (const key of ['library\ncharacter\ncard', 'library\nmodule\nmod', 'library\nplugin\nplug', 'play\nchat\nchat']) expect(tablet.service.store().graph.classify(key).state).toBe('live')
    expect(tablet.service.status().syncScope).toBe('chats')
    // A phone in 'all' still receives the card, module and plugin.
    const phone = await device(t, dav, 'scope2-phone', EMPTY_DB()); phone.service.enable({ workspaceId: 'ws-fixture' })
    await tablet.service.publish(); await applyAll(phone)
    expect(phone.db().characters.map((c: any) => c.chaId)).toEqual(['card'])
    expect(phone.db().modules.map((m: any) => m.id)).toEqual(['mod'])
    expect(phone.db().characters[0].chats.map((c: any) => c.id).sort()).toEqual(['chat', 'chat2'])
})

test('chats-only scope (3): a chats-only phone whose card with the same id differs receives the chats (no pin compared), keeps its own card, module and settings, acknowledges everything and publishes nothing back; its plan check reads no card asset', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await chatsOnlyPhone(t, dav, 'scope3-phone', phoneWithCard())
    const plan = await applyAll(phone)
    expect(plan.pending).toEqual([])
    expect(plan.characters).toEqual([]); expect(plan.newCharacters).toEqual([]); expect(plan.modules).toEqual([]); expect(plan.plugins).toEqual([]); expect(plan.settings).toEqual({})
    const after = phone.db()
    expect(after.characters[0]).toMatchObject({ description: 'phone card', image: 'assets/phone-icon.png' })
    expect(after.characters[0].chats.map((c: any) => c.id)).toEqual(['chat'])
    expect(after.modules[0].name).toBe('폰 모듈'); expect(after.aiModel).toBe('phone-model'); expect(after.plugins).toEqual([])
    expect(phone.service.store().pendingApply()).toEqual([]) // out-of-scope roots never block the acknowledgement
    expect((await phone.service.snapshot()).committed).toBeNull() // no echo of the received chat
    // A later tablet edit of the chat (with a card edit in the same commit) updates the phone's chat only.
    const edit = tablet.db(); edit.characters[0].chats[0].message.push({ role: 'char', data: '태블릿의 다음 답' }); edit.characters[0].description = 'tablet v2'; tablet.save(edit)
    await tablet.service.snapshot(); await tablet.service.publish()
    const reads = countExports(phone)
    const next = await applyAll(phone)
    expect(next.pending).toEqual([])
    expect(phone.db().characters[0].chats[0].message.at(-1).data).toBe('태블릿의 다음 답')
    expect(phone.db().characters[0].description).toBe('phone card')
    expect(reads.filter(k => k.startsWith('assets/'))).toEqual([])
    expect(phone.service.store().pendingApply()).toEqual([])
    expect((await phone.service.snapshot()).committed).toBeNull()
    // The phone's own reply goes back as a chat with the owner pin only, and the tablet ('all') applies it.
    const reply = phone.db(); reply.characters[0].chats[0].message.push({ role: 'user', data: '폰에서 이어 씀' }); phone.save(reply)
    expect((await phone.service.snapshot()).committed).toMatchObject({ revisions: 1, tombstones: 0 })
    expect(lastCommitRoots(phone)).toEqual(['play/chat/chat'])
    await phone.service.publish(); const back = await applyAll(tablet)
    expect(back.pending).toEqual([])
    expect(tablet.db().characters[0].chats[0].message.at(-1).data).toBe('폰에서 이어 씀')
    expect(tablet.db().characters[0].description).toBe('tablet v2')
})

test('chats-only scope (4): a chat whose card is not on this device waits as owner unknown (not acknowledged, nothing applied); once the card exists it is applied on the next plan', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await chatsOnlyPhone(t, dav, 'scope4-phone', EMPTY_DB())
    const first = await applyAll(phone)
    expect(first.pending).toEqual([expect.objectContaining({ root: 'play\nchat\nchat', reason: 'owner unknown', characterId: 'card' })])
    expect(phone.db().characters).toEqual([]) // the card is not taken from the sync in this scope
    expect(phone.service.store().pendingApply().length).toBe(1) // the commit waits
    // The card arrives another way (NAS content update): same chaId, its own content.
    const db = phone.db(); db.characters.push({ chaId: 'card', type: 'character', name: '표본', description: 'from content update', chatPage: 0, chats: [] }); phone.save(db)
    const second = await applyAll(phone)
    expect(second.pending).toEqual([])
    expect(phone.db().characters[0].chats.map((c: any) => c.id)).toEqual(['chat'])
    expect(phone.db().characters[0].description).toBe('from content update')
    expect(phone.service.store().pendingApply()).toEqual([])
})
test('chats-only scope (5): mixed devices — an all-scope tablet applies a chats-only chat without its pins and never re-publishes it; the chats-only phone still downloads the card blobs the tablet publishes (pull knows no scope) but applies only the chat', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await chatsOnlyPhone(t, dav, 'scope5-phone', phoneWithCard())
    await applyAll(phone)
    const reply = phone.db(); reply.characters[0].chats[0].message.push({ role: 'user', data: '폰의 답' }); phone.save(reply)
    await phone.service.snapshot(); await phone.service.publish()
    const applied = await applyAll(tablet)
    expect(applied.pending).toEqual([])
    expect(tablet.db().characters[0].chats[0].message.at(-1).data).toBe('폰의 답')
    expect((await tablet.service.snapshot()).committed).toBeNull() // equal content to a chats-only head: no duplicate revision
    // The tablet changes the card image and the chat: the phone pulls the whole commit (the new image blob too) and applies the chat only.
    const edit = tablet.db(); edit.characters[0].chats[0].message.push({ role: 'char', data: '태블릿 답' }); tablet.save(edit); tablet.storage.kvSet('assets/icon.png', Buffer.from('icon-bytes-v3'))
    await tablet.service.snapshot(); await tablet.service.publish()
    const got = await applyAll(phone)
    expect(got.pending).toEqual([])
    expect(phone.service.store().hasBlob(sha('icon-bytes-v3'))).toBe(true)
    expect(phone.storage.kvGet('assets/icon.png')).toBeFalsy()
    expect(phone.db().characters[0].chats[0].message.at(-1).data).toBe('태블릿 답')
    expect(phone.db().characters[0].description).toBe('phone card')
    expect(phone.service.store().pendingApply()).toEqual([])
    expect((await phone.service.snapshot()).committed).toBeNull()
})

test('chats-only scope (6): chats → all round trip — no deletion, the unchanged card stays as recorded, a card edited meanwhile continues its recorded head once, chats published under chats-only are not re-published', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const cardHead = headOf(tablet, 'library\ncharacter\ncard').id
    await tablet.service.setSyncScope({ scope: 'chats' })
    const one = tablet.db(); one.characters[0].chats[0].message.push({ role: 'user', data: '채팅만 동안의 메시지' }); tablet.save(one)
    await tablet.service.snapshot(); await tablet.service.publish()
    await tablet.service.setSyncScope({ scope: 'all' })
    expect((await tablet.service.snapshot()).committed).toBeNull()
    expect(headOf(tablet, 'library\ncharacter\ncard').id).toBe(cardHead)
    await tablet.service.setSyncScope({ scope: 'chats' })
    const card = tablet.db(); card.characters[0].description = 'NAS 배포로 바뀐 카드'; tablet.save(card)
    expect((await tablet.service.snapshot()).committed).toBeNull() // out of scope while 'chats'
    await tablet.service.setSyncScope({ scope: 'all' })
    const back = await tablet.service.snapshot()
    expect(back.committed).toMatchObject({ revisions: 1, tombstones: 0 })
    expect(lastCommitRoots(tablet)).toEqual(['library/character/card'])
    expect(headOf(tablet, 'library\ncharacter\ncard').parents).toEqual([cardHead])
    expect(tombstoneCount(tablet)).toBe(0)
})

test('chats-only scope (7): Wiki and save-slot files travel with a chats-only chat and are applied on a chats-only phone; a plan pending blocks a scope change', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    await tablet.service.setSyncScope({ scope: 'chats' })
    await tablet.memory.saveMarkdownWikiTurn({ characterId: 'card', chatId: 'chat', sourceMessageIds: ['m2'], markdown: '## 새 사건\n\n채팅만 범위의 위키' })
    const db = tablet.db(); db.characters[0].chats[0].message.push({ role: 'user', data: '위키와 함께' }); tablet.save(db)
    expect((await tablet.service.snapshot()).committed).toMatchObject({ revisions: 1 })
    const deps = Object.keys(headOf(tablet, 'play\nchat\nchat').dependencies)
    expect(deps.some(k => k.startsWith('bard:'))).toBe(true); expect(deps.some(k => k.startsWith('slot:'))).toBe(true)
    await tablet.service.publish()
    const phone = await chatsOnlyPhone(t, dav, 'scope7-phone', phoneWithCard())
    await phone.service.pull(); const plan = await phone.service.plan()
    await expect(phone.service.setSyncScope({ scope: 'all' })).rejects.toThrow()
    const applied = applyPlanToDb(phone.db(), plan); await phone.service.arm(plan.transaction, echoOf(plan, structuredClone(applied))); phone.save(applied)
    expect((await phone.service.finish(plan.transaction, true)).state).toBe('applied')
    expect(plan.pending).toEqual([])
    const wiki = await walk(join(resolveMemoryWorkspace(phone.dataRoot, 'card', 'chat').directory, 'wiki'))
    expect((await Promise.all(wiki.filter(f => f.endsWith('.md')).map(f => readFile(f, 'utf8')))).join('\n')).toContain('채팅만 범위의 위키')
    expect(phone.db().characters[0].chats[0].message.at(-1).data).toBe('위키와 함께')
    expect(phone.service.status().syncScope).toBe('chats')
})
test('chats-only scope (8, Codex r1 #2): card changes acknowledged without applying while in chats are applied once the device is back to all, and a chat pinned to the new card then applies', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await device(t, dav, 'scope8-phone', EMPTY_DB()); phone.service.enable({ workspaceId: 'ws-fixture' })
    await applyAll(phone)
    expect(phone.db().characters[0].description ?? '').toBe('')
    await phone.service.setSyncScope({ scope: 'chats' })
    const v1 = tablet.db(); v1.characters[0].description = 'card v1'; v1.modules[0].name = '모듈 v1'; tablet.save(v1)
    await tablet.service.snapshot(); await tablet.service.publish()
    const skipped = await applyAll(phone)
    expect(skipped.pending).toEqual([])
    expect(phone.db().characters[0].description ?? '').toBe('') // not applied in 'chats'
    expect(phone.service.store().pendingApply()).toEqual([]) // but acknowledged
    await phone.service.setSyncScope({ scope: 'all' })
    // The tablet's card edit also re-pinned its chat; the phone took that chat head in 'chats'. While the skipped heads wait, the chat that
    // differs only in pins (older local card) is not published again; the unchanged local card and module publish nothing either.
    expect(phone.service.status().scopeReapply).toBeGreaterThan(0)
    const commits = phone.service.store().state().commits.length
    expect((await phone.service.snapshot()).committed).toBeNull()
    const caught = await applyAll(phone)
    expect(caught.pending).toEqual([])
    expect(phone.db().characters[0].description).toBe('card v1')
    expect(phone.db().modules[0].name).toBe('모듈 v1')
    expect(phone.service.status().scopeReapply).toBe(0)
    expect((await phone.service.snapshot()).committed).toBeNull()
    expect(phone.service.store().state().commits.length).toBe(commits)
    // The tablet's next chat (pinned to card v1) is no dependency hold on the phone.
    const chat = tablet.db(); chat.characters[0].chats[0].message.push({ role: 'char', data: 'v1 카드의 답' }); tablet.save(chat)
    await tablet.service.snapshot(); await tablet.service.publish()
    const next = await applyAll(phone)
    expect(next.pending).toEqual([])
    expect(phone.db().characters[0].chats[0].message.at(-1).data).toBe('v1 카드의 답')
    expect(phone.service.status().localApply).toBe(0)
})

test('chats-only scope (9, Codex r1 #3): the owner key still counts — a chat kept here under another card waits as owner mismatch, and moving a chat to another card is published', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    // The phone keeps the same chat id under another card.
    const db = { ...phoneWithCard(), characters: [{ ...phoneWithCard().characters[0], chats: [] }, { chaId: 'other', type: 'character', name: '다른 카드', chatPage: 0, chats: [{ id: 'chat', name: '현재', note: '', localLore: [], message: [{ role: 'user', data: '다른 카드의 같은 id' }] }] }] }
    const phone = await chatsOnlyPhone(t, dav, 'scope9-phone', db)
    const plan = await applyAll(phone)
    expect(plan.pending).toEqual([expect.objectContaining({ root: 'play\nchat\nchat', reason: 'owner mismatch', characterId: 'card', localCharacterId: 'other' })])
    expect(phone.db().characters.find((c: any) => c.chaId === 'other').chats[0].message.at(-1).data).toBe('다른 카드의 같은 id')
    expect(phone.db().characters.find((c: any) => c.chaId === 'card').chats).toEqual([])
    // Sender side: a chats-only device that moves a chat to another card publishes it (same messages, new owner).
    await tablet.service.setSyncScope({ scope: 'chats' })
    const moved = tablet.db(); moved.characters.push({ chaId: 'card2', type: 'character', name: '둘째 카드', chatPage: 0, chats: moved.characters[0].chats }); moved.characters[0].chats = []; tablet.save(moved)
    const snap = await tablet.service.snapshot()
    expect(snap.committed).toMatchObject({ revisions: 1, tombstones: 0 })
    expect(pinsOf(headOf(tablet, 'play\nchat\nchat'))).toEqual({ 'pin:character:card2': CHATS_ONLY_PIN })
})

test('chats-only scope (10, Codex r1 #1, documented limit): commits recorded under all before the switch are still published as they were recorded; nothing new out of scope is added', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const edit = tablet.db(); edit.characters[0].description = 'recorded under all'; tablet.save(edit)
    await tablet.service.snapshot() // recorded, not yet published
    await tablet.service.setSyncScope({ scope: 'chats' })
    expect(tablet.service.status().sync.outbox.pending.length).toBe(1)
    await tablet.service.publish()
    expect(tablet.service.status().sync.outbox.pending.length).toBe(0)
    const phone = await device(t, dav, 'scope10-phone', EMPTY_DB()); phone.service.enable({ workspaceId: 'ws-fixture' })
    await applyAll(phone)
    expect(phone.db().characters[0].description).toBe('recorded under all')
    expect((await tablet.service.snapshot()).committed).toBeNull()
})
test('chats-only scope (11, Codex r2 #1/#4): a skipped root edited here before the switch back is recorded first (the snapshot is never held) and meets the NAS head as a conflict; the local value is never overwritten and the chat is not re-published for its pins', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await device(t, dav, 'scope11-phone', EMPTY_DB()); phone.service.enable({ workspaceId: 'ws-fixture' })
    await applyAll(phone)
    await phone.service.setSyncScope({ scope: 'chats' })
    const v1 = tablet.db(); v1.characters[0].description = 'card v1'; tablet.save(v1)
    await tablet.service.snapshot(); await tablet.service.publish()
    await applyAll(phone)
    const local = phone.db(); local.characters[0].description = 'phone content update'; phone.save(local) // changed here while in 'chats'
    await phone.service.setSyncScope({ scope: 'all' })
    expect(phone.service.status().scopeReapply).toBe(1)
    const snap = await phone.service.snapshot()
    expect(snap.committed).toMatchObject({ revisions: 1, tombstones: 0 })
    expect(lastCommitRoots(phone)).toEqual(['library/character/card']) // the edit, never the chat
    expect(phone.service.store().graph.classify('library\ncharacter\ncard').state).toBe('diverged')
    await phone.service.pull(); const plan = await phone.service.plan()
    expect(plan.empty).toBe(true)
    expect(plan.pending).toEqual([expect.objectContaining({ root: 'library\ncharacter\ncard', reason: 'diverged' })])
    expect(phone.db().characters[0].description).toBe('phone content update') // never overwritten
    expect((await phone.service.snapshot()).committed).toBeNull()
})
test('chats-only scope (12, Codex r2 #2): a phone that was chats-only from the start and has its own card, module and settings: switching to all records them first as its own values (conflicts to resolve), never overwritten by the NAS heads', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await chatsOnlyPhone(t, dav, 'scope12-phone', phoneWithCard())
    await applyAll(phone)
    await phone.service.setSyncScope({ scope: 'all' })
    const snap = await phone.service.snapshot()
    expect(snap.committed.tombstones).toBe(0)
    expect(lastCommitRoots(phone)).toEqual(expect.arrayContaining(['library/character/card', 'library/module/mod']))
    expect(lastCommitRoots(phone)).not.toContain('play/chat/chat')
    for (const key of ['library\ncharacter\ncard', 'library\nmodule\nmod']) expect(phone.service.store().graph.classify(key).state).toBe('diverged')
    await phone.service.pull(); const plan = await phone.service.plan()
    if (!plan.empty) { const db = applyPlanToDb(phone.db(), plan); await phone.service.arm(plan.transaction, echoOf(plan, structuredClone(db))); phone.save(db); await phone.service.finish(plan.transaction, true) }
    expect(plan.pending).toEqual(expect.arrayContaining([expect.objectContaining({ root: 'library\ncharacter\ncard', reason: 'diverged' }), expect.objectContaining({ root: 'library\nmodule\nmod', reason: 'diverged' })]))
    expect(phone.db().characters[0]).toMatchObject({ description: 'phone card', image: 'assets/phone-icon.png' })
    expect(phone.db().modules[0].name).toBe('폰 모듈'); expect(phone.db().aiModel).toBe('phone-model')
    expect(phone.db().characters[0].chats.map((c: any) => c.id)).toEqual(['chat'])
})

test('chats-only scope (13, Codex r2 #3): chats → all → chats before the skipped roots were applied takes exactly them out of the queue again; switching back queues them again', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await device(t, dav, 'scope13-phone', EMPTY_DB()); phone.service.enable({ workspaceId: 'ws-fixture' })
    await applyAll(phone)
    await phone.service.setSyncScope({ scope: 'chats' })
    const v1 = tablet.db(); v1.characters[0].description = 'card v1'; v1.modules[0].name = '모듈 v1'; tablet.save(v1)
    await tablet.service.snapshot(); await tablet.service.publish()
    await applyAll(phone)
    await phone.service.setSyncScope({ scope: 'all' })
    expect(phone.service.status().localApply).toBeGreaterThan(0)
    await phone.service.setSyncScope({ scope: 'chats' })
    expect(phone.service.status().localApply).toBe(0)
    expect(phone.service.status().scopeReapply).toBe(0)
    await phone.service.pull(); const plan = await phone.service.plan()
    expect(plan.empty).toBe(true)
    expect(phone.db().characters[0].description ?? '').toBe('')
    expect(phone.db().modules[0].name).toBe('모듈')
    // And back to 'all' once more: the same roots are queued again and applied.
    await phone.service.setSyncScope({ scope: 'all' })
    const caught = await applyAll(phone)
    expect(caught.pending).toEqual([])
    expect(phone.db().characters[0].description).toBe('card v1')
    expect(phone.db().modules[0].name).toBe('모듈 v1')
})
test('chats-only scope (14, Codex r3 #1): a user resolution of a re-queued root is the user\'s request from then on — a switch back to chats keeps it queued; only the roots the switch itself queued leave the queue', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const phone = await chatsOnlyPhone(t, dav, 'scope14-phone', phoneWithCard())
    await applyAll(phone)
    await phone.service.setSyncScope({ scope: 'all' })
    await phone.service.snapshot()
    const reapply = phone.service.status().scopeReapply, key = 'library\ncharacter\ncard'
    expect(reapply).toBeGreaterThan(1)
    const variants = phone.service.store().graph.classify(key).variants
    await phone.service.resolveConflict({ root: key, keep: variants[0][0] })
    expect(phone.service.status().scopeReapply).toBe(reapply - 1)
    await phone.service.setSyncScope({ scope: 'chats' })
    expect(phone.service.status().scopeReapply).toBe(0)
    expect(phone.service.status().localApply).toBe(1) // the resolved card stays queued
    await phone.service.pull(); const plan = await phone.service.plan()
    expect(plan.appliedRoots ?? []).toContain(key) // applied although the scope is 'chats': the user asked for it
    expect(plan.modules).toEqual([]); expect(plan.settings).toEqual({}) // nothing else out of scope
})
test('chats-only scope (15, 0.9.103-ver1 R21): a picture missing from a chats-only chat fails the cycle with the missing-media report like all, listing only that chat file; the missing card image is never read', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    await tablet.service.setSyncScope({ scope: 'chats' })
    const inlay = '12345678-abcd-4321-8abc-9876543210ac', cardImage = 'assets/' + 'c'.repeat(64) + '.png'
    const db = tablet.db()
    db.characters[0].image = cardImage
    db.characters[0].chats[0].message.push({ role: 'char', data: '{{inlay::' + inlay + '}}' })
    tablet.save(db)
    const reads = countExports(tablet)
    await expect(tablet.service.snapshot()).rejects.toMatchObject({ code: 'SNAPSHOT_MISSING', detail: { missingFiles: 1 } })
    expect(tablet.service.status().missingMedia).toMatchObject({ count: 1, files: [{ path: 'inlay/' + inlay }] })
    expect(reads.filter(k => k.startsWith('assets/'))).toEqual([])
    tablet.inlays.set(inlay, { data: Buffer.from('chat inlay fixture'), metadata: {} })
    expect((await tablet.service.snapshot()).committed).toMatchObject({ revisions: 1, tombstones: 0 })
    expect(lastCommitRoots(tablet)).toEqual(['play/chat/chat'])
})
// ---------------------------------------------------------------- 2026-11-27 「채팅만 NAS에 업로드」 (one upload, the scope stays) ----------------------------------------------------------------
test('chats-only upload once (16): an all-scope device whose module picture is missing uploads its chats only — no card/module/settings revision or tombstone, no card or module picture read, pins only the owner, the picture report stays, the scope stays all; over HTTP too', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const missingIcon = 'assets/' + 'd'.repeat(64) + '.png'
    const db = tablet.db()
    db.modules.push({ id: 'life', name: '라이프 모듈', lorebook: [], assets: [['icon', missingIcon, 'png']] })
    db.characters[0].description = 'card edited on the tablet'; db.aiModel = 'tablet-model'; db.pluginCustomStorage = { assetMaid: 'tablet forms' }
    db.characters[0].chats[0].message.push({ role: 'user', data: '태블릿에서 이어 쓴 턴' })
    tablet.save(db)
    // The ordinary upload still stops at the missing module picture (nothing recorded).
    await expect(tablet.service.snapshot()).rejects.toMatchObject({ code: 'SNAPSHOT_MISSING' })
    expect(tablet.service.status().missingMedia).toMatchObject({ count: 1 })
    const reads = countExports(tablet)
    const once = await tablet.service.snapshot({ chatsOnly: true })
    expect(once.committed).toMatchObject({ revisions: 1, tombstones: 0 })
    expect(once.chatsOnly).toBe(true); expect(once.missingMediaChecked).toBeUndefined() // the full picture report is not cleared by it
    expect(lastCommitRoots(tablet)).toEqual(['play/chat/chat'])
    expect(reads.filter(k => k.startsWith('assets/'))).toEqual([])
    expect(pinsOf(headOf(tablet, 'play\nchat\nchat'))).toEqual({ 'pin:character:card': CHATS_ONLY_PIN })
    expect(tablet.service.status()).toMatchObject({ syncScope: 'all', missingMedia: { count: 1 } })
    // Nothing more to record for chats; a card removed here is not a deletion for this upload either.
    const gone = tablet.db(); gone.characters[0].chats[0].message.push({ role: 'char', data: '한 턴 더' }); gone.modules = gone.modules.filter((m: any) => m.id !== 'mod'); tablet.save(gone)
    const routes = new Map<string, any>()
    tablet.service.registerRoutes({ get: (path: string, handler: any) => routes.set(path, handler), post: (path: string, handler: any) => routes.set(path, handler) }, { auth: async () => true, activeSession: () => true })
    let body: any; await routes.get('/api/nas-sync/snapshot')({ body: { scope: 'chats' } }, { json: (value: any) => { body = value } })
    expect(body.committed).toMatchObject({ revisions: 1, tombstones: 0 }); expect(body.chatsOnly).toBe(true)
    expect(lastCommitRoots(tablet)).toEqual(['play/chat/chat'])
    expect(tablet.service.store().graph.classify('library\nmodule\nmod').state).toBe('live')
    expect((await tablet.service.publish()).failed).toEqual([])
    // An all-scope PC of this version with the same card id but different card content takes the chat (no pin compared), keeps its card and settings.
    const pc = await device(t, dav, 'once16-pc', phoneWithCard()); pc.storage.kvSet('assets/phone-icon.png', Buffer.from('phone-icon-bytes')); pc.service.enable({ workspaceId: 'ws-fixture' })
    await pc.service.snapshot() // its own card and settings are recorded first (as every cycle does): they meet the tablet's as conflicts, never overwritten
    await pc.service.pull(); await settle(pc)
    const mine = pc.db()
    expect(mine.characters[0].chats.find((c: any) => c.id === 'chat').message.at(-1).data).toBe('한 턴 더')
    expect(mine.characters[0].description).toBe('phone card')
    expect(mine.pluginCustomStorage).not.toEqual({ assetMaid: 'tablet forms' }) // plugin storage never travels with a chats-only upload
    expect(mine.aiModel).toBe('phone-model')
    // Back on the tablet: once the picture is there, the ordinary upload records the card/module/settings edits as before and does not
    // publish the chat again for its pins.
    tablet.storage.kvSet(missingIcon, Buffer.from('life-icon'))
    const full = await tablet.service.snapshot()
    expect(full.committed.tombstones).toBe(1) // the module removed here is an ordinary deletion of the full upload
    expect(lastCommitRoots(tablet)).toEqual(expect.arrayContaining(['library/character/card', 'library/module/life', 'settings/group/provider-main', 'settings/group/pluginCustomStorage', 'library/module/mod (deleted)']))
    expect(lastCommitRoots(tablet)).not.toContain('play/chat/chat')
})
test('chats-only upload once (17): on a device already in chats scope it records like the ordinary chats-only snapshot (its own flight, serialized in the lane); on an all-scope device it never deletes a card removed here', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const gone = tablet.db(); gone.characters = []; tablet.save(gone)
    expect((await tablet.service.snapshot({ chatsOnly: true })).committed).toBeNull() // the card and its chat vanished here: nothing deleted
    expect(tombstoneCount(tablet)).toBe(0)
    await tablet.service.setSyncScope({ scope: 'chats' })
    const back = baseDb(); tablet.save(back)
    const edited = tablet.db(); edited.characters[0].chats[0].message.push({ role: 'user', data: '채팅만 범위의 새 턴' }); tablet.save(edited)
    const a = tablet.service.snapshot({ chatsOnly: true }), b = tablet.service.snapshot()
    expect(await a).toMatchObject({ chatsOnly: true, committed: { revisions: 1, tombstones: 0 } })
    expect((await b).committed).toBeNull() // the lane ran them one after the other; nothing was left for the second
    expect(lastCommitRoots(tablet)).toEqual(['play/chat/chat'])
})
test('chats-only upload once (19, Codex R1 #1): a restored backup is completed only by a full upload — the one-time chats-only upload refuses and leaves the restore mark and lineage as they were', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const lineage = structuredClone(tablet.service.state().lineage)
    tablet.service.markRestore({ source: 'backup-import', restoreId: 'once-restore', lineage })
    const db = tablet.db(); db.characters[0].chats[0].message.push({ role: 'user', data: '복원 뒤 턴' }); tablet.save(db)
    await expect(tablet.service.snapshot({ chatsOnly: true })).rejects.toMatchObject({ code: 'NAS_SYNC_RESTORE_FIRST' })
    expect(tablet.service.status().pendingRestore).toBeTruthy()
    expect(tablet.service.state().lineage).toEqual(lineage)
    expect((await tablet.service.snapshot()).provenance).toBe('restored-backup') // the full upload still completes the restore
    expect(tablet.service.status().pendingRestore).toBeNull()
})
test('chats-only upload once (20, Codex R1 #2): a scope change queued before it in the lane does not turn the request into a full snapshot', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    await tablet.service.setSyncScope({ scope: 'chats' })
    const db = tablet.db(); db.characters[0].description = 'card edited'; db.aiModel = 'other-model'; db.characters[0].chats[0].message.push({ role: 'user', data: '새 턴' }); tablet.save(db)
    const change = tablet.service.setSyncScope({ scope: 'all' }), once = tablet.service.snapshot({ chatsOnly: true })
    await change; const result = await once
    expect(tablet.service.status().syncScope).toBe('all')
    expect(result).toMatchObject({ chatsOnly: true, committed: { revisions: 1, tombstones: 0 } })
    expect(lastCommitRoots(tablet)).toEqual(['play/chat/chat'])
})
test('chats-only upload once (22, Codex R2 #1): with a cut picture list (more than 200 paths) repeated chats-only checks never raise the total', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav), inlay = '12345678-abcd-4321-8abc-9876543210ae'
    const icons = Array.from({ length: 201 }, (_, i) => ['i' + i, 'assets/' + i.toString(16).padStart(64, 'f') + '.png', 'png'])
    const db = tablet.db(); db.modules.push({ id: 'many', name: '그림 많은 모듈', lorebook: [], assets: icons }); db.characters[0].chats[0].message.push({ role: 'char', data: '{{inlay::' + inlay + '}}' }); tablet.save(db)
    await expect(tablet.service.snapshot()).rejects.toMatchObject({ code: 'SNAPSHOT_MISSING' })
    const full = tablet.service.status().missingMedia; expect(full.count).toBe(202); expect(full.files.length).toBe(200)
    for (let i = 0; i < 3; i++) await expect(tablet.service.snapshot({ chatsOnly: true })).rejects.toMatchObject({ code: 'SNAPSHOT_MISSING' })
    expect(tablet.service.status().missingMedia.count).toBe(202)
})
test('chats-only upload once (21, Codex R1 #3): when a chat picture is missing too, the picture report of the full check keeps its module picture and gains the chat one', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const moduleIcon = 'assets/' + 'e'.repeat(64) + '.png', inlay = '12345678-abcd-4321-8abc-9876543210ad'
    const db = tablet.db(); db.modules.push({ id: 'life', name: '라이프 모듈', lorebook: [], assets: [['icon', moduleIcon, 'png']] }); tablet.save(db)
    await expect(tablet.service.snapshot()).rejects.toMatchObject({ code: 'SNAPSHOT_MISSING' })
    expect(tablet.service.status().missingMedia).toMatchObject({ count: 1, files: [{ path: moduleIcon }] })
    const chat = tablet.db(); chat.characters[0].chats[0].message.push({ role: 'char', data: '{{inlay::' + inlay + '}}' }); tablet.save(chat)
    await expect(tablet.service.snapshot({ chatsOnly: true })).rejects.toMatchObject({ code: 'SNAPSHOT_MISSING', detail: { missingFiles: 1 } })
    expect(tablet.service.status().missingMedia).toMatchObject({ count: 2, files: [{ path: moduleIcon }, { path: 'inlay/' + inlay }] })
    await expect(tablet.service.snapshot({ chatsOnly: true })).rejects.toMatchObject({ code: 'SNAPSHOT_MISSING' }) // again: nothing counted twice
    expect(tablet.service.status().missingMedia).toMatchObject({ count: 2, files: [{ path: moduleIcon }, { path: 'inlay/' + inlay }] })
    // A full check rewrites the report as it finds it.
    tablet.inlays.set(inlay, { data: Buffer.from('chat inlay'), metadata: {} })
    await expect(tablet.service.snapshot()).rejects.toMatchObject({ code: 'SNAPSHOT_MISSING' })
    expect(tablet.service.status().missingMedia).toMatchObject({ count: 1, files: [{ path: moduleIcon }] })
})
test('chats-only upload once (18, the 11-26 PC case): a device that stopped uploading its settings (stale plugin storage on the NAS) and now uploads chats only never replaces a newer plugin storage elsewhere by any automatic cycle — the two values wait as a difference to choose', async t => {
    const dav = fixtureDav(), tablet = await seedTablet(t, dav)
    const tdb = tablet.db(); tdb.pluginCustomStorage = { lp_usage_stats: 1 }; tablet.save(tdb)
    await tablet.service.snapshot(); await tablet.service.publish()
    const pc = await device(t, dav, 'once18-pc', EMPTY_DB()); pc.storage.kvSet('assets/icon.png', Buffer.from('icon-bytes')); pc.service.enable({ workspaceId: 'ws-fixture' })
    await applyAll(pc)
    const p = pc.db(); p.pluginCustomStorage = { lp_usage_stats: 1, assetMaid: 'pc forms' }; pc.save(p)
    await pc.service.snapshot(); await pc.service.publish()
    // The tablet's own later plugin bookkeeping was recorded under all (old value on the NAS); then only its chats go up.
    const t2 = tablet.db(); t2.pluginCustomStorage = { lp_usage_stats: 2 }; tablet.save(t2)
    await tablet.service.snapshot(); await tablet.service.publish()
    const t3 = tablet.db(); t3.pluginCustomStorage = { lp_usage_stats: 3 }; t3.characters[0].chats[0].message.push({ role: 'user', data: '태블릿 새 턴' }); tablet.save(t3)
    expect((await tablet.service.snapshot({ chatsOnly: true })).committed).toMatchObject({ revisions: 1 }); await tablet.service.publish()
    for (let i = 0; i < 2; i++) { await pc.service.snapshot(); await pc.service.pull(); await settle(pc) }
    expect(pc.db().pluginCustomStorage).toEqual({ lp_usage_stats: 1, assetMaid: 'pc forms' })
    expect(pc.db().characters[0].chats[0].message.at(-1).data).toBe('태블릿 새 턴')
    expect((await pc.service.conflicts()).map((c: any) => c.root)).toContain('settings\ngroup\npluginCustomStorage')
})

test('only one active tab claims startup until the app server restarts', async t => {
    const d = await device(t, fixtureDav(), 'startup', { characters: [], personas: [], modules: [], plugins: [], botPresets: [] })
    function page(service: typeof d.service) {
        const routes = new Map<string, any>()
        service.registerRoutes({ get() {}, post: (path: string, handler: any) => routes.set(path, handler) },
            { auth: async () => true, activeSession: (req: any) => req.active })
        return async (active = true) => {
            let first
            await routes.get('/api/nas-sync/startup')({ active }, { json: (result: any) => { first = result.first } })
            return first
        }
    }
    const claim = page(d.service)
    expect(await claim(false)).toBeUndefined()
    expect(await Promise.all([claim(), claim()])).toEqual([true, false])
    expect(await claim()).toBe(false)
    expect(await page(d.make())()).toBe(true)
})
