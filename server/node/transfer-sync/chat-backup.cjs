'use strict';
/**
 * RisuBard 2026-12-07 「대화 NAS 백업」 (transfer-sync). User: 「동기화기능을 개선하자. pc, 테블릿, 스마트폰에서 같은 캐릭터 카드의 채팅을
 * 공유하고 싶어. 백업에서 버튼 하나 누르면 nas에 채팅내용만 저장되고, 이걸 테블릿, pc, 스마트폰에서 자유롭게 다운받고 싶어.」
 * Decisions: every chat of every character with its Bard memory/Wiki and save slots goes into ONE file (no card, card pictures,
 * modules, plugins, settings, Asset Maid turn pictures or other pictures); a chat this device already has is replaced by the NAS copy
 * and this device's copy (the chat, its memory/Wiki and its slots) stays in a local restore point that can be put back; a character
 * this device does not have is skipped; the automatic NAS sync keeps working as before.
 *
 * NAS: `.risubard-chat-backups/v1/<UTC stamp>-<id8>.risuchats` (ZIP: manifest.json, chats/<n>.json, blobs/<sha256>) and, written only
 * after the archive was verified on the NAS, `<same>.json` (the listing record). Network goes through the NAS sync WebDAV client
 * (temp PUT → GET hash check → MOVE without overwrite; hash-verified downloads) under its own namespace.
 *
 * Receiving follows the NAS sync apply contract (nas-sync-service.cjs plan → arm → client save → finish): the server never writes the
 * live database. prepare stages everything (nothing on this device changes), the client replaces/adds the chats in place and saves
 * them through the canonical save under this transaction (x-nas-sync-id, the NAS sync write gate), and finish verifies the saved chats,
 * then moves this device's memory folders of those chats into the restore point (moved, never deleted) and installs the received ones.
 * finish/hold/recovery are answered by the NAS sync routes (the service dispatches by transaction), so an interrupted apply is settled
 * by the client's startup recoverSync exactly like a sync apply. A revert is the same apply with the restore point as its source.
 */
require('sucrase/register/ts');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { join, dirname, basename, relative, isAbsolute, sep } = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const yauzl = require('yauzl');
const { ZipFile } = require('yazl');
const { atomicWriteJson, checksum: sha256 } = require('../file-store.cjs');
const { canonical, workspacePath } = require('../../../shared/play-set/protocol.ts');
const { sanitizeTransferChat, selectTransferGallery } = require('../../../shared/play-set/snapshot.ts');
const { hydrateSyncChat, CHAT_DISPLAY, collectReferences } = require('./nas-sync-projection.cjs');
const { createManifest } = require('./nas-sync-manifest.cjs');
const { resolveMemoryWorkspace } = require('../risubard-memory-workspace.ts');
const { resolveLegacySourceSnapshotWorkspace } = require('./legacy-source-workspace.ts');
const { saveStoreDirectory } = require('../risubard-memory-save-store.ts');
const { slotStorePages, absorbSlotTrees } = require('./slot-compat.cjs');
const { memorySaveWorkspaceId, listMemorySaveSlots } = require('../risubard-memory-save.ts');
// 2026-12-11 (ver8): the play-set receive's 「same character」 rule and its relink helpers, reused for a backup received into another character.
const { matchingCharacters } = require('../../../shared/play-set/characterChats.ts');
const { remapBardChat } = require('../../../shared/play-set/bardIdentity.ts');
const { sourceIdentityMap, relinkWorkspace } = require('./play-set-relink.cjs');
const { decodeMemorySaveChat, encodeMemorySaveChat } = require('../../../src/ts/risubard/memorySaveCodec.ts');
const { quickSaveId, autoSaveId } = require('../../../src/ts/risubard/memorySavePolicy.ts');

const CHAT_BACKUP_NAMESPACE = ['.risubard-chat-backups', 'v1'];
const FORMAT = 'risubard-chat-backup', VERSION = 1;
const ARCHIVE = /^(\d{8}T\d{6}Z-[a-f0-9]{8})\.risuchats$/, META = /^(\d{8}T\d{6}Z-[a-f0-9]{8})\.json$/;
const META_LIMIT = 4 * 1024 * 1024, MANIFEST_LIMIT = 64 * 1024 * 1024, EXTRACT_RESERVE = 64 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const KINDS = new Set(['pc', 'tablet', 'phone']);
// 2026-12-11 (ver9): this device's own id in its listing records (chat-backup/device.json), for 「올리면 이 기기의 예전 백업은 지워져요」.
const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const clone = value => JSON.parse(JSON.stringify(value));
const localHash = value => sha256(canonical(value, true));
const b64 = text => Buffer.from(String(text)).toString('base64url');
const unb64 = text => Buffer.from(text, 'base64url').toString('utf8');
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const damaged = detail => Object.assign(new Error('NAS의 대화 백업 파일이 손상됐어요. 이 기기의 자료는 바꾸지 않았어요. (' + detail + ')'), { code: 'CHAT_BACKUP_DAMAGED' });
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value);
const validSaveId = value => validId(value) && !/[\/\\]/.test(value);
const stampOf = at => new Date(at).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const keyOf = row => `${row.characterId}\n${row.chatId}`;
/** A chat that is not portable as a chat alone: an older play-set import keeps its live context (risuPlayContext, which the NAS sync
 *  projection also refuses), or the saved copy still says generation/Wiki rebuild is running. Such a chat is skipped and reported,
 *  never a reason to stop every other chat (Codex R1). */
const notPortable = chat => chat?.risuPlayContext ? 'play-context'
    : chat?.isStreaming || chat?.risuBardWikiReboot || (Array.isArray(chat?.bardPainter?.results) && chat.bardPainter.results.some(r => r?.compressionPending)) ? 'busy' : null; // Codex R2: Painter compression too
/** Codex R2: the client's rollback snapshot keys a chat as `<characterId>/<chatId>` (nasSync.ts captureBefore, shared with the sync
 *  apply), so an id with '/' is not received (reported) rather than changing that shared helper. Ids the app makes never contain it. */
const unsupportedId = (characterId, chatId) => /\//.test(characterId) || /\//.test(chatId);
/** Codex R1 (ver8): the id of a chat received into another character: fixed per (first chat = its first character and chat id, receiving
 *  character), UUID-shaped. The chat keeps that first pair as `risuChatBackupOrigin`, so every device derives the same id for it. */
/** Codex R3 (ver8): a quick or auto save slot is named after its chat (memorySavePolicy); it follows the chat to its id here, so quick load
 *  and the autosave rotation find it. Other slots keep their ids. */
