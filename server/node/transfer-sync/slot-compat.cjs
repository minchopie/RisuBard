'use strict';
require('sucrase/register/ts');
const fsp = require('node:fs/promises');
const { join } = require('node:path');
const store = require('../risubard-memory-save-store.ts');
const { SAVE_FILES, parseSavedFiles } = store;
const { parseMemorySaveManifest } = require('../risubard-memory-save.ts');

// 2026-12-16 (1.1.3-ver1): save-slot compatibility between the 1.0.2 slot format every transfer peer reads and 1.1.3 story-tree slots.
// 1.1.3 adds schema 3 (chat shell/messages as store blobs in SAVE_MESSAGES, no chat.bin) and Story Tree manifest fields; the 1.0.2
// manifest parser rejects any key it does not know, so on the wire those fields ride in a separate slot file (SAVE_TREE) and the manifest
// keeps the exact 1.0.2 key set. A 1.0.2 receiver ignores the extra file and forwards it unchanged; a 1.1.3 receiver folds it back.

/** Story Tree manifest keys the 1.0.2 parser rejects; `latestMessageId`/`latestEvent` are 1.0.2 keys and stay in the manifest. */
const SAVE_TREE = 'risubard-save-tree.json';
const TREE_KEYS = ['nodeName', 'parentSaveId', 'nodeRole', 'nodeTag', 'memo', 'isMainPath'];
/** Stock bounds (nodeName 512, memo 500, parentSaveId 1024 chars) fit in a few KiB even fully JSON-escaped. */
const SAVE_TREE_BYTE_LIMIT = 64 * 1024;