const movedSaveId = (saveId, from, to) => {
    if (from === to) return saveId;
    if (saveId === quickSaveId(from)) return quickSaveId(to);
    const auto = chatId => autoSaveId(chatId, 1, 1, 1).slice(0, -1), rest = saveId.slice(auto(from).length);
    return saveId.startsWith(auto(from)) && /^\d+$/.test(rest) ? auto(to) + rest : saveId;
};
const movedChatId = (origin, target) => { const h = sha256(Buffer.from(`risubard-chat-backup\n${origin.chaId}\n${origin.chatId}\n${target}`)); return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${(8 | (parseInt(h[16], 16) & 3)).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`; };
const skippedRows = list => Array.isArray(list) ? list.slice(0, 500).filter(r => validId(r?.chaId) && validId(r?.chatId)).map(r => ({ chaId: r.chaId, chatId: r.chatId, name: String(r.name ?? '').slice(0, 200), reason: String(r.reason ?? '').slice(0, 40) })) : [];

function openZip(file) {
    return new Promise((resolve, reject) => yauzl.open(file, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true }, (error, zip) => error ? reject(error) : resolve(zip)));
}
/** Every archive member is written to `directory` (flat names) while hashed; nothing outside the expected names is accepted. The declared
 *  sizes (checked against the real ones by yauzl) may not add up to more than `limit` (default: free space minus a reserve). */
async function extractArchive(file, directory, { limit } = {}) {
    await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
    if (limit === undefined) { const space = await fsp.statfs(directory, { bigint: true }); limit = Number(space.bavail * space.bsize > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : space.bavail * space.bsize) - EXTRACT_RESERVE; }
    let zip, declared = 0;
    try { zip = await openZip(file); } catch (error) { throw damaged(error.message); }
    const found = new Map();
    try {
        await new Promise((resolve, reject) => {
            zip.on('error', reject); zip.on('end', resolve);
            zip.on('entry', entry => {
                (async () => {
                    const name = entry.fileName;
                    if (found.has(name) || !(name === 'manifest.json' || /^chats\/\d{1,9}\.json$/.test(name) || /^blobs\/[a-f0-9]{64}$/.test(name))) throw damaged('unexpected member ' + name);
                    if (name === 'manifest.json' && entry.uncompressedSize > MANIFEST_LIMIT) throw damaged('manifest size');
                    declared += entry.uncompressedSize;
                    if (!Number.isSafeInteger(declared) || declared > limit) throw Object.assign(new Error('백업을 풀 저장 공간이 부족하거나 파일 크기가 맞지 않아 받지 않았어요. 이 기기의 자료는 바꾸지 않았어요.'), { code: 'CHAT_BACKUP_DAMAGED' });
                    const target = join(directory, name.replace('/', '-'));
                    const stream = await new Promise((ok, fail) => zip.openReadStream(entry, (error, s) => error ? fail(error) : ok(s)));
                    const digest = createHash('sha256'); let bytes = 0;
                    await pipeline(stream, new Transform({ transform(chunk, _encoding, done) { digest.update(chunk); bytes += chunk.length; done(null, chunk); } }), fs.createWriteStream(target, { flags: 'wx', mode: 0o600 }));
                    found.set(name, { path: target, hash: digest.digest('hex'), bytes });
                    zip.readEntry();
                })().catch(reject);
            });
            zip.readEntry();
        });
    } catch (error) { throw error.code === 'CHAT_BACKUP_DAMAGED' ? error : damaged(error.message); }
    finally { zip.close(); }
    const manifestEntry = found.get('manifest.json');
    if (!manifestEntry) throw damaged('manifest missing');
    let manifest;
    try { manifest = JSON.parse(await fsp.readFile(manifestEntry.path, 'utf8')); } catch { throw damaged('manifest'); }
    const blob = hash => { const entry = found.get('blobs/' + hash); if (!HASH.test(hash) || !entry || entry.hash !== hash) throw damaged('blob ' + hash); return entry.path; };
    if (manifest?.format !== FORMAT || manifest.version !== VERSION || !Array.isArray(manifest.characters)) throw damaged('format');
    const chatIds = new Set(), usedEntries = new Set();
    for (const character of manifest.characters) {
        if (!validId(character?.chaId) || !Array.isArray(character.chats)) throw damaged('character');
        for (const chat of character.chats) {
            if (!validId(chat?.id) || chatIds.has(chat.id) || !/^chats\/\d{1,9}\.json$/.test(chat.entry ?? '') || usedEntries.has(chat.entry)) throw damaged('chat');
            chatIds.add(chat.id); usedEntries.add(chat.entry);
            const entry = found.get(chat.entry);
            if (!entry || entry.hash !== chat.hash || entry.bytes !== chat.bytes) throw damaged('chat ' + chat.id);
            const memory = object(chat.memory);
            if (!Array.isArray(memory.files) || !Array.isArray(memory.slots)) throw damaged('memory ' + chat.id);
            const files = list => { for (const file of list) { workspacePath(file?.path); blob(file.hash); } };
            files(memory.files);
            const saves = new Set();
            for (const slot of memory.slots) {
                if (!validSaveId(slot?.saveId) || saves.has(slot.saveId) || !Array.isArray(slot.files) || !Array.isArray(slot.pages)) throw damaged('slot');
                saves.add(slot.saveId); files(slot.files); for (const page of slot.pages) blob(page?.hash);
            }
        }
    }
    for (const [name, entry] of found) if (name.startsWith('blobs/') && entry.hash !== name.slice(6)) throw damaged(name);
    return { manifest, chatFile: entry => found.get(entry).path, blobFile: blob };
}
/** 2026-12-11 (ver8): the character of this device a backup character's chats go to by default. A card imported on each device by
 *  itself gets a new chaId there (the import makes one), so after the same chaId comes the play-set receive's same-card rule
 *  (matchingCharacters: a card received through 「캐릭터+대화 보내기」 keeps the sender's chaId as risuTransferOriginalId, either way
 *  round), then the same name, suggested only when exactly one character here has it. No suggestion = 「받지 않음」 on the screen. */
function matchCharacter(db, character) {
    if ((db?.characters ?? []).some(c => c?.chaId === character.chaId)) return { target: character.chaId, by: 'id', candidates: [character.chaId] };
    // Codex R1: a default never crosses a group and a single character (a listing record from ver7 has no kind: not filtered).
    const kind = c => validId(c?.chaId) && (!character.type || (c.type === 'group' ? 'group' : 'character') === character.type);
    for (const id of [character.chaId, character.originalId]) {
        if (!validId(id)) continue;
        const same = matchingCharacters(db, '', undefined, id).filter(kind);
        if (same.length) return { target: same.length === 1 ? same[0].chaId : null, by: same.length === 1 ? 'card' : null, candidates: same.map(c => c.chaId) };
    }
    const named = matchingCharacters(db, String(character.name ?? '').trim(), undefined, undefined).filter(kind);
    return { target: named.length === 1 ? named[0].chaId : null, by: named.length === 1 ? 'name' : null, candidates: named.map(c => c.chaId) };
}
function parseMeta(bytes, archive) {
    let meta;
    try { meta = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { return null; }
    if (meta?.format !== FORMAT || meta.version !== VERSION || meta.archive !== archive || !HASH.test(meta.sha256 ?? '') || !Number.isSafeInteger(meta.bytes) || meta.bytes < 1
        || !Number.isFinite(meta.createdAt) || !Array.isArray(meta.characters)) return null;
    return { name: archive, createdAt: meta.createdAt, device: { kind: KINDS.has(meta.device?.kind) ? meta.device.kind : 'pc', name: String(meta.device?.name ?? '').slice(0, 100), ...(DEVICE_ID.test(meta.device?.id ?? '') ? { id: meta.device.id } : {}) },
        characters: meta.characters.filter(c => validId(c?.chaId)).map(c => ({ chaId: c.chaId, name: String(c.name ?? '').slice(0, 200), chats: Number(c.chats) || 0, messages: Number(c.messages) || 0, ...(c.type === 'group' || c.type === 'character' ? { type: c.type } : {}), ...(validId(c.originalId) ? { originalId: c.originalId } : {}) })),
        characterCount: Number(meta.characterCount) || 0, chatCount: Number(meta.chatCount) || 0, memoryFiles: Number(meta.memoryFiles) || 0, bytes: meta.bytes, sha256: meta.sha256, skipped: skippedRows(meta.skipped) };
}
/** Same parent walk as play-set/nas-sync: every directory between root and path exists as a real directory (no links). */
async function safeParents(root, path) {
    const rel = relative(root, path);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw new Error('Chat backup path escapes storage');
    let current = root;
    for (const part of rel.split(sep).filter(Boolean)) {
        current = join(current, part); await fsp.mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error; });
        const stat = await fsp.lstat(current); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe chat backup directory');
    }
}
async function hashFile(path) { const digest = createHash('sha256'); for await (const chunk of fs.createReadStream(path)) digest.update(chunk); return digest.digest('hex'); }
/** Move a directory/file aside (never deleted); an earlier attempt that already moved it is accepted. */
async function moveAside(source, destination) {
    if (!fs.existsSync(source)) return false;
    if (fs.existsSync(destination)) throw new Error('Chat backup restore target already exists: ' + destination);
    await fsp.mkdir(dirname(destination), { recursive: true });
    await fsp.rename(source, destination);
    return true;
}
/** Copy the save-store pages a slot folder lists (Wiki pages; a schema-3 slot's chat blobs too) from `fromStore` to `toStore`, verified; existing pages are kept. */
async function copySlotPages(slotDirectory, fromStore, toStore) {
    for (const page of (await slotStorePages(slotDirectory)).pages) {
        const rel = join(page.hash.slice(0, 2), page.hash), target = join(toStore, rel);
        if (fs.existsSync(target)) { if (await hashFile(target) !== page.hash) throw new Error('Existing memory save page is damaged: ' + page.hash); continue; }
        const source = typeof fromStore === 'function' ? fromStore(page.hash) : join(fromStore, rel);
        await fsp.mkdir(dirname(target), { recursive: true });
        const part = target + '.part-' + randomUUID();
        try {
            await fsp.copyFile(source, part);
            if (await hashFile(part) !== page.hash) throw new Error('Memory save page copy is damaged: ' + page.hash);
            await fsp.rename(part, target);
        } finally { await fsp.rm(part, { force: true }); }
    }
}

function createChatBackup({ dataRoot, readDatabase, readColdChat = async () => null, readInlay = async () => null, memory, storage = null, remote, pinned = fn => fn(), exclusive = fn => fn(), blocked = async () => null, now = Date.now, deviceName = () => require('node:os').hostname() }) {
    const root = join(dataRoot, 'chat-backup');
    fs.mkdirSync(join(root, 'apply'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(join(root, 'restore'), { recursive: true, mode: 0o700 });
    const state = createManifest({ root, name: 'state.json', initial: { version: 1, active: null, held: [], applied: [], rolledBack: [], abandoned: [] } });
    const journalName = transaction => `apply/${transaction}.json`;
    const readJournal = transaction => { try { return JSON.parse(fs.readFileSync(join(root, journalName(transaction)), 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
    const writeJournal = journal => atomicWriteJson(root, journalName(journal.transaction), journal);
    const rel = path => relative(root, path).split(sep).join('/');
    const abs = path => join(root, ...path.split('/'));
    // A journal written before a crash whose pointer was not recorded is adopted (journal first, pointer second), like nas-sync.
    for (const name of fs.readdirSync(join(root, 'apply'))) {
        const m = /^([0-9a-f-]{36})\.json$/.exec(name); if (!m || state.get().active || state.get().held.some(h => h.transaction === m[1]) || (state.get().abandoned ?? []).some(a => a.transaction === m[1])) continue;
        if ([...state.get().applied, ...state.get().rolledBack].some(a => a.transaction === m[1])) { fs.rmSync(join(root, 'apply', name), { force: true }); fs.rmSync(join(root, 'apply', m[1]), { recursive: true, force: true }); continue; }
        try { const journal = readJournal(m[1]); state.transact(x => { x.active = { transaction: journal.transaction, phase: journal.phase }; }); } catch { /* unreadable journal stays for inspection */ }
    }
    // Codex R4: a set-aside that stopped after its journal left the adoption path but before it was recorded is recorded now (never resumed).
    for (const h of [...state.get().held]) if (!fs.existsSync(join(root, journalName(h.transaction))) && fs.existsSync(join(root, 'apply', h.transaction, 'set-aside-journal.json')))
        state.transact(x => { x.held = x.held.filter(e => e.transaction !== h.transaction); x.abandoned = [...(x.abandoned ?? []), { transaction: h.transaction, at: now() }].slice(-50); });
    // Codex R6: a staging folder without its journal (a receive or revert that stopped while it was being prepared, before its journal
    // was written) is this feature's own temporary copy and is removed at start; a set-aside one keeps its journal inside and stays.
    for (const name of fs.readdirSync(join(root, 'apply'))) {
        if (!/^[0-9a-f-]{36}$/.test(name) || fs.existsSync(join(root, 'apply', `${name}.json`)) || fs.existsSync(join(root, 'apply', name, 'set-aside-journal.json'))) continue;
        if (state.get().active?.transaction === name || state.get().held.some(h => h.transaction === name)) continue;
        fs.rmSync(join(root, 'apply', name), { recursive: true, force: true });
    }
    // Codex R7: an upload stopped by an exit or a crash leaves its packing folder (copies of chats and memory) under work/: this feature's
    // own upload-* folders are removed at start (the service is created once per process, before any upload can run).
    for (const name of fs.existsSync(join(root, 'work')) ? fs.readdirSync(join(root, 'work')) : []) if (/^upload-/.test(name)) fs.rmSync(join(root, 'work', name), { recursive: true, force: true });
    // Progress of the running upload/download (display only).
    let run = null;
    const track = stage => {
        const item = { stage, bytes: 0, bytesTotal: null, items: 0, itemsTotal: null, startedAt: now(), stageAt: now() };
        run = item;
        return {
            next(next, totals = {}) { Object.assign(item, { stage: next, bytes: 0, bytesTotal: totals.bytesTotal ?? null, items: 0, itemsTotal: totals.itemsTotal ?? null, stageAt: now() }); },
            add: (bytes = 0, items = 0) => { item.bytes = Math.max(0, item.bytes + bytes); item.items += items; },
            end() { if (run === item) run = null; },
        };
    };
    // Codex R8: chat backup work that runs outside the write gate (an upload, a receive/revert being prepared, 「이어서 마무리」/「정리」):
    // the PC server stop refuses while it runs (nas-sync-service assertWrite, stop routes only; ordinary writes are not affected).
    let working = 0;
    const counted = fn => async (...args) => { working++; try { return await fn(...args); } finally { working--; } };
    const busy = () => working > 0;
    const progress = () => run ? { stage: run.stage, bytes: run.bytes, bytesTotal: run.bytesTotal, items: run.items, itemsTotal: run.itemsTotal, elapsedMs: now() - run.startedAt } : null;

    // 2026-12-11 (ver9): this device's id for its NAS backups, made once and kept in this feature's folder (not the NAS sync identity:
    // this feature never reads or writes the sync store). An unreadable file gets a new id (older backups then stay; never a wrong removal).
    let ownId = null;
    const deviceId = () => {
        if (ownId) return ownId;
        try { const saved = JSON.parse(fs.readFileSync(join(root, 'device.json'), 'utf8')); if (DEVICE_ID.test(saved?.id ?? '')) return ownId = saved.id; }
        catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
        const id = randomUUID(); atomicWriteJson(root, 'device.json', { version: 1, id, createdAt: now() });
        return ownId = id;
    };
    // ver9: NAS backups a receive here is downloading now (prepare), so an upload's clean-up never removes them; and (Codex R1) the backup
    // the clean-up is removing right now, so a receive of it is refused until that removal ends (both checked and set synchronously).
    const receiving = new Map(), removing = new Set();
    /** ver9: names of NAS backups this device still uses (a receive being prepared, the active one, held ones); null = a journal could not be
     *  read (then nothing is removed). */
    function inUse() {
        const names = new Set(receiving.keys());
        for (const x of [state.get().active, ...state.get().held].filter(Boolean)) {
            let journal; try { journal = readJournal(x.transaction); } catch { return null; }
            if (!journal) return null;
            if (journal.kind === 'receive' && typeof journal.source?.name === 'string') names.add(journal.source.name);
        }
        return names;
    }
    const pending = () => !!state.get().active;
    const activeTransaction = () => { const active = state.get().active; return active && ['saving', 'committed'].includes(active.phase) ? active.transaction : undefined; };
    const owns = transaction => typeof transaction === 'string' && (state.get().active?.transaction === transaction || state.get().held.some(h => h.transaction === transaction)
        || state.get().applied.some(a => a.transaction === transaction) || state.get().rolledBack.some(a => a.transaction === transaction));
    const recovery = () => state.get().active ? [{ transaction: state.get().active.transaction, phase: state.get().active.phase, kind: 'chat-backup' }] : [];
    /** Codex R2: a receive the user held (startup recovery could not finish it) after the chats may have been saved: until the user resumes
     *  or explicitly sets it aside, the automatic sync neither snapshots nor applies (the chats and their memory may not match yet). */
    const heldBlocking = () => state.get().held.some(h => h.phase === 'saving' || h.phase === 'committed');
    async function assertIdle() {
        if (state.get().active) throw Object.assign(new Error('이전 대화 백업 받기를 아직 마무리하지 못했어요. 앱을 다시 열면 이어서 마무리해요.'), { code: 'CHAT_BACKUP_PENDING', status: 409 });
        if (heldBlocking()) throw Object.assign(new Error('마무리하지 못한 대화 백업 받기가 있어요. 「대화 NAS 백업」에서 이어서 마무리하거나 정리한 뒤 다시 해 주세요.'), { code: 'CHAT_BACKUP_HELD', status: 409 });
        const reason = await blocked();
        if (reason) throw Object.assign(new Error(reason), { code: 'CHAT_BACKUP_BLOCKED', status: 409 });
    }
    /** The chat as it travels: the NAS sync projection's chat treatment (cold body read, display-only fields and recorded request
     *  prompts dropped, gallery entries of other chats dropped). */
    async function portableChat(character, chat, chatIds) {
        let hydrated;
        try { hydrated = await hydrateSyncChat(character, chat, readColdChat); }
        catch (error) { throw Object.assign(new Error(`대화 본문을 읽지 못해 멈췄어요: ${character.name || character.chaId} / ${chat.name || chat.id} (${error.reason ?? error.message}). 원본은 바꾸지 않았어요.`), { code: error.code ?? 'CHAT_NOT_HYDRATED' }); }
        const value = clone(hydrated);
        for (const key of CHAT_DISPLAY) delete value[key];
        const owner = `characters/${character.chaId}/chats/${chat.id}`, excluded = [];
        sanitizeTransferChat(value, owner, excluded); selectTransferGallery(value, new Set(chatIds), owner, excluded, chat.id);
        return value;
    }
    const memoryOf = workspace => ({
        files: (workspace?.files ?? []).map(file => ({ path: file.path, hash: file.hash, bytes: file.bytes })),
        slots: (workspace?.slots ?? []).map(slot => ({ saveId: slot.sourceId, files: slot.files.map(file => ({ path: file.path, hash: file.hash, bytes: file.bytes })), pages: slot.pages.map(page => ({ hash: page.hash, bytes: page.bytes })) })),
    });
    const memoryKey = value => canonical({ files: [...value.files].map(f => [f.path, f.hash]).sort(), slots: [...value.slots].map(s => [s.saveId, [...s.files].map(f => [f.path, f.hash]).sort(), [...s.pages].map(p => p.hash).sort()]).sort() });

    // ------------------------------------------------------------------ upload ------------------------------------------------------------------
    /** Reads the saved database and memory (in the sync lane, so no write interleaves) into copies under `work`. */
    async function build(work, device, shown) {
        const db = await readDatabase(); if (!db) throw new Error('Database unavailable');
        const id = randomUUID(), createdAt = now();
        const manifest = { format: FORMAT, version: VERSION, id, createdAt, device, characters: [] };
        const blobs = new Map(), entries = [], cleanups = [], counts = [], skipped = [];
        const characters = (db.characters ?? []).filter(c => validId(c?.chaId) && (c.chats ?? []).some(chat => validId(chat?.id)));
        shown?.next('collect', { itemsTotal: characters.reduce((n, c) => n + c.chats.length, 0) });
        const cleanup = async () => { for (const done of cleanups) await done().catch(() => {}); };
        try {
            for (const character of characters) {
                const all = character.chats.filter(chat => validId(chat?.id)), chatIds = all.map(chat => chat.id), chats = [];
                for (const chat of all) { const reason = unsupportedId(character.chaId, chat.id) ? 'unsupported-id' : notPortable(chat); if (reason) skipped.push({ chaId: character.chaId, chatId: chat.id, name: String(chat.name ?? ''), reason }); else chats.push(chat); }
                if (!chats.length) continue;
                const capture = await memory.capturePlaySetMemory({ characterId: character.chaId, chatIds: chats.map(chat => chat.id), temporaryDirectory: work });
                cleanups.push(capture.cleanup);
                const entry = { chaId: character.chaId, name: String(character.name ?? ''), chats: [] };
                let messages = 0;
                for (const chat of chats) {
                    const value = await portableChat(character, chat, chatIds);
                    const bytes = Buffer.from(canonical(value)), name = `chats/${entries.length}.json`, path = join(work, `chat-${entries.length}.json`);
                    await fsp.writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
                    entries.push([name, path]);
                    const workspace = capture.workspaces.find(w => w.sourceChatId === chat.id);
                    const keep = file => { if (!blobs.has(file.hash)) blobs.set(file.hash, capture.blocks.get(file.entry)); };
                    for (const file of workspace?.files ?? []) keep(file);
                    for (const slot of workspace?.slots ?? []) { slot.files.forEach(keep); slot.pages.forEach(keep); }
                    const count = Array.isArray(value.message) ? value.message.length : 0; messages += count;
                    entry.chats.push({ id: chat.id, name: String(value.name ?? ''), entry: name, hash: sha256(bytes), bytes: bytes.length, messages: count, memory: memoryOf(workspace) });
                    shown?.add(0, 1);
                }
                manifest.characters.push(entry);
                counts.push({ chaId: entry.chaId, name: entry.name, chats: entry.chats.length, messages, type: character.type === 'group' ? 'group' : 'character', ...(validId(character.risuTransferOriginalId) ? { originalId: character.risuTransferOriginalId } : {}) }); // ver8: for the same-card match
            }
            if (!manifest.characters.length) throw Object.assign(new Error(skipped.length ? `올릴 수 있는 대화가 없어요. 건너뛴 대화 ${skipped.length}개(예전 방식으로 가져온 플레이 세트 대화이거나 생성·Wiki 정리 중으로 저장된 대화).` : '올릴 대화가 없어요.'), { code: 'CHAT_BACKUP_EMPTY' });
            manifest.skipped = skipped;
            return { manifest, entries, blobs, counts, cleanup };
        } catch (error) { await cleanup(); throw error; }
    }
    /** Packs collected copies outside the sync lane (ordinary saves go on meanwhile; nothing here reads live data). */
    async function pack({ manifest, entries, blobs, counts, cleanup }, work, shown) {
        try {
            shown?.next('pack');
            const archive = join(work, 'backup.risuchats'), zip = new ZipFile();
            const written = pipeline(zip.outputStream, fs.createWriteStream(archive, { flags: 'wx', mode: 0o600 }));
            written.catch(() => {});
            zip.addBuffer(Buffer.from(canonical(manifest)), 'manifest.json');
            for (const [name, path] of entries) zip.addFile(path, name);
            for (const [hash, path] of blobs) zip.addFile(path, `blobs/${hash}`);
            zip.end();
            await written;
            const bytes = (await fsp.stat(archive)).size, hash = await hashFile(archive);
            const { id, createdAt, device } = manifest, base = `${stampOf(createdAt)}-${id.slice(0, 8)}`;
            const meta = { format: FORMAT, version: VERSION, id, archive: `${base}.risuchats`, createdAt, device, characters: counts, characterCount: counts.length,
                chatCount: counts.reduce((n, c) => n + c.chats, 0), memoryFiles: blobs.size, bytes, sha256: hash, skipped: manifest.skipped };
            return { archive, base, meta };
        } finally { await cleanup(); }
    }
    let uploading = null;
    /** 「대화 NAS에 올리기」: one archive for every chat of every character + its listing record. Nothing on this device changes. */
    function upload({ device } = {}) {
        return uploading ??= (async () => {
            const host = String(deviceName() ?? '').trim();
            const who = { kind: KINDS.has(device?.kind) ? device.kind : 'pc', name: host && host !== 'localhost' ? host.slice(0, 100) : '', id: deviceId() };
            await fsp.mkdir(join(root, 'work'), { recursive: true, mode: 0o700 });
            await assertIdle(); // Codex R3: never while a receive is pending or held (its chats and memory may not match yet)
            const work = await fsp.mkdtemp(join(root, 'work', 'upload-'));
            const shown = track('collect');
            try {
                const built = await pack(await exclusive(async () => { await assertIdle(); return build(work, who, shown); }), work, shown);
                shown.next('upload', { bytesTotal: built.meta.bytes });
                const prune = await pinned(async () => {
                    const stored = await remote.putFile([built.meta.archive], built.archive, built.meta.sha256, {}, bytes => shown.add(bytes));
                    if (!['stored', 'exists-same'].includes(stored.state)) throw new Error('NAS에 같은 이름의 다른 파일이 있어 올리지 않았어요. 다시 눌러 주세요.');
                    shown.next('finish');
                    const record = await remote.putImmutable([`${built.base}.json`], Buffer.from(JSON.stringify(built.meta)));
                    if (!['stored', 'exists-same'].includes(record.state)) throw new Error('NAS에 같은 이름의 다른 목록 파일이 있어 올리지 않았어요. 다시 눌러 주세요.');
                    return pruneOwn(built.meta, who); // ver9: only after both are stored; never fails the upload
                });
                return { ...parseMeta(Buffer.from(JSON.stringify(built.meta)), built.meta.archive), prune };
            } finally { shown.end(); await fsp.rm(work, { recursive: true, force: true }); }
        })().finally(() => { uploading = null; });
    }
    /** ver9: whose backup a listed one is: 'mine' | 'unsure' | null (another device's).
     *  With a device id (ver9 on): the same id and the same name (the server host name; empty on Android). Codex R1: the kind is not compared
     *  (the screen that pressed the button sends it: a tablet browser on the PC server, a foldable); the id lives with this data folder, an
     *  Android app's data is never restored to another device (allowBackup=false) and a PC folder copied to another PC has another name.
     *  Without one (ver7/ver8 records), best effort: a non-empty same name, the same kind and at least one of its characters is a character
     *  of this device (cards imported per device get their own chaId). Codex R1: an empty name (Android) proves nothing (two tablets with
     *  full-scope sync share chaIds): such a record is 'unsure', left on the NAS and reported. */
    const ownership = (item, who, mine) => {
        if (item.device?.id) return item.device.id === who.id && item.device.name === who.name ? 'mine' : null;
        if (item.device?.kind !== who.kind || item.device.name !== who.name || !(item.characters ?? []).some(c => mine.has(c.chaId))) return null;
        return who.name ? 'mine' : 'unsure';
    };
    /** ver9 (거니 12/11: 「동기화 하면 기존목록을 없애고 새것만 남겨라」): after the new archive and its listing record are stored, both are read back
     *  from the NAS; only then this device's older backups go, each the same way as 「NAS에서 지우기」. Another device's backups, files without a
     *  readable listing record and backups a receive here still uses stay. Nothing here fails the upload: the result says what happened. */
    async function pruneOwn(meta, who) {
        const result = { removed: [], failed: [], kept: [], unsure: [] };
        try {
            if (await remote.verify([meta.archive], meta.sha256) !== 'ok') return { ...result, stopped: 'verify' };
            const record = await remote.get([meta.archive.replace(/\.risuchats$/, '.json')], META_LIMIT);
            if (!record || !Buffer.from(record).equals(Buffer.from(JSON.stringify(meta)))) return { ...result, stopped: 'verify' };
        } catch { return { ...result, stopped: 'verify' }; }
        let listed;
        try { listed = await listRemote(); } catch { return { ...result, stopped: 'list' }; }
        if (!listed.some(item => item.name === meta.archive && !item.damaged && item.sha256 === meta.sha256)) return { ...result, stopped: 'verify' };
        const db = await readDatabase().catch(() => null), mine = new Set((db?.characters ?? []).map(c => c?.chaId).filter(validId));
        for (const item of listed) {
            const owner = item.name === meta.archive || item.damaged ? null : ownership(item, who, mine);
            if (!owner) continue;
            if (owner === 'unsure') { result.unsure.push(item.name); continue; }
            // Codex R1: checked right before this removal and marked in the same synchronous step (a receive starting later is refused).
            const used = inUse();
            if (!used || used.has(item.name)) { result.kept.push(item.name); continue; }
            removing.add(item.name);
            try { await removeOne(item.name); result.removed.push(item.name); } catch { result.failed.push(item.name); } finally { removing.delete(item.name); }
        }
        return result;
    }
    /** NAS backups, newest first. A listing record that cannot be read is shown as damaged (so it can be removed). */
    async function listRemote() {
        const entries = await remote.list([]);
        const archives = new Set(entries.filter(e => !e.collection && ARCHIVE.test(e.name)).map(e => e.name));
        const out = [];
        // Codex R1: an archive without its listing record (an upload or a removal that stopped midway) is shown so it can be removed.
        const records = new Set(entries.filter(e => !e.collection && META.test(e.name)).map(e => e.name.replace(/\.json$/, '.risuchats')));
        for (const entry of entries) if (!entry.collection && ARCHIVE.test(entry.name) && !records.has(entry.name)) out.push({ name: entry.name, damaged: true, incomplete: true, createdAt: entry.modifiedAt ?? null });
        for (const entry of entries) {
            const m = !entry.collection && META.exec(entry.name); if (!m || !archives.has(`${m[1]}.risuchats`)) continue;
            const bytes = await remote.get([entry.name], META_LIMIT);
            const meta = bytes && parseMeta(bytes, `${m[1]}.risuchats`);
            out.push(meta ?? { name: `${m[1]}.risuchats`, damaged: true, createdAt: entry.modifiedAt ?? null });
        }
        return out.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || (a.name < b.name ? 1 : -1));
    }
    async function list() {
        const listed = await pinned(listRemote);
        // ver8: where each backup character's chats would go here (the panel's default choice); display only, prepare takes the user's choice.
        const db = await readDatabase().catch(() => null);
        if (db) for (const item of listed) for (const character of item.characters ?? []) character.match = matchCharacter(db, character);
        return listed;
    }
    /** User-confirmed deletion of one NAS backup: the listing record first, then the archive. */
    async function remove({ name, confirmed } = {}) {
        if (confirmed !== true) throw new Error('Removing requires confirmation');
        await pinned(() => removeOne(name));
        return { removed: name };
    }
    /** The listing record first, then the archive (a stop in between leaves a file listed without its record, removable again). */
    async function removeOne(name) {
        const m = ARCHIVE.exec(name ?? ''); if (!m) throw new Error('Invalid chat backup name');
        await remote.remove([`${m[1]}.json`]); await remote.remove([name]);
    }

    // ------------------------------------------------------------------ receive ------------------------------------------------------------------
    /** Missing pictures the received chats point to (not carried by design); display only. */
    async function missingMedia(chat) {
        const refs = collectReferences(chat, 'chat'), scope = object(chat.risuTransferMedia), missing = new Set();
        for (const alias of refs.assets) {
            const path = String(object(scope.resolvedAssets)[alias] ?? object(scope.assets)[alias] ?? alias);
            if (typeof storage?.kvGetUpdatedAt === 'function' && storage.kvGetUpdatedAt(path) === null) missing.add(path);
        }
        for (const alias of refs.inlays) {
            if (refs.placeholderInlays?.has(alias) && !refs.citedInlays?.has(alias)) continue;
            const id = String(object(scope.inlays)[alias] ?? alias);
            if (!id || id === '.' || id === '..' || /[\/\\\x00]/.test(id)) continue;
            if (!await readInlay(id).catch(() => null)) missing.add('inlay/' + id);
        }
        return missing;
    }
    const savedChat = (db, row) => (db.characters ?? []).find(c => c.chaId === row.characterId)?.chats?.find(ch => ch?.id === row.chatId);
    const rowsHash = (journal, db) => Object.fromEntries(journal.rows.map(row => { const chat = savedChat(db, row); return [keyOf(row), chat ? localHash(chat) : null]; }));
    const clientRows = async journal => Promise.all(journal.rows.map(async row => ({ characterId: row.characterId, action: row.action, name: row.name, chat: JSON.parse(await fsp.readFile(abs(row.chat), 'utf8')) })));
    /** Records the prepared plan (journal first, pointer second) and answers the client; an empty plan leaves nothing behind. */
    async function commitPlan(journal, staging) {
        if (!journal.rows.length) { await fsp.rm(staging, { recursive: true, force: true }); return { empty: true, summary: journal.summary }; }
        writeJournal(journal);
        state.transact(x => { x.active = { transaction: journal.transaction, phase: 'prepared' }; });
        return { transaction: journal.transaction, kind: journal.kind, chats: await clientRows(journal), summary: journal.summary };
    }
    /** Stage a memory item: this chat's workspace folder and its slot folders, built from `file(hash)` sources. */
    async function stageMemory(staging, index, mem, file) {
        const item = { ws: null, slots: [] };
        const write = async (directory, files) => { await fsp.mkdir(directory, { recursive: true, mode: 0o700 }); for (const f of files) { workspacePath(f.path); const target = join(directory, ...f.path.split('/')); await fsp.mkdir(dirname(target), { recursive: true }); await fsp.copyFile(file(f.hash), target); } };
        if (mem.files.length) { const directory = join(staging, 'ws', String(index)); await write(directory, mem.files); item.ws = rel(directory); }
        for (const [s, slot] of mem.slots.entries()) {
            const directory = join(staging, 'slot', `${index}-${s}`); await write(directory, slot.files);
            item.slots.push({ saveId: slot.saveId, dir: rel(directory), pages: slot.pages.map(page => ({ hash: page.hash, source: rel(file(page.hash)) })) });
        }
        await absorbSlotTrees(item.slots.map(slot => abs(slot.dir))); // the staged chat's complete slot set, before anything is installed
        return item;
    }
    /** 2026-12-11 (ver8): the memory of a chat received into another character: relinkWorkspace (the play-set receive's helper) writes
     *  relinked copies (Bard records' characterId, character-description evidence, slot chat speakers); the item has stageMemory's shape for
     *  the finish, and `memory` lists the relinked files the way memoryOf does, for the unchanged check. Chat and slot ids stay. */
    async function relinkMemory(directory, chat, file, identities, chatId, mark, from) {
        const block = f => ({ path: f.path, hash: f.hash, entry: f.hash, bytes: f.bytes });
        const mapped = await relinkWorkspace({ archive: { copyEntry: (hash, target) => fsp.copyFile(file(hash), target) }, directory, identities, destinationChatId: chatId, absorbTree: false,
            workspace: { files: chat.memory.files.map(block), slots: chat.memory.slots.map(slot => ({ sourceId: slot.saveId, files: slot.files.map(block), pages: slot.pages.map(page => ({ hash: page.hash, entry: page.hash, bytes: page.bytes })) })) } });
        // Codex R2: a save slot's chat carries the same origin mark as the chat, so loading the slot keeps the way back to the first chat.
        for (const slot of mapped.slots) {
            const bin = join(slot.directory, 'chat.bin');
            if (!fs.existsSync(bin)) continue;
            const saved = decodeMemorySaveChat(await fsp.readFile(bin));
            delete saved.risuChatBackupOrigin; if (mark) saved.risuChatBackupOrigin = mark;
            await fsp.writeFile(bin, Buffer.from(encodeMemorySaveChat(saved)));
        }
        const filesOf = async (dir, prefix = '', out = []) => {
            for (const item of await fsp.readdir(dir, { withFileTypes: true })) {
                const path = prefix ? `${prefix}/${item.name}` : item.name;
                if (item.isDirectory()) await filesOf(join(dir, item.name), path, out); else { const bytes = await fsp.readFile(join(dir, item.name)); out.push({ path, hash: sha256(bytes), bytes: bytes.length }); }
            }
            return out;
        };
        const memory = { files: await filesOf(mapped.current), slots: [] }, item = { ws: chat.memory.files.length ? rel(mapped.current) : null, slots: [] };
        for (const slot of mapped.slots) {
            memory.slots.push({ saveId: slot.saveId, files: await filesOf(slot.directory), pages: slot.pages.map(page => ({ hash: page.hash, bytes: page.size })) });
            item.slots.push({ saveId: slot.saveId, dir: rel(slot.directory), pages: slot.pages.map(page => ({ hash: page.hash, source: rel(join(directory, 'pages', page.hash.slice(0, 2), page.hash)) })) });
        }
        // `memory` is compared in wire shape (strict manifest + SAVE_TREE, like memoryOf); only the installed copy gets the tree folded back.
        await absorbSlotTrees(mapped.slots.map(slot => slot.directory));
        // Codex R1/R2: memory evidence that still names a lore entry of the first character (the receiving card has no such entry, e.g. lore
        // ids made by each device's import) is counted for the result line; the chat and its memory are received as they are.
        const scope = `lorebook:${encodeURIComponent('character:' + from)}:`;
        let unlinked = 0;
        const needle = Buffer.from(scope);
        const scan = async dir => { for (const item of await fsp.readdir(dir, { withFileTypes: true })) { const path = join(dir, item.name); if (item.isDirectory()) await scan(path); else if ((await fsp.readFile(path)).includes(needle)) unlinked++; } };
        await scan(directory);
        return { memory, item, unlinked };
    }
    /** 「이 기기로 받기」: download + verify (outside the lane), then plan against the saved database (inside it). Nothing changes here. */
    /** ver9: the backup being received is marked for the whole preparation (an upload's clean-up keeps it). */
    async function prepare(request = {}) {
        const name = String(request?.name ?? '');
        if (removing.has(name)) throw Object.assign(new Error('이 백업은 지금 NAS에서 정리하는 중이에요. 목록을 새로 고쳐 주세요.'), { code: 'CHAT_BACKUP_REMOVING', status: 409 });
        receiving.set(name, (receiving.get(name) ?? 0) + 1);
        try { return await prepareMarked(request); }
        finally { const n = (receiving.get(name) ?? 1) - 1; if (n > 0) receiving.set(name, n); else receiving.delete(name); }
    }
    async function prepareMarked({ name, characters: chosen, targets } = {}) {
        const m = ARCHIVE.exec(name ?? ''); if (!m) throw new Error('Invalid chat backup name');
        await assertIdle();
        const transaction = randomUUID(), staging = join(root, 'apply', transaction);
        await fsp.mkdir(staging, { recursive: true, mode: 0o700 });
        const shown = track('download');
        try {
            const raw = await pinned(() => remote.get([`${m[1]}.json`], META_LIMIT));
            const meta = raw && parseMeta(raw, name);
            if (!raw) throw new Error('NAS에서 이 백업을 찾지 못했어요. 목록을 새로 고쳐 주세요.');
            if (!meta) throw damaged('listing record');
            const space = await fsp.statfs(staging, { bigint: true });
            if (space.bavail * space.bsize < BigInt(meta.bytes) * 3n) throw new Error('이 기기의 저장 공간이 부족해 받지 못했어요.');
            shown.next('download', { bytesTotal: meta.bytes });
            const file = join(staging, 'incoming.risuchats');
            // Codex R2: the download stops as soon as it is larger than its listing record says (the space check above used that size).
            let received = 0;
            const count = bytes => { received += bytes; if (received > meta.bytes) throw damaged('archive larger than its listing record'); shown.add(bytes); };
            try { if (!await pinned(() => remote.getToFile([name], file, meta.sha256, count))) throw new Error('NAS에서 이 백업 파일을 찾지 못했어요. 목록을 새로 고쳐 주세요.'); }
            catch (error) { throw error.code === 'CHAT_BACKUP_DAMAGED' ? error : /hash mismatch/i.test(error.message) ? damaged('archive hash') : error; }
            if ((await fsp.stat(file)).size !== meta.bytes) throw damaged('archive size');
            shown.next('verify');
            const opened = await extractArchive(file, join(staging, 'x'));
            await fsp.rm(file, { force: true });
            shown.next('check');
            return await exclusive(async () => {
                await assertIdle();
                const db = await readDatabase(); if (!db) throw new Error('Database unavailable');
                const want = Array.isArray(chosen) ? new Set(chosen.map(String)) : null;
                // ver8: `targets` = { backup chaId: chaId of this device | null (받지 않음) } from the panel; a character it does not name keeps the old rule (the same chaId only).
                const picks = targets && typeof targets === 'object' && !Array.isArray(targets) ? targets : null;
                // Codex R1: save slot ids already taken by a row of this plan, per receiving character (two backup characters may go to one)
                const reservedSlots = new Map(), planned = new Set();
                const owners = new Map();
                for (const c of db.characters ?? []) for (const ch of c.chats ?? []) if (validId(ch?.id)) owners.set(ch.id, c.chaId);
                const summary = { name, device: meta.device, createdAt: meta.createdAt, replaced: 0, added: 0, unchanged: 0, notSelected: 0, skippedCharacters: [], skippedChats: [], missingMedia: 0, received: [] };
                const rows = [], prepared = {}, missing = new Set(), cleanups = [], work = join(staging, 'check');
                await fsp.mkdir(work, { recursive: true });
                try {
                    for (const entry of opened.manifest.characters) {
                        if (want && !want.has(entry.chaId)) { summary.notSelected += entry.chats.length; continue; }
                        const pick = picks && Object.hasOwn(picks, entry.chaId) ? picks[entry.chaId] : undefined;
                        if (pick === null || pick === '') { summary.notSelected += entry.chats.length; continue; }
                        if (pick !== undefined && !(validId(pick) && (db.characters ?? []).some(c => c.chaId === pick))) throw Object.assign(new Error('고른 캐릭터가 이 기기에 없어요. 목록을 새로 고쳐 다시 골라 주세요.'), { code: 'CHAT_BACKUP_TARGET', status: 409 });
                        const local = (db.characters ?? []).find(c => c.chaId === (pick ?? entry.chaId));
                        if (!local) { summary.skippedCharacters.push({ chaId: entry.chaId, name: String(entry.name ?? ''), chats: entry.chats.length }); continue; }
                        const target = local.chaId, moved = target !== entry.chaId, taken = summary.replaced + summary.added + summary.unchanged;
                        const localIds = (local.chats ?? []).map(c => c?.id).filter(validId);
                        // Codex R1 (ver8): the chat id each backup chat has here. Into the same character: its own id (ver7). Into another character:
                        // the id movedChatId fixes per (first chat, receiving character), as the play-set receive gives received chats ids of
                        // this device: no chat id is ever owned by two characters across devices (the full-scope NAS sync flipped both cards'
                        // chat lists forever), receiving again finds it, and the way back to the first character lands on the first chat.
                        const idOf = new Map(), originOf = new Map();
                        for (const chat of entry.chats) {
                            let origin = { chaId: entry.chaId, chatId: chat.id };
                            if (moved) try {
                                const mark = object(object(JSON.parse(await fsp.readFile(opened.chatFile(chat.entry), 'utf8'))).risuChatBackupOrigin);
                                if (validId(mark.chaId) && validId(mark.chatId) && movedChatId(mark, entry.chaId) === chat.id) origin = { chaId: mark.chaId, chatId: mark.chatId }; // Codex R2: only on the chat it was made for
                            } catch { /* refused as damaged below */ }
                            originOf.set(chat.id, origin);
                            idOf.set(chat.id, !moved ? chat.id : origin.chaId === target ? origin.chatId : movedChatId(origin, target));
                        }
                        const chatIds = new Map(entry.chats.map(chat => [chat.id, idOf.get(chat.id)])); // Codex R2: all of them, for the relink
                        const held = new Map();
                        for (const chat of entry.chats) if (owners.get(idOf.get(chat.id)) === target) { const reason = notPortable(local.chats.find(c => c?.id === idOf.get(chat.id))); if (reason) held.set(chat.id, reason); }
                        const both = entry.chats.filter(chat => owners.get(idOf.get(chat.id)) === target && !held.has(chat.id));
                        const capture = both.length ? await memory.capturePlaySetMemory({ characterId: target, chatIds: both.map(c => idOf.get(c.id)), temporaryDirectory: work }) : null;
                        if (capture) cleanups.push(capture.cleanup);
                        // A save slot keeps its id across devices; one that already belongs to another chat here is never overwritten.
                        const slotOwners = new Map();
                        for (const chatId of localIds) for (const slot of await listMemorySaveSlots({ userDataDirectory: dataRoot, characterId: target, sourceChatId: chatId })) slotOwners.set(slot.saveId, chatId);
                        for (const chat of entry.chats) {
                            const id = idOf.get(chat.id), owner = owners.get(id), slotId = saveId => movedSaveId(saveId, chat.id, id);
                            if (owner && owner !== target) { summary.skippedChats.push({ characterId: entry.chaId, chatId: chat.id, name: chat.name, reason: 'other-character' }); continue; }
                            if (planned.has(id)) { summary.skippedChats.push({ characterId: entry.chaId, chatId: chat.id, name: chat.name, reason: 'twice' }); continue; } // Codex R1: one chat here, one row
                            if (held.has(chat.id)) { summary.skippedChats.push({ characterId: entry.chaId, chatId: chat.id, name: chat.name, reason: held.get(chat.id) }); continue; }
                            if (unsupportedId(target, id)) { summary.skippedChats.push({ characterId: entry.chaId, chatId: chat.id, name: chat.name, reason: 'unsupported-id' }); continue; }
                            if (chat.memory.slots.some(slot => (slotOwners.has(slotId(slot.saveId)) && slotOwners.get(slotId(slot.saveId)) !== id) || (reservedSlots.has(`${target}\n${slotId(slot.saveId)}`) && reservedSlots.get(`${target}\n${slotId(slot.saveId)}`) !== id))) { summary.skippedChats.push({ characterId: entry.chaId, chatId: chat.id, name: chat.name, reason: 'slot-conflict' }); continue; }
                            let incoming = JSON.parse(await fsp.readFile(opened.chatFile(chat.entry), 'utf8'));
                            if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming) || incoming.id !== chat.id || !Array.isArray(incoming.message)) throw damaged('chat ' + chat.id);
                            planned.add(id);
                            let chatFile = opened.chatFile(chat.entry), chatHash = chat.hash, moving = null;
                            if (moved) {
                                // ver8: received into another character here: the chat (its id, speakers, Bard structures) and its memory are relinked to it
                                // with the play-set receive's helpers, so the chat, its memory, Wiki and slots belong to that character. Slot ids stay.
                                const identities = { characters: new Map([[entry.chaId, target]]), chats: chatIds, slots: new Map(chat.memory.slots.map(slot => [slot.saveId, slotId(slot.saveId)])), sources: new Map(), inlays: new Map(), assets: new Map(), hashes: new Map() };
                                sourceIdentityMap({ chaId: entry.chaId, desc: local.desc, globalLore: local.globalLore }, [incoming], target, identities);
                                const origin = originOf.get(chat.id), home = origin.chaId === target && origin.chatId === id, mark = home ? null : origin;
                                incoming = remapBardChat(incoming, identities);
                                delete incoming.risuChatBackupOrigin;
                                if (mark) incoming.risuChatBackupOrigin = mark; // back in its first character it is that chat again
                                const bytes = Buffer.from(canonical(incoming)), at = chat.entry.replace(/\D/g, '');
                                chatFile = join(staging, `moved-${at}.json`); chatHash = sha256(bytes);
                                await fsp.writeFile(chatFile, bytes, { flag: 'wx', mode: 0o600 });
                                moving = await relinkMemory(join(staging, `moved-${at}`), chat, opened.blobFile, identities, id, mark, entry.chaId);
                            }
                            const existing = owner ? local.chats.find(c => c?.id === id) : undefined;
                            if (existing) {
                                let same = false;
                                try { same = sha256(Buffer.from(canonical(await portableChat(local, existing, localIds)))) === chatHash && memoryKey(memoryOf(capture.workspaces.find(w => w.sourceChatId === id))) === memoryKey(moving ? moving.memory : chat.memory); }
                                catch { same = false; } // an unreadable local body is replaced (its raw record stays in the restore point)
                                if (same) { summary.unchanged++; continue; }
                            }
                            const index = rows.length, row = { characterId: target, chatId: id, name: String(incoming.name ?? chat.name ?? ''), action: existing ? 'replace' : 'add', chat: rel(chatFile), original: null };
                            // The restore point keeps the chat with its body read (a cold-stored body is resolved), so a revert never depends on it.
                            if (existing) { const path = join(staging, `original-${index}.json`); await fsp.writeFile(path, JSON.stringify(await hydrateSyncChat(local, existing, readColdChat).catch(() => existing)), { flag: 'wx', mode: 0o600 }); row.original = rel(path); }
                            row.memory = moving ? moving.item : await stageMemory(staging, index, chat.memory, opened.blobFile);
                            for (const item of await missingMedia(incoming)) missing.add(item);
                            prepared[keyOf(row)] = existing ? localHash(existing) : null;
                            rows.push(row); summary[existing ? 'replaced' : 'added']++;
                            for (const slot of chat.memory.slots) reservedSlots.set(`${target}\n${slotId(slot.saveId)}`, id);
                            if (moving?.unlinked) summary.unlinked = (summary.unlinked ?? 0) + moving.unlinked;
                        }
                        const got = summary.replaced + summary.added + summary.unchanged - taken;
                        if (got) summary.received.push({ chaId: entry.chaId, name: String(entry.name ?? ''), target, targetName: String(local.name ?? ''), chats: got });
                    }
                } finally { for (const cleanup of cleanups) await cleanup().catch(() => {}); await fsp.rm(work, { recursive: true, force: true }); }
                summary.missingMedia = missing.size;
                return commitPlan({ transaction, kind: 'receive', phase: 'prepared', createdAt: now(), source: { name, device: meta.device, createdAt: meta.createdAt }, rows, prepared, summary, progress: {} }, staging);
            });
        } catch (error) { await fsp.rm(staging, { recursive: true, force: true }); throw error; }
        finally { shown.end(); }
    }
    /** 「되돌리기」: the chats this restore point replaced go back to its copies (their memory, Wiki and slots too). Chats it added stay. */
    async function revert({ id } = {}) {
        if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid restore point');
        await assertIdle();
        return exclusive(async () => {
            await assertIdle();
            const point = readRestore(id);
            if (!point || !['applied', 'abandoned'].includes(point.state)) throw new Error('되돌릴 수 없는 백업이에요. 목록을 새로 고쳐 주세요.');
            const db = await readDatabase(); if (!db) throw new Error('Database unavailable');
            const transaction = randomUUID(), staging = join(root, 'apply', transaction);
            await fsp.mkdir(staging, { recursive: true, mode: 0o700 });
            try {
                const summary = { restore: id, replaced: 0, added: 0, unchanged: 0, notSelected: 0, skippedCharacters: [], skippedChats: [], missingMedia: 0 };
                const rows = [], prepared = {}, pointDir = join(root, 'restore', id);
                // Codex R6/R7: refused before anything large is written when this device has no room for what this revert writes, counted
                // from what it will do: the original chats it keeps (written first, so the free space below already reflects them), the
                // pieces it copies (only the rows it takes, only the places it swaps) and the pages of this device's slots that its finish
                // copies into its own restore point. A refusal leaves this device as it was (its staging folder goes).
                const sizeOf = async path => { let stat; try { stat = await fsp.lstat(path); } catch (error) { if (error.code === 'ENOENT') return 0; throw error; } if (!stat.isDirectory()) return stat.size; let n = 0; for (const name of await fsp.readdir(path)) n += await sizeOf(join(path, name)); return n; };
                const livePages = async (characterId, chatId, parts) => {
                    const slots = parts ? parts.filter(key => key.startsWith('slots/')).map(key => ({ saveId: unb64(key.slice(6)) })) : await listMemorySaveSlots({ userDataDirectory: dataRoot, characterId, sourceChatId: chatId });
                    const seen = new Set(); let n = 0;
                    for (const slot of slots) {
                        const slotDir = resolveMemoryWorkspace(dataRoot, characterId, memorySaveWorkspaceId(slot.saveId)).directory;
                        for (const page of (await slotStorePages(slotDir)).pages) if (!seen.has(page.hash)) { seen.add(page.hash); n += await sizeOf(join(saveStoreDirectory(slotDir), page.hash.slice(0, 2), page.hash)); }
                    }
                    return n;
                };
                const owners = new Map(); for (const c of db.characters ?? []) for (const ch of c.chats ?? []) if (validId(ch?.id)) owners.set(ch.id, c.chaId);
                const plans = [], restoredPages = new Set(); let need = 0; // Codex R9: one count per live store and page across the whole revert
                for (const [i, entry] of point.rows.entries()) {
                    if (entry.action !== 'replace' || !fs.existsSync(join(pointDir, 'chats', `${i}.json`))) continue; // a set-aside point may lack a copy
                    const local = (db.characters ?? []).find(c => c.chaId === entry.characterId);
                    if (!local) { summary.skippedCharacters.push({ chaId: entry.characterId, name: '', chats: 1 }); continue; }
                    const owner = owners.get(entry.chatId);
                    if (owner && owner !== entry.characterId) { summary.skippedChats.push({ characterId: entry.characterId, chatId: entry.chatId, name: entry.name, reason: 'other-character' }); continue; }
                    const existing = owner ? local.chats.find(c => c?.id === entry.chatId) : undefined;
                    if (existing && notPortable(existing)) { summary.skippedChats.push({ characterId: entry.characterId, chatId: entry.chatId, name: entry.name, reason: notPortable(existing) }); continue; }
                    const index = plans.length, plan = { i, entry, existing, original: null, parts: null, ws: null, legacy: [], slots: [] };
                    if (existing) { const path = join(staging, `original-${index}.json`); await fsp.writeFile(path, JSON.stringify(await hydrateSyncChat(local, existing, readColdChat).catch(() => existing)), { flag: 'wx', mode: 0o600 }); plan.original = rel(path); }
                    // Codex R2: a receive set aside before its memory moved left this chat's memory as it was; the revert keeps it there.
                    if (entry.memoryKept !== true) {
                        // Codex R4/R5: a point keeping only some pieces lists them (memoryParts); only those places are swapped.
                        const aside = join(pointDir, 'memory', String(i)), parts = Array.isArray(entry.memoryParts) ? entry.memoryParts : null, wanted = key => !parts || parts.includes(key);
                        plan.parts = parts;
                        if (wanted('current') && fs.existsSync(join(aside, 'current'))) plan.ws = join(aside, 'current');
                        // Codex R1: the legacy fallback files a receive moved aside go back to their own place too.
                        for (const name of fs.existsSync(join(aside, 'legacy')) ? (await fsp.readdir(join(aside, 'legacy'))).sort() : []) if (wanted(`legacy/${name}`)) plan.legacy.push(name);
                        for (const name of fs.existsSync(join(aside, 'slots')) ? (await fsp.readdir(join(aside, 'slots'))).sort() : []) if (wanted(`slots/${name}`)) plan.slots.push(name);
                        for (const path of [plan.ws, ...plan.legacy.map(name => join(aside, 'legacy', name)), ...plan.slots.map(name => join(aside, 'slots', name))]) if (path) need += await sizeOf(path);
                        // Codex R8: the finish also copies a restored slot's pages the live store no longer has back into it (from the point;
                        // each page is written as a .part file and renamed into place, so it takes its own size once).
                        for (const name of plan.slots) {
                            const store = saveStoreDirectory(resolveMemoryWorkspace(dataRoot, entry.characterId, memorySaveWorkspaceId(unb64(name))).directory);
                            for (const page of (await slotStorePages(join(aside, 'slots', name))).pages) { const live = join(store, page.hash.slice(0, 2), page.hash); if (!restoredPages.has(live)) { restoredPages.add(live); if (!fs.existsSync(live)) need += await sizeOf(join(aside, 'save-store', page.hash.slice(0, 2), page.hash)); } }
                        }
                        need += await livePages(entry.characterId, entry.chatId, parts);
                    }
                    plans.push(plan);
                }
                const space = await fsp.statfs(staging, { bigint: true });
                if (space.bavail * space.bsize < BigInt(need) + BigInt(EXTRACT_RESERVE)) throw Object.assign(new Error('이 기기의 저장 공간이 부족해 되돌리지 못했어요. 이 기기의 자료는 바꾸지 않았어요.'), { code: 'CHAT_BACKUP_SPACE', status: 409 });
                for (const plan of plans) {
                    const { i, entry, existing } = plan, index = rows.length, aside = join(pointDir, 'memory', String(i));
                    const row = { characterId: entry.characterId, chatId: entry.chatId, name: entry.name, action: existing ? 'replace' : 'add', chat: `restore/${id}/chats/${i}.json`, original: plan.original };
                    if (entry.memoryKept === true) { row.memory = null; prepared[keyOf(row)] = existing ? localHash(existing) : null; rows.push(row); summary[existing ? 'replaced' : 'added']++; continue; }
                    // Codex R5: the point's pieces are copied into this revert's staging and installed from there, so the point itself
                    // never loses them, whatever happens to this revert.
                    const copy = async (from, name) => { const to = join(staging, 'memory', String(index), name); await fsp.mkdir(dirname(to), { recursive: true }); await fsp.cp(from, to, { recursive: true, errorOnExist: true, force: false }); return rel(to); };
                    const item = { ws: plan.ws ? await copy(plan.ws, 'current') : null, slots: [], legacy: [] };
                    for (const name of plan.legacy) item.legacy.push({ name, source: await copy(join(aside, 'legacy', name), `legacy/${name}`) });
                    for (const name of plan.slots) {
                        const dir = join(aside, 'slots', name);
                        const pages = (await slotStorePages(dir)).pages.map(page => ({ hash: page.hash, source: rel(join(aside, 'save-store', page.hash.slice(0, 2), page.hash)) }));
                        item.slots.push({ saveId: unb64(name), dir: await copy(dir, `slots/${name}`), pages });
                    }
                    row.memory = plan.parts ? { ...item, parts: plan.parts } : item;
                    prepared[keyOf(row)] = existing ? localHash(existing) : null;
                    rows.push(row); summary[existing ? 'replaced' : 'added']++;
                }
                return await commitPlan({ transaction, kind: 'revert', phase: 'prepared', createdAt: now(), source: { restore: id, name: point.source?.name ?? null, device: point.source?.device ?? null, createdAt: point.createdAt }, rows, prepared, summary, progress: {} }, staging);
            } catch (error) { await fsp.rm(staging, { recursive: true, force: true }); throw error; }
        });
    }
    /** Client echo of the chats it will save; only hashes are kept. Moves the write gate to this transaction. */
    function arm(transaction, echo = {}) {
        return exclusive(async () => {
            const journal = state.get().active?.transaction === transaction ? readJournal(transaction) : null;
            if (!journal || journal.phase !== 'prepared') throw new Error('Chat backup apply preparation expired');
            journal.baseline = rowsHash(journal, await readDatabase());
            if (canonical(journal.baseline, true) !== canonical(journal.prepared, true)) throw Object.assign(new Error('받기를 준비하는 동안 이 기기의 대화가 바뀌었어요. 다시 받아 주세요.'), { code: 'CHAT_BACKUP_REPLAN', status: 409 });
            const chats = echo.chats ?? [];
            if (chats.length !== journal.rows.length || chats.some((row, i) => row.characterId !== journal.rows[i].characterId || row.chat?.id !== journal.rows[i].chatId)) throw new Error('Chat backup apply identity changed');
            journal.expected = chats.map(row => ({ characterId: row.characterId, chatId: row.chat.id, fields: Object.keys(row.chat), hash: localHash(row.chat) }));
            journal.phase = 'saving'; writeJournal(journal); state.transact(x => { x.active.phase = 'saving'; });
            return { ready: true };
        });
    }
    const verifySaved = (journal, db) => !!journal.expected && journal.expected.every(x => { const chat = savedChat(db, x); return chat && !x.fields.some(f => chat[f] === undefined) && localHash(Object.fromEntries(x.fields.map(f => [f, chat[f]]))) === x.hash; });
    const readRestore = id => { try { return JSON.parse(fs.readFileSync(join(root, 'restore', id, 'restore.json'), 'utf8')); } catch { return null; } };
    /** Saved state verified → memory installed (current folders moved into the restore point first). Each step is recorded, so a
     *  crash anywhere resumes here. Not saved and provably untouched → released. Anything else keeps the journal and the write gate. */
    const finish = (transaction, confirmed = false) => exclusive(() => finishInner(transaction, confirmed));
    async function finishInner(transaction, confirmed) {
        {
            const done = state.get().applied.find(a => a.transaction === transaction);
            if (done) return { state: 'applied', transaction, chats: done.chats, pending: [], keptDeletions: [], restore: done.restore, summary: done.summary, completedAt: done.at };
            if (state.get().rolledBack.some(a => a.transaction === transaction)) return { state: 'rolled-back', transaction };
            const journal = state.get().active?.transaction === transaction ? readJournal(transaction) : null;
            if (!journal) { if (confirmed) throw new Error('No chat backup apply is pending'); return { state: 'idle' }; }
            const staging = join(root, 'apply', transaction);
            if (journal.phase === 'prepared' || journal.phase === 'saving') {
                const db = await readDatabase();
                if (journal.phase === 'saving' && verifySaved(journal, db)) { journal.phase = 'committed'; writeJournal(journal); state.transact(x => { x.active.phase = 'committed'; }); }
                else {
                    const partial = () => Object.assign(new Error('대화 백업 받기의 저장 결과가 준비한 내용과 달라요. 복구 자료는 그대로 보관했어요.'), { code: 'CHAT_BACKUP_PARTIAL', status: 409 });
                    if (confirmed) throw partial();
                    if (journal.phase === 'saving' && canonical(rowsHash(journal, db), true) !== canonical(journal.baseline, true)) throw partial();
                    state.transact(x => { x.active = null; x.rolledBack = [...x.rolledBack, { transaction, at: now() }].slice(-50); });
                    await fsp.rm(join(root, journalName(transaction)), { force: true }); await fsp.rm(staging, { recursive: true, force: true });
                    return { state: 'rolled-back', transaction };
                }
            }
            const pointDir = join(root, 'restore', transaction);
            const step = mutate => { mutate(journal); writeJournal(journal); };
            if (!journal.progress.point) {
                await fsp.mkdir(join(pointDir, 'chats'), { recursive: true, mode: 0o700 });
                for (const [i, row] of journal.rows.entries()) if (row.original && fs.existsSync(abs(row.original))) await fsp.rename(abs(row.original), join(pointDir, 'chats', `${i}.json`));
                atomicWriteJson(pointDir, 'restore.json', { id: transaction, kind: journal.kind, createdAt: now(), source: journal.source, state: 'applying',
                    rows: journal.rows.map(row => ({ characterId: row.characterId, chatId: row.chatId, name: row.name, action: row.action, ...(row.memory === null ? { memoryKept: true } : Array.isArray(row.memory?.parts) ? { memoryParts: row.memory.parts } : {}) })) });
                step(j => { j.progress.point = true; });
            }
            for (const [i, row] of journal.rows.entries()) {
                const done = journal.progress[i] ?? {};
                if (done.installed) continue;
                if (row.memory === null) { step(j => { j.progress[i] = { ...done, installed: true }; }); continue; } // chat only (memory kept as it is)
                const chatDir = resolveMemoryWorkspace(dataRoot, row.characterId, row.chatId).directory, aside = join(pointDir, 'memory', String(i));
                await safeParents(dataRoot, dirname(chatDir));
                if (!done.aside) {
                    // This device's memory of the chat (workspace, legacy fallback files, every slot of the chat) → the restore point.
                    // Codex R4/R5: a revert of a point that keeps only some pieces swaps exactly the places it lists (memoryParts), an
                    // empty one included (what is there now is set aside, nothing is installed in its place).
                    const parts = Array.isArray(row.memory.parts) ? row.memory.parts : null;
                    const only = parts ? { ws: parts.includes('current'), legacy: new Set(parts.filter(key => key.startsWith('legacy/')).map(key => key.slice(7))), slots: parts.filter(key => key.startsWith('slots/')).map(key => ({ saveId: unb64(key.slice(6)) })) } : null;
                    if ((!only || only.ws) && fs.existsSync(chatDir) && !fs.existsSync(join(aside, 'current'))) await moveAside(chatDir, join(aside, 'current'));
                    const legacy = resolveLegacySourceSnapshotWorkspace(dataRoot, row.characterId, row.chatId);
                    for (const source of [legacy.sourceSnapshotFile, legacy.baselineFile]) if ((!only || only.legacy.has(basename(source))) && fs.existsSync(source)) await moveAside(source, join(aside, 'legacy', basename(source)));
                    for (const slot of only ? only.slots : await listMemorySaveSlots({ userDataDirectory: dataRoot, characterId: row.characterId, sourceChatId: row.chatId })) {
                        const slotDir = resolveMemoryWorkspace(dataRoot, row.characterId, memorySaveWorkspaceId(slot.saveId)).directory;
                        // The live store may later collect pages no slot lists: the restore point keeps verified copies before the slot moves.
                        await copySlotPages(slotDir, saveStoreDirectory(slotDir), join(aside, 'save-store'));
                        await moveAside(slotDir, join(aside, 'slots', b64(slot.saveId)));
                    }
                    step(j => { j.progress[i] = { ...done, aside: true }; });
                }
                const item = row.memory;
                const legacyNow = resolveLegacySourceSnapshotWorkspace(dataRoot, row.characterId, row.chatId);
                for (const file of item.legacy ?? []) {
                    const target = [legacyNow.sourceSnapshotFile, legacyNow.baselineFile].find(path => basename(path) === file.name);
                    if (!target || !fs.existsSync(abs(file.source))) continue;
                    if (fs.existsSync(target)) throw new Error('Legacy memory target is occupied: ' + target);
                    await safeParents(dataRoot, dirname(target));
                    await fsp.rename(abs(file.source), target);
                }
                if (item.ws && fs.existsSync(abs(item.ws))) {
                    if (fs.existsSync(chatDir)) throw new Error('Memory workspace target is occupied: ' + chatDir);
                    await fsp.rename(abs(item.ws), chatDir);
                }
                for (const slot of item.slots) {
                    const slotDir = resolveMemoryWorkspace(dataRoot, row.characterId, memorySaveWorkspaceId(slot.saveId)).directory, staged = abs(slot.dir);
                    if (fs.existsSync(staged) && fs.existsSync(slotDir)) throw new Error('Memory save slot target is occupied: ' + slotDir);
                    // Codex R4: the slot's pages first, then its folder, so a stop never leaves an installed slot whose pages are missing.
                    const sources = new Map(slot.pages.map(page => [page.hash, abs(page.source)]));
                    await copySlotPages(fs.existsSync(staged) ? staged : slotDir, hash => { const source = sources.get(hash); if (!source) throw new Error('Missing memory save page source: ' + hash); return source; }, saveStoreDirectory(slotDir));
                    if (fs.existsSync(staged)) { await safeParents(dataRoot, dirname(slotDir)); await fsp.rename(staged, slotDir); }
                }
                memory.invalidateTransferCache?.(row.characterId, row.chatId);
                step(j => { j.progress[i] = { ...j.progress[i], installed: true }; });
            }
            const point = readRestore(transaction);
            atomicWriteJson(pointDir, 'restore.json', { ...point, state: 'applied', appliedAt: now() });
            if (journal.kind === 'revert' && journal.source?.restore) {
                const source = readRestore(journal.source.restore);
                if (source && (source.state === 'applied' || source.state === 'abandoned')) atomicWriteJson(join(root, 'restore', journal.source.restore), 'restore.json', { ...source, state: 'reverted', revertedAt: now(), revertedBy: transaction });
            }
            const outcome = { state: 'applied', transaction, chats: journal.rows.length, pending: [], keptDeletions: [], restore: transaction, summary: journal.summary };
            state.transact(x => { x.active = null; x.applied = [...x.applied, { transaction, at: now(), chats: outcome.chats, restore: transaction, summary: journal.summary }].slice(-50); });
            await fsp.rm(join(root, journalName(transaction)), { force: true }); await fsp.rm(staging, { recursive: true, force: true });
            return outcome;
        }
    }
    /** Codex R3–R5: one path as it is on disk now: every entry below it (folders too), each file by size and content hash (no change time). */
    async function pathEntries(path, key, out) {
        let stat; try { stat = await fsp.lstat(path); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
        if (stat.isDirectory()) { out.push([key, 'dir']); for (const name of await fsp.readdir(path)) await pathEntries(join(path, name), `${key}/${name}`, out); }
        else out.push([key, stat.isFile() ? 'file' : 'other', stat.size, stat.isFile() ? await hashFile(path) : null]);
    }
    const printOf = out => sha256(Buffer.from(canonical(out.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))));
    const pathPrint = async path => { const out = []; await pathEntries(path, '', out); return printOf(out); };
    /** Codex R5: the memory of each of a journal's chats (workspace, legacy files, slot folders), one print per chat, so a change to one
     *  chat never decides for another. */
    async function memoryPrints(journal) {
        const prints = [];
        for (const row of journal?.rows ?? []) {
            const out = [];
            await pathEntries(resolveMemoryWorkspace(dataRoot, row.characterId, row.chatId).directory, 'ws', out);
            const legacy = resolveLegacySourceSnapshotWorkspace(dataRoot, row.characterId, row.chatId);
            for (const file of [legacy.sourceSnapshotFile, legacy.baselineFile]) await pathEntries(file, `legacy/${basename(file)}`, out);
            for (const slot of await listMemorySaveSlots({ userDataDirectory: dataRoot, characterId: row.characterId, sourceChatId: row.chatId }))
                await pathEntries(resolveMemoryWorkspace(dataRoot, row.characterId, memorySaveWorkspaceId(slot.saveId)).directory, `slot/${b64(slot.saveId)}`, out);
            prints.push(printOf(out));
        }
        return prints;
    }
    /** Codex R4/R5: what a hold records: the memory print of each chat and the saved chats' whole records (null when unreadable: then it
     *  never resumes, and setting aside treats every chat as changed). */
    async function heldMarks(transaction) {
        const journal = readJournal(transaction);
        if (!journal) return { prints: null, chats: null };
        const prints = await memoryPrints(journal).catch(() => null);
        const chats = await readDatabase().then(db => db ? canonical(rowsHash(journal, db), true) : null, () => null);
        return { prints, chats };
    }
    /** Explicit recovery exit (the user chose to open the app): journal, staging and the restore point stay on disk untouched. */
    function hold(transaction) {
        return exclusive(async () => {
            if (state.get().active?.transaction !== transaction) throw new Error('No pending chat backup apply recovery');
            const marks = await heldMarks(transaction);
            state.transact(x => { x.held = [...x.held, { ...x.active, heldAt: now(), ...marks }]; x.active = null; });
            return { state: 'recovery-held', transaction };
        });
    }
    /** Held receives (Codex R2), for the panel: what they were about and which chats they touch. */
    const heldList = () => state.get().held.map(h => { const journal = readJournal(h.transaction); return { transaction: h.transaction, phase: h.phase, heldAt: h.heldAt, kind: journal?.kind ?? null, source: journal?.source ?? null,
        chats: (journal?.rows ?? []).map(r => ({ characterId: r.characterId, chatId: r.chatId, name: r.name, action: r.action })) }; });
    /** 「이어서 마무리」: the held journal becomes the active one again and is finished like the startup recovery; if it still fails it is
     *  held again (nothing is lost, the app stays usable). */
    function resume({ transaction } = {}) {
        return exclusive(async () => {
            if (state.get().active) throw Object.assign(new Error('다른 받기를 마무리하는 중이에요.'), { code: 'CHAT_BACKUP_PENDING', status: 409 });
            const entry = state.get().held.find(h => h.transaction === transaction);
            if (!entry) throw new Error('No held chat backup apply');
            const journal = readJournal(transaction);
            // Codex R4: a set-aside that stopped after moving its journal away has nothing to finish (the next start settles it); refused
            // before anything changes, so no pointer is left without its journal.
            if (!journal) throw Object.assign(new Error('이 받기의 기록이 없어 이어서 마무리할 수 없어요. 앱을 다시 열거나 「마무리하지 않고 정리」를 눌러 주세요.'), { code: 'CHAT_BACKUP_MISSING', status: 409 });
            // Codex R3–R5: the app stayed usable while held. If the user changed these chats' memory or saved records meanwhile (or the
            // hold could not record them), finishing could push that work into the restore point: it stays held and the user sets it aside.
            if (journal.phase === 'saving' || journal.phase === 'committed') {
                const changed = text => Object.assign(new Error(text), { code: 'CHAT_BACKUP_CHANGED', status: 409 });
                if (!Array.isArray(entry.prints) || !entry.chats) throw changed('보류할 때 이 받기의 대화·기억 상태를 기록하지 못해 이어서 마무리하지 않았어요. 지금 상태를 두려면 「마무리하지 않고 정리」를 눌러 주세요.');
                const db = await readDatabase();
                if (canonical(await memoryPrints(journal)) !== canonical(entry.prints) || !db || canonical(rowsHash(journal, db), true) !== entry.chats || (journal.phase === 'committed' && !verifySaved(journal, db)))
                    throw changed('보류하는 동안 이 받기의 대화나 기억이 바뀌어 이어서 마무리하지 않았어요. 지금 상태를 두려면 「마무리하지 않고 정리」를 눌러 주세요.');
            }
            state.transact(x => { x.held = x.held.filter(h => h.transaction !== transaction); x.active = { transaction, phase: journal.phase }; });
            try { return await finishInner(transaction, false); }
            catch (error) {
                if (state.get().active?.transaction === transaction) { const marks = await heldMarks(transaction); state.transact(x => { x.held = [...x.held, { ...x.active, heldAt: now(), ...marks }]; x.active = null; }); }
                throw error;
            }
        });
    }
    /** Codex R4: where one chat's memory pieces are for a set-aside. `originals`: this device's pieces the finish moved into the restore
     *  point, each as [key, path in the point, its own place]. `installed`: received pieces the finish already put in place (their staging
     *  copy is gone and their place is filled), each as [place, the staging path it came from]. */
    function memoryPlaces(journal, i, pointDir) {
        const row = journal.rows[i], aside = join(pointDir, 'memory', String(i)), item = row.memory ?? { ws: null, slots: [] };
        const chatDir = resolveMemoryWorkspace(dataRoot, row.characterId, row.chatId).directory;
        const slotDir = saveId => resolveMemoryWorkspace(dataRoot, row.characterId, memorySaveWorkspaceId(saveId)).directory;
        const legacyNow = resolveLegacySourceSnapshotWorkspace(dataRoot, row.characterId, row.chatId);
        const legacyPlace = name => [legacyNow.sourceSnapshotFile, legacyNow.baselineFile].find(path => basename(path) === name);
        const names = async dir => fs.existsSync(dir) ? (await fsp.readdir(dir)).sort() : [];
        return {
            aside,
            async originals() {
                const out = [];
                if (fs.existsSync(join(aside, 'current'))) out.push(['current', join(aside, 'current'), chatDir]);
                for (const name of await names(join(aside, 'legacy'))) { const to = legacyPlace(name); if (to) out.push([`legacy/${name}`, join(aside, 'legacy', name), to]); }
                for (const name of await names(join(aside, 'slots'))) out.push([`slots/${name}`, join(aside, 'slots', name), slotDir(unb64(name))]);
                return out;
            },
            installed() {
                const out = [];
                for (const file of item.legacy ?? []) { const to = legacyPlace(file.name); if (to && fs.existsSync(to) && !fs.existsSync(abs(file.source))) out.push([to, abs(file.source)]); }
                if (item.ws && fs.existsSync(chatDir) && !fs.existsSync(abs(item.ws))) out.push([chatDir, abs(item.ws)]);
                for (const slot of item.slots ?? []) { const to = slotDir(slot.saveId); if (fs.existsSync(to) && !fs.existsSync(abs(slot.dir))) out.push([to, abs(slot.dir)]); }
                return out;
            },
            /** Codex R7: received pieces the finish put in place (their staging copy is gone) whose place is empty now: the user removed
             *  them (also before the hold), each as [place, the staging path it came from]. */
            vanished() {
                const out = [];
                for (const file of item.legacy ?? []) { const to = legacyPlace(file.name); if (to && !fs.existsSync(to) && !fs.existsSync(abs(file.source))) out.push([to, abs(file.source)]); }
                if (item.ws && !fs.existsSync(chatDir) && !fs.existsSync(abs(item.ws))) out.push([chatDir, abs(item.ws)]);
                for (const slot of item.slots ?? []) { const to = slotDir(slot.saveId); if (!fs.existsSync(to) && !fs.existsSync(abs(slot.dir))) out.push([to, abs(slot.dir)]); }
                return out;
            },
        };
    }
    /** 「마무리하지 않고 정리」 (confirmed): the user keeps the chats as they are now. The journal (moved out of the adoption path), the staged
     *  files and the restore point stay on disk (the point is listed as set aside and can still be reverted or removed); the automatic
     *  sync goes on. The memory of each chat whose finish did not install it (Codex R4/R5, decided per chat):
     *  - nothing installed yet: what the finish moved goes back to its own place (a slot's pages are verified back into the live store
     *    first); a piece whose place the user's own memory took meanwhile stays in the point, listed in memoryParts (a revert swaps
     *    exactly the listed places); nothing left → memoryKept (a revert is chat only);
     *  - stopped while installing: if this chat's memory is exactly as at the hold and every original place is free or holds a piece this
     *    finish installed, the installed pieces go back to the staging folder they came from (each only if it is still exactly as when
     *    that was decided) and the originals back to their places; otherwise (changed while held, or a place taken by something else)
     *    its memory stays as it is and the point keeps all of the original for a full revert.
     *  The decisions (with each installed piece's print) are recorded before anything moves and every move is a rename, so a stop in the
     *  middle repeats them without moving anything the user changed since. */
    function abandon({ transaction, confirmed } = {}) {
        return exclusive(async () => {
            if (confirmed !== true) throw new Error('Setting aside requires confirmation');
            const entry = state.get().held.find(h => h.transaction === transaction);
            if (!entry) {
                // Codex R5/R6: a repeated request (its answer was lost) gets the same answer, also past the kept history.
                const known = typeof transaction === 'string' && /^[0-9a-f-]{36}$/.test(transaction);
                if ((state.get().abandoned ?? []).some(a => a.transaction === transaction) || (known && fs.existsSync(join(root, 'apply', transaction, 'set-aside-journal.json')))) return { state: 'abandoned', transaction };
                if (state.get().rolledBack.some(a => a.transaction === transaction)) return { state: 'rolled-back', transaction };
                throw new Error('No held chat backup apply');
            }
            const journal = readJournal(transaction), pointDir = join(root, 'restore', transaction), point = readRestore(transaction);
            if (journal?.phase === 'prepared') {
                // Codex R4: nothing was saved or moved yet: setting it aside releases it like the startup recovery (journal and staging go).
                state.transact(x => { x.held = x.held.filter(h => h.transaction !== transaction); x.rolledBack = [...x.rolledBack, { transaction, at: now() }].slice(-50); });
                await fsp.rm(join(root, journalName(transaction)), { force: true }); await fsp.rm(join(root, 'apply', transaction), { recursive: true, force: true });
                return { state: 'rolled-back', transaction };
            }
            if (journal) {
                // Codex R2: a receive held before its finish has no restore point yet; its saved originals become one now, so 「되돌리기」 reaches them.
                if (!journal.progress?.point) {
                    await fsp.mkdir(join(pointDir, 'chats'), { recursive: true, mode: 0o700 });
                    for (const [i, row] of journal.rows.entries()) if (row.original && fs.existsSync(abs(row.original))) await fsp.rename(abs(row.original), join(pointDir, 'chats', `${i}.json`));
                    journal.progress = { ...journal.progress, point: true }; writeJournal(journal);
                }
                const places = journal.rows.map((_row, i) => memoryPlaces(journal, i, pointDir));
                const open = journal.rows.map((_row, i) => { const done = journal.progress[i] ?? {}; return done.aside && !done.installed && !done.settle; });
                if (open.some(Boolean)) {
                    const prints = await memoryPrints(journal).catch(() => null);
                    for (const [i, place] of places.entries()) {
                        if (!open[i]) continue;
                        const installed = place.installed(), freed = new Set(installed.map(([live]) => live));
                        const same = Array.isArray(entry.prints) && !!prints && entry.prints[i] === prints[i];
                        const clear = same && (await place.originals()).every(([, , to]) => !fs.existsSync(to) || freed.has(to));
                        // Codex R7: an installed piece the user already removed (before the hold too) is recorded as removed (print null),
                        // so its place stays empty and its original stays in the point (memoryParts).
                        const pieces = clear ? Object.fromEntries([...await Promise.all(installed.map(async ([live, source]) => [live, { print: await pathPrint(live), source }])), ...place.vanished().map(([live, source]) => [live, { print: null, source }])]) : undefined;
                        journal.progress[i] = { ...journal.progress[i], settle: clear ? 'kept' : 'aside', ...(pieces ? { pieces } : {}) };
                    }
                    writeJournal(journal);
                }
                const kinds = [];
                for (const [i, row] of journal.rows.entries()) {
                    const done = journal.progress[i] ?? {}, place = places[i];
                    if (done.installed) { kinds.push(null); continue; }
                    if (done.aside && done.settle !== 'kept') { kinds.push(null); continue; }
                    // Codex R5/R6: a piece this finish installed goes back to staging only while it is exactly as recorded when this was
                    // decided. One the user changed or removed since stays as the user left it, and the original of that place stays in the
                    // point (listed in memoryParts), never put over the user's choice.
                    const userPlaces = new Set();
                    if (done.aside) for (const [live, piece] of Object.entries(done.pieces ?? {})) {
                        if (fs.existsSync(piece.source)) continue; // already back in staging
                        if (!fs.existsSync(live) || await pathPrint(live) !== piece.print) { userPlaces.add(live); continue; }
                        await fsp.mkdir(dirname(piece.source), { recursive: true }); await fsp.rename(live, piece.source);
                    }
                    for (const [key, from, to] of await place.originals()) {
                        if (userPlaces.has(to) || fs.existsSync(to)) continue;
                        // Codex R5: a slot's pages may have been collected from the live store while it was in the point: copied back first.
                        if (key.startsWith('slots/')) await copySlotPages(from, join(place.aside, 'save-store'), saveStoreDirectory(to));
                        await safeParents(dataRoot, dirname(to)); await fsp.rename(from, to);
                    }
                    memory.invalidateTransferCache?.(row.characterId, row.chatId);
                    const left = (await place.originals()).map(([key]) => key);
                    kinds.push(left.length ? { memoryParts: left } : { memoryKept: true });
                }
                atomicWriteJson(pointDir, 'restore.json', { id: transaction, kind: journal.kind, createdAt: now(), source: journal.source, ...(point ?? {}), state: 'abandoned', abandonedAt: now(),
                    rows: journal.rows.map((row, i) => ({ characterId: row.characterId, chatId: row.chatId, name: row.name, action: row.action, ...(kinds[i] ?? {}) })) });
            } else if (point) atomicWriteJson(pointDir, 'restore.json', { ...point, state: 'abandoned', abandonedAt: now() });
            // Codex R3: the set-aside journal leaves the adoption path (apply/<id>.json) for its staging folder, so a restart never takes it
            // up again however many receives were set aside; it goes with its restore point when the user removes that. (Codex R4: a stop
            // right after this move is settled at the next start.)
            if (journal) { await fsp.mkdir(join(root, 'apply', transaction), { recursive: true, mode: 0o700 }); await fsp.rename(join(root, journalName(transaction)), join(root, 'apply', transaction, 'set-aside-journal.json')); }
            state.transact(x => { x.held = x.held.filter(h => h.transaction !== transaction); x.abandoned = [...(x.abandoned ?? []), { transaction, at: now() }].slice(-50); });
            return { state: 'abandoned', transaction };
        });
    }
    /** This device's restore points (「받기 전 백업」), newest first. */
    async function local() {
        const out = [];
        for (const id of await fsp.readdir(join(root, 'restore'))) {
            const point = /^[0-9a-f-]{36}$/.test(id) ? readRestore(id) : null; if (!point || point.state === 'applying') continue;
            out.push({ id, kind: point.kind, createdAt: point.createdAt, state: point.state, source: point.source ?? null,
                replaced: point.rows.filter(r => r.action === 'replace').length, added: point.rows.filter(r => r.action === 'add').length,
                chats: point.rows.map(r => ({ characterId: r.characterId, chatId: r.chatId, name: r.name, action: r.action })) });
        }
        return out.sort((a, b) => b.createdAt - a.createdAt);
    }
    /** User-confirmed deletion of one restore point (its chat copies and the memory folders moved into it). */
    function removeLocal({ id, confirmed } = {}) {
        return exclusive(async () => {
            if (confirmed !== true) throw new Error('Removing requires confirmation');
            if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id) || !readRestore(id)) throw new Error('Invalid restore point');
            // Codex R1: an active or held (recovery-held) journal still needs the restore point it reads from or writes into.
            const open = [state.get().active, ...state.get().held].filter(Boolean);
            if (open.some(x => x.transaction === id || readJournal(x.transaction)?.source?.restore === id)) throw new Error('받기를 마무리하는 중이거나 복구를 보류한 백업은 지울 수 없어요.');
            const removing = readRestore(id);
            // A set-aside receive's own journal and staged files go with its restore point (the user confirmed removing it). Codex R4: they
            // go first and the point last, so a stop in between leaves the point listed and removable again.
            if (removing.abandonedAt || (state.get().abandoned ?? []).some(a => a.transaction === id)) { await fsp.rm(join(root, journalName(id)), { force: true }); await fsp.rm(join(root, 'apply', id), { recursive: true, force: true }); }
            await fsp.rm(join(root, 'restore', id), { recursive: true, force: true });
            return { removed: id };
        });
    }
    return { upload: counted(upload), list, remove, prepare: counted(prepare), revert: counted(revert), arm, finish, hold, heldList, resume: counted(resume), abandon: counted(abandon), local, removeLocal, progress, recovery, pending, heldBlocking, activeTransaction, owns, busy };
}
module.exports = { createChatBackup, CHAT_BACKUP_NAMESPACE, extractArchive, parseMeta };