async function readList(path, parse) {
    try { return parse(await fsp.readFile(path, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
/** `{ files, messages, pages }`: the parsed page lists (null when the file is absent) and the unique `{ hash, size }` store pages they reference.
 *  Both kinds live in the character's shared save-store, which the stock runtime collects once no live slot lists a page: a slot moved aside
 *  (restore point, NAS recovery) must carry both or it cannot load when put back. */
async function slotStorePages(slotDirectory) {
    const files = await readList(join(slotDirectory, SAVE_FILES), parseSavedFiles);
    // shortcut: a pre-1.1.3 store exports no SAVE_MESSAGES; a slot there has Wiki pages only. Remove the guard once every host runs 1.1.3.
    const messages = store.SAVE_MESSAGES ? await readList(join(slotDirectory, store.SAVE_MESSAGES), store.parseSavedChatMessages) : null;
    const pages = new Map();
    for (const page of [...(files ?? []), ...(messages ? [messages.shell, ...messages.messages] : [])]) {
        if (pages.has(page.hash) && pages.get(page.hash).size !== page.size) throw new Error(`Conflicting memory save page size (${page.hash})`);
        pages.set(page.hash, { hash: page.hash, size: page.size });
    }
    return { files, messages, pages: [...pages.values()] };
}

/** Export side: the wire manifest text (1.0.2 key set, `schemaVersion` as given) and the SAVE_TREE text, or null when the slot has no tree fields.
 *  SAVE_TREE also names the slot's own ID (`originSaveId`, sidecar-only): a 1.0.2 relay renumbers `saveId` but cannot rewrite `parentSaveId`,
 *  so a later 1.1.3 receiver finds the parent by that alias. */
function splitSlotTree(manifest, schemaVersion) {
    const tree = {}, rest = {};
    for (const [key, value] of Object.entries(manifest)) (TREE_KEYS.includes(key) ? tree : rest)[key] = value;
    rest.schemaVersion = schemaVersion;
    return { manifest: JSON.stringify(rest), tree: Object.keys(tree).length ? JSON.stringify({ schemaVersion: 1, originSaveId: manifest.saveId, ...tree }) : null };
}
/** SAVE_TREE text for a slot without tree fields that a sibling names as its parent: the ID alone, so the link survives a 1.0.2 relay too. */
const slotOriginAlias = saveId => JSON.stringify({ schemaVersion: 1, originSaveId: saveId });

const invalid = () => new Error('Invalid memory save tree metadata');
/** A peer's SAVE_TREE: a regular file within the size the stock field limits allow, checked before it is read; null when absent. */
async function readSlotTree(path) {
    let status;
    try { status = await fsp.lstat(path); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (!status.isFile() || status.size > SAVE_TREE_BYTE_LIMIT) throw invalid();
    return fsp.readFile(path, 'utf8');
}

/** Receive side, for one chat's complete incoming slot set in wire shape `[{ saveId, manifest (parsed JSON), tree (SAVE_TREE text | null) }]`:
 *  validates every sidecar with the stock parser and returns `Map(saveId → installed manifest)` for the slots that had one. Nothing is written.
 *  A parent must be a sibling in this set: its saveId, else the unique sibling whose originSaveId it names (a 1.0.2 relay renumbered the
 *  slots); any other parent is dropped, the way stock drops a link to a deleted node. A self or cyclic parent refuses the whole set. */
function foldSlotTrees(slots) {
    const ids = new Set(slots.map(slot => slot.saveId)), fields = new Map(), byOrigin = new Map();
    for (const slot of slots) {
        if (slot.tree === null) continue;
        const tree = JSON.parse(slot.tree);
        if (!tree || typeof tree !== 'object' || Array.isArray(tree) || tree.schemaVersion !== 1
            || Object.keys(tree).some(key => key !== 'schemaVersion' && key !== 'originSaveId' && !TREE_KEYS.includes(key))) throw invalid();
        // The wire manifest never holds tree keys; one that does beside a sidecar is ambiguous, not merged.
        if (!slot.manifest || typeof slot.manifest !== 'object' || TREE_KEYS.some(key => Object.hasOwn(slot.manifest, key))) throw invalid();
        const { schemaVersion: _version, originSaveId, ...own } = tree;
        if (originSaveId !== undefined && (typeof originSaveId !== 'string' || !originSaveId.trim() || originSaveId.length > 1024)) throw invalid();
        fields.set(slot.saveId, own);
        if (originSaveId !== undefined) byOrigin.set(originSaveId, byOrigin.has(originSaveId) ? null : slot.saveId);
    }
    const result = new Map(), parents = new Map();
    for (const slot of slots) {
        const own = fields.get(slot.saveId);
        if (!own) continue;
        // Stock checks the fields as the peer wrote them: a parent that is not text (42, null) is refused here, never dropped as "did not travel".
        parseMemorySaveManifest({ ...slot.manifest, ...own });
        if (own.parentSaveId !== undefined && !ids.has(own.parentSaveId)) {
            const alias = byOrigin.get(own.parentSaveId);
            if (alias) own.parentSaveId = alias; else delete own.parentSaveId;
        }
        const merged = { ...slot.manifest, ...own };
        if (merged.parentSaveId !== undefined) parents.set(slot.saveId, merged.parentSaveId);
        result.set(slot.saveId, merged);
    }
    for (const start of parents.keys()) {
        const seen = new Set();
        for (let at = start; at !== undefined; at = parents.get(at)) { if (seen.has(at)) throw invalid(); seen.add(at); }
    }
    return result;
}

/** `foldSlotTrees` on staged slot folders (one chat's complete set): writes each folded manifest and removes its SAVE_TREE, only after
 *  every folder validated. Returns the number of folded slots. */
async function absorbSlotTrees(slotDirectories) {
    const slots = [];
    for (const directory of slotDirectories) {
        const manifest = JSON.parse(await fsp.readFile(join(directory, 'risubard-save.json'), 'utf8'));
        slots.push({ directory, saveId: manifest?.saveId, manifest, tree: await readSlotTree(join(directory, SAVE_TREE)) });
    }
    const folded = foldSlotTrees(slots);
    for (const slot of slots) {
        if (slot.tree === null) continue;
        await fsp.writeFile(join(slot.directory, 'risubard-save.json'), JSON.stringify(folded.get(slot.saveId)));
        await fsp.rm(join(slot.directory, SAVE_TREE));
    }
    return folded.size;
}

module.exports = { SAVE_TREE, TREE_KEYS, slotStorePages, splitSlotTree, slotOriginAlias, readSlotTree, foldSlotTrees, absorbSlotTrees };
