import { hashLocalJson, themePresetLocalFields } from '../../../shared/play-set/protocol'
import { get } from 'svelte/store'
import { forageStorage, requestImmediateSave, checkCharOrder, pendingTrackedChanges } from '../globalApi.svelte'
import { getDatabase, normalizeChat, type Chat, type character } from '../storage/database.svelte'
import { ensureChatHydrated } from '../storage/chatStorage'
import { alertConfirm } from '../alert'
import { selectedCharID } from '../stores.svelte'
import { transferUnavailable } from './playTransfer'
import { playNative, androidTransferAvailable } from './transferNative'
import { doingChat, isAnyGenerating } from '../process/generationState'
import { importSession } from '../importSession'
import { transferBusy, transferStatus, syncSaveHold, syncBusyOwned, syncApplyRecovery } from './transferState'
import { safeStructuredClone } from '../polyfill'
import { writePartialSyncResume } from '../storage/syncRecoveryWriter'
import { normalizeJSON } from '../storage/risuSave'

/**
 * Client side of NAS sync. The server never writes the live database; this module drives the plan through the ordinary
 * save flow in this order: plan → arm (server write gate moves to this transaction, header set) → mutate in place →
 * canonical save → finish. Existing chat objects keep their identity (drafts/screen bindings), selection is restored by
 * id (never by index), an open chat that the remote deleted is kept with inline restore state, and a failure is handled
 * by outcome: before the save everything is rolled back from this client's own snapshot; after a successful save nothing
 * is rewound and the server plan stays for recovery. No reload. No scheduler/UI yet: `applySync`/`recoverSync` are the
 * entry points for later wiring.
 */
export interface SyncPlanChat { characterId: string; chat: Chat; update: boolean; root: string; head: string }
export interface SyncDeletion { kind: 'chat' | 'character' | 'module' | 'plugin'; characterId?: string; id: string }
export interface SyncPlan {
    empty?: boolean; transaction: string; phase: string; settings: Record<string, unknown>; pluginEnabled: Record<string, boolean> | null
    characters: { chaId: string; fields: Record<string, unknown>; chatIds: string[] }[]; newCharacters: (character & { chatIds?: string[] })[]; chats: SyncPlanChat[]
    modules: any[]; plugins: any[]; deletions: SyncDeletion[]; pending: unknown[]
}
export interface SyncApplyOutcome { state: 'busy' | 'empty' | 'applied' | 'applied-pending' | 'review-needed' | 'save-failed' | 'finish-pending' | 'deferred' | 'deferred-active-chat'; transaction?: string; pending?: unknown[]; keptDeletions?: SyncDeletion[]; error?: string; deferred?: string[] }
/** Work that must not be interrupted by an apply: generation, import, streaming or Wiki reboot. Re-checked after every network wait. */
export function activityBlocksSync() {
    return get(doingChat) || get(isAnyGenerating) || get(importSession).phase !== 'idle' || getDatabase().characters.some(c => c.chats.some(ch => ch.isStreaming || ch.risuBardWikiReboot))
}
export async function syncRequest(path = '', init: RequestInit = {}) {
    await forageStorage.Init()
    const response = await forageStorage.realStorage.syncRequest(path, init)
    if (!response.ok) {
        const data = await response.json().catch(() => ({}))
        throw Object.assign(new Error(data.error || `동기화 요청 실패 (${response.status})`), { code: data.code, status: response.status, detail: data.detail })
    }
    return response
}
const post = async (path: string, body: unknown = {}, signal?: AbortSignal) => (await syncRequest(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal })).json()
// Data sync and the content catalog share one claim in the first active page.
let startup: Promise<boolean> | undefined
export const claimNasStartup = () => startup ??= post('/startup', {}, AbortSignal.timeout(10_000)).then(result => result.first === true, error => {
    console.warn('[NAS sync] startup check failed:', error?.status ?? error?.name)
    return false
})
export const syncStatus = async (signal?: AbortSignal) => (await syncRequest('/status', { signal })).json()
export const enableSync = (workspaceId: string, role: 'authority' | 'joining' = 'authority') => post('/enable', { workspaceId, role })
export const disableSync = () => post('/disable')
export const setCardOnlyUpload = (characterId: string, enabled: boolean) => post('/card-only-upload', { characterId, enabled })
/** 2026-11-21 (user decision: share chats only): this device's sync scope, 'all' (default) or 'chats'. Allowed while sync is off. */
export const setSyncScope = (scope: 'all' | 'chats') => post('/scope', { scope })
/** 2026-11-27 scope 'chats': a one-time chats-only snapshot (「채팅만 NAS에 업로드」); the device's sync scope is not changed. */
export const snapshotSync = (signal?: AbortSignal, scope?: 'chats') => post('/snapshot', scope === 'chats' ? { scope } : {}, signal)
export const clearMissingSyncMedia = (id: string, signal?: AbortSignal) => post('/missing-media/clear', { id }, signal)
export const publishSync = (signal?: AbortSignal) => post('/publish', {}, signal)
export const pullSync = (signal?: AbortSignal) => post('/pull', {}, signal)
/** Release a plan the server still holds in `prepared` phase (e.g. the client's bounded wait gave up before the /plan answer arrived):
 *  an unconfirmed finish of a prepared plan is a pure rollback — nothing was armed, no data touched. Armed plans are never released this way. */
export const releaseSyncPlan = (transaction: string, signal?: AbortSignal) => post('/finish', { transaction, confirmed: false }, signal)
export const bootstrapSync = (authorityDevice: string) => post('/bootstrap', { authorityDevice })
/** 2026-11-07: resolve every library/settings difference at once — 'authority' keeps the reference device's variant (joining device),
 *  'current' keeps what this device has applied (the reference device itself). */
export const resolveAllSync = (prefer: 'authority' | 'current', authorityDevice?: string) => post('/resolve-all', { prefer, authorityDevice })
/** Join adoption (joining device): started by the user, while adopting this device's values are neither committed nor published; only the
 *  user ends it (allowed once the reference data was received or applied after it started). */
export const startAdoptionSync = () => post('/adoption/start', {})
export const endAdoptionSync = () => post('/adoption/end', {})
export const syncNetwork = async (signal?: AbortSignal) => (await syncRequest('/network', { signal })).json()
/** 0.9.92-ver7: progress of the running publish/pull (display only): { phase, files, filesTotal, bytes, bytesTotal, elapsedMs } or null. */
export const syncTransferProgress = async (signal?: AbortSignal) => (await syncRequest('/progress', { signal })).json()
/** Home/external route input. Android: the native bridge's live Wi-Fi view (foreground location consent; unknown → external) is
 *  reported before every cycle. Windows: the server detects its own adapter, nothing is reported. */
export async function reportSyncNetwork(signal?: AbortSignal) {
    if (!androidTransferAvailable()) return syncNetwork(signal)
    const info = await playNative<{ transport?: string; ssid?: string | null }>('wifi.ssid').catch(() => ({ transport: 'unknown', ssid: null }))
    return post('/network', { transport: info.transport ?? 'unknown', ssid: info.ssid ?? null }, signal)
}
/** Register the Wi-Fi this device is on as a home network (Android asks for the foreground location permission first). */
export async function registerHomeNetwork() {
    if (androidTransferAvailable()) { const state = await playNative<string>('wifi.permission').catch(() => 'unavailable'); if (state === 'requested') return { requested: true }; await reportSyncNetwork() }
    return post('/network/register')
}
export const forgetHomeNetwork = (ssid: string) => post('/network/forget', { ssid })
export const shareRequestSync = () => post('/share/request')
export const acceptSharedKey = () => post('/share/accept', { replace: true })
export const discardShareSync = (id: string) => post('/share/discard', { id })
export const syncConflicts = async () => (await syncRequest('/conflicts')).json()
export const syncOverview = async () => (await syncRequest('/overview')).json()
export const resolveSyncConflict = (root: string, keep: string) => post('/resolve', { root, keep })
export const syncTrash = async () => (await syncRequest('/trash')).json()
/** Tells the service which kind of device this is so other devices can label it (display only). */
export const reportSyncProfile = (profile: { kind: 'pc' | 'tablet' | 'phone'; name?: string }) => post('/profile', profile)
export const restoreSyncTrash = (id: string) => post('/trash/restore', { id })
/** The chat kept open through a remote deletion: restore it (its state is published first) or accept the deletion locally. */
/** Both actions mutate the open chat across awaits: they are admitted only when nothing else is running (generation, import,
 *  transfer, apply) and they own the busy state while they run, so no generation or apply starts underneath them. */
async function ownedChatAction<T>(work: () => Promise<T>): Promise<T> {
    if (transferUnavailable()) throw new Error('진행 중인 작업이 끝난 뒤 다시 시도해 주세요.')
    transferBusy.set(true)
    try { return await work() } finally { transferBusy.set(false) }
}
export function restoreOpenDeletion(characterId: string, chatId: string) {
    return ownedChatAction(async () => {
        await requestImmediateSave({ flushServer: 'canonical', rejectOnFailure: true }) // the server publishes the saved state first
        const result = await post('/open-deletion/restore', { chatId })
        const chat = (getDatabase() as any).characters.find((c: any) => c.chaId === characterId)?.chats?.find((ch: any) => ch.id === chatId)
        if (chat) delete chat.risuSyncDeleted
        await requestImmediateSave({ flushServer: 'canonical', rejectOnFailure: true })
        return result
    })
}
export function acceptOpenDeletion(characterId: string, chatId: string) {
    return ownedChatAction(async () => {
        await post('/open-deletion/accept', { chatId })
        const db = getDatabase() as any, character = db.characters.find((c: any) => c.chaId === characterId)
        if (character) { const index = character.chats.findIndex((ch: any) => ch.id === chatId); if (index >= 0) { character.chats.splice(index, 1); character.chatPage = Math.max(0, Math.min(character.chatPage, character.chats.length - 1)) } }
        await requestImmediateSave({ flushServer: 'canonical', rejectOnFailure: true })
    })
}

/** Replace an object's fields in place so the same object stays bound to the open screen, draft and scroll position. */
function assignInPlace(target: Record<string, unknown>, source: Record<string, unknown>) {
    for (const key of Object.keys(target)) if (!(key in source)) delete target[key]
    Object.assign(target, source)
}
const deletionKey = (d: SyncDeletion) => `${d.kind}:${d.characterId ?? ''}:${d.id}`
/** Roots the admitted-but-unapplied commits would touch (server view, no plan, nothing consumed): the coordinator's safe-window input. */
export const pendingRootsSync = async (signal?: AbortSignal): Promise<{ roots: { domain: string; type: string; root: string; chatIds?: string[] }[]; plan: string | null }> => (await syncRequest('/pending-roots', { signal })).json()
/** "<characterId>/<open chat id>" of the chat on screen ('' when none): the unit that incoming chat changes must not splice into while it is open. */
export function activeChatSignature(): string {
    const s = captureSelection()
    return s.characterId ? `${s.characterId}/${s.chatIds.get(s.characterId) ?? ''}` : ''
}
/** Selection captured by id before any list changes, restored as indexes afterwards. */
function captureSelection() {
    const db = getDatabase() as any, index = get(selectedCharID)
    const character = index >= 0 ? db.characters[index] : undefined
    return { characterId: character?.chaId as string | undefined, chatIds: new Map<string, string | undefined>((db.characters as any[]).map(c => [c.chaId, c.chats?.[c.chatPage]?.id])) }
}
function restoreSelection(selection: ReturnType<typeof captureSelection>) {
    const db = getDatabase() as any
    for (const c of db.characters) { const wanted = selection.chatIds.get(c.chaId); const index = wanted ? (c.chats ?? []).findIndex((ch: any) => ch.id === wanted) : -1; c.chatPage = index >= 0 ? index : Math.min(c.chatPage ?? 0, Math.max(0, (c.chats?.length ?? 1) - 1)) }
    if (selection.characterId !== undefined) { const index = db.characters.findIndex((c: any) => c.chaId === selection.characterId); if (index >= 0 && index !== get(selectedCharID)) selectedCharID.set(index) }
}
/** Exact snapshot of everything this transaction may touch, taken by the client itself for a complete targeted rollback. */
function captureBefore(plan: SyncPlan) {
    const db = getDatabase() as any
    // The live database is Svelte $state (proxies): structuredClone throws DataCloneError on it, so values are snapshotted with
    // the app's own proxy-safe clone while the original references stay in place for the in-place apply.
    const clone = <T>(v: T): T => safeStructuredClone(v)
    const chats = new Map<string, Chat>()
    for (const row of plan.chats) { const chat = db.characters.find((c: any) => c.chaId === row.characterId)?.chats?.find((ch: any) => ch.id === row.chat.id); if (chat) chats.set(`${row.characterId}/${row.chat.id}`, clone(chat)) }
    return {
        settings: Object.fromEntries(Object.keys(plan.settings).map(k => [k, k in db ? clone(db[k]) : undefined])),
        modules: clone(db.modules ?? null), plugins: clone(db.plugins ?? null),
        characters: (db.characters as any[]).map(c => { const { chats: _chats, ...rest } = c; return { ref: c, snapshot: clone(rest), chats: [...(c.chats ?? [])], chatPage: c.chatPage } }),
        chats,
    }
}
function restoreBefore(before: ReturnType<typeof captureBefore>) {
    const db = getDatabase() as any
    for (const [k, v] of Object.entries(before.settings)) { if (v === undefined) delete db[k]; else db[k] = v }
    if (before.modules !== null) db.modules = before.modules; else delete db.modules
    if (before.plugins !== null) db.plugins = before.plugins; else delete db.plugins
    db.characters = before.characters.map(({ ref, snapshot, chats, chatPage }) => { assignInPlace(ref, { ...snapshot, chats, chatPage }); return ref })
    for (const [key, snapshot] of before.chats) { const [characterId, chatId] = key.split('/'); const chat = db.characters.find((c: any) => c.chaId === characterId)?.chats?.find((ch: any) => ch.id === chatId); if (chat) assignInPlace(chat, snapshot as any) }
}
/** Applies the plan in place. Returns the deletions deliberately kept (the currently open chat keeps its draft). */
/** Planned theme-preset entries + this device's layout fields from the entry at the same position (presets are positional). */
export function withLocalThemeLayout(planned: any[], local: any[] | undefined): any[] {
    return planned.map((entry, index) => {
        const mine = local?.[index]
        if (!entry || typeof entry !== 'object' || !mine || typeof mine !== 'object') return entry
        return { ...entry, ...Object.fromEntries(themePresetLocalFields.filter(field => field in mine).map(field => [field, mine[field]])) }
    })
}
function applyPlanToDatabase(plan: SyncPlan, selection: ReturnType<typeof captureSelection>): SyncDeletion[] {
    const db = getDatabase() as any
    for (const [key, value] of Object.entries(plan.settings)) { if (value === null) delete db[key]; else db[key] = value }
    for (const item of plan.modules) { const list = (db.modules ??= []); const index = list.findIndex((m: any) => m.id === item.id); if (index >= 0) list[index] = item; else list.push(item) }
    for (const item of plan.plugins) { const list = (db.plugins ??= []); const index = list.findIndex((p: any) => p.name === item.name); if (index >= 0) list[index] = item; else list.push(item) }
    if (plan.pluginEnabled) for (const plugin of db.plugins ?? []) if (plugin.name in plan.pluginEnabled) plugin.enabled = plan.pluginEnabled[plugin.name]
    for (const added of plan.newCharacters) if (!db.characters.some((c: any) => c.chaId === added.chaId)) { const { chatIds: _ids, ...rest } = added as any; db.characters.push({ ...rest, chats: [], chatPage: 0 }) }
    for (const update of plan.characters) {
        const target = db.characters.find((c: any) => c.chaId === update.chaId); if (!target) continue
        const keep = Object.fromEntries(['chatPage', 'viewScreen', 'inlayViewScreen', 'lastInteraction', 'trashTime', 'chats'].filter(k => k in target).map(k => [k, target[k]]))
        assignInPlace(target, { ...update.fields, ...keep, chaId: update.chaId })
    }
    for (const row of plan.chats) {
        const target = db.characters.find((c: any) => c.chaId === row.characterId); if (!target) continue
        target.chats ??= []
        const existing = target.chats.find((ch: any) => ch.id === row.chat.id)
        if (existing) assignInPlace(existing, row.chat as any); else target.chats.push(row.chat)
    }
    for (const update of [...plan.characters, ...plan.newCharacters.map(c => ({ chaId: c.chaId, chatIds: (c as any).chatIds ?? [] }))]) {
        const target = db.characters.find((c: any) => c.chaId === update.chaId); if (!target) continue
        // Remote membership order first, then chats only this device knows (sibling branches, local-only chats): never dropped.
        const byId = new Map((target.chats ?? []).map((ch: any) => [ch.id, ch]))
        const ordered = update.chatIds.map((id: string) => byId.get(id)).filter(Boolean)
        target.chats = [...ordered, ...(target.chats ?? []).filter((ch: any) => !ordered.includes(ch))]
    }
    const kept: SyncDeletion[] = []
    for (const deletion of plan.deletions) {
        if (deletion.kind === 'chat') {
            const target = db.characters.find((c: any) => c.chaId === deletion.characterId); if (!target) continue
            const open = selection.characterId === deletion.characterId && selection.chatIds.get(deletion.characterId) === deletion.id
            if (open) { const chat = target.chats.find((ch: any) => ch.id === deletion.id); if (chat) chat.risuSyncDeleted = { transaction: plan.transaction, restorable: true }; kept.push(deletion); continue }
            target.chats = target.chats.filter((ch: any) => ch.id !== deletion.id)
        } else if (deletion.kind === 'character') {
            if (selection.characterId === deletion.id) { kept.push(deletion); continue }
            db.characters = db.characters.filter((c: any) => c.chaId !== deletion.id)
        } else if (deletion.kind === 'module') db.modules = (db.modules ?? []).filter((m: any) => m.id !== deletion.id)
        else if (deletion.kind === 'plugin') db.plugins = (db.plugins ?? []).filter((p: any) => p.name !== deletion.id)
    }
    return kept
}
/**
 * Entities this plan would write or remove that the user edited in memory after the pre-plan drain. The save runtime tracks
 * every edit it has not persisted yet (the hold only blocks persistence, not edit controls); the tracked set is empty right
 * after the drain, so anything in it arrived during the plan/hydration/arm waits.
 */
function localEditsOverlap(plan: SyncPlan): string[] {
    const tracked = pendingTrackedChanges(); if (!tracked) return []
    const hits = new Set<string>()
    const chats = new Set([...plan.chats.map(r => `${r.characterId}/${r.chat.id}`), ...plan.deletions.filter(d => d.kind === 'chat').map(d => `${d.characterId}/${d.id}`)])
    const characters = new Set([...plan.characters.map(c => c.chaId), ...plan.newCharacters.map(c => c.chaId), ...plan.deletions.filter(d => d.kind === 'character').map(d => d.id)])
    for (const [characterId, chatId] of tracked.chat) if (chats.has(`${characterId}/${chatId}`)) hits.add(`chat:${characterId}/${chatId}`)
    for (const characterId of tracked.character) if (characters.has(characterId)) hits.add(`character:${characterId}`)
    if ((tracked.root || tracked.botPreset) && (Object.keys(plan.settings).length || plan.pluginEnabled)) hits.add('settings')
    if (tracked.modules && (plan.modules.length || plan.deletions.some(d => d.kind === 'module'))) hits.add('modules')
    if ((tracked.plugins || tracked.pluginCustomStorage) && (plan.plugins.length || plan.pluginEnabled || plan.deletions.some(d => d.kind === 'plugin'))) hits.add('plugins')
    return [...hits]
}
let applying: Promise<SyncApplyOutcome> | null = null
let unresolvedApply: { transaction: string; before?: ReturnType<typeof captureBefore> } | null = null
/** Busy state this module set itself; a manual transfer's busy state is never released here. */
let syncOwnsBusy = false
/** A busy flag held by someone else (manual transfer, import): never this apply's own hold, which transferUnavailable() counts. */
const foreignBusy = () => get(transferBusy) && !syncOwnsBusy
/**
 * Apply admitted remote commits. Outcome-aware: a failure before the canonical save rolls back this client's own snapshot
 * and lets the server roll back its staged media; after a successful save nothing is rewound — the write gate stays on
 * this transaction (header kept) and finish is retried, otherwise the plan is left for startup recovery.
 */
/**
 * Safe-window guard handed in by the coordinator for automatic applies. `window`: why this moment is safe (startup / foreground /
 * reopen / manual). `interacted()`: true once the user touched the app (pointer/keyboard/input) since the window opened — re-asked after
 * every wait, so a plan prepared while the user started playing is released, never armed. Plans whose actual targets include the chat
 * on screen are applied only in a window where that chat was just (re)opened or the user asked (startup/reopen/manual).
 */
export interface SyncApplyGuard { window: 'startup' | 'foreground' | 'reopen' | 'manual'; interacted: () => boolean; planReady?: () => void }
export function applySync(automatic = false, signal?: AbortSignal, guard?: SyncApplyGuard): Promise<SyncApplyOutcome> { return applying ??= applySyncOnce(automatic, signal, guard).finally(() => { applying = null }) }
/** True when the plan's actual targets (chat rows or deletions) include the chat currently on screen. */
export function planTouchesActiveChat(plan: SyncPlan): boolean {
    const s = captureSelection(); if (!s.characterId) return false
    const open = s.chatIds.get(s.characterId); if (!open) return false
    return plan.chats.some(r => r.characterId === s.characterId && r.chat.id === open) || plan.deletions.some(d => (d.kind === 'chat' && d.characterId === s.characterId && d.id === open) || (d.kind === 'character' && d.id === s.characterId))
}
/**
 * RisuBard 1.0.2 (user, 2026-12-06 「전부 적용해보자」, cache): synced settings keys that never reach the open chat's model request — the
 * skin library, TTS/sound (played after the answer) and Bard Painter / persona·lore builder tools (their own requests). characterOrder is
 * not listed: plugins may read it (plugins.svelte.ts allowedDbKeys) and their beforeRequest hooks run inside the request.
 * Every other key (provider, model/prompt presets, activation, personas, lorebook, memory, toggles, prompt overlays incl. promptSettings, Wiki, translator, image settings, plugin storage, and any key not listed here) counts as a dependency of the open chat.
 * Group names: server/node/transfer-sync/nas-sync-projection.cjs SETTINGS_GROUPS ('tts-voice', 'bard-painter'; a group arrives whole).
 */
const REQUEST_NEUTRAL_SETTINGS = new Set(['appSkins',
    'elevenLabKey', 'voicevoxUrl', 'fishSpeechKey', 'huggingfaceKey', 'ttsAutoSpeech', 'playMessage', 'messageSound', 'messageSoundVolume', 'translateSound', 'translateSoundVolume', 'customSounds',
    'bardPainterStyles', 'bardPainterFragments', 'bardPainterDefaultStyleId', 'bardPainterSettings', 'bardPainterLibrary', 'personaBuilderPromptPresets', 'personaBuilderStylePromptPresetId', 'loreBuilderPromptPresets', 'loreBuilderStylePromptPresetId'])
/**
 * What the open chat's next request reads that this plan would change ([] = nothing; no chat open → [] as before). Conservative: the open
 * character (and a group's members), any settings key outside REQUEST_NEUTRAL_SETTINGS (prompt presets, promptSettings, toggles and toggle
 * presets, personas, activation…), a module the runtime activates for this chat (src/ts/process/modules.ts getModules; server pinsFor),
 * matched by id or namespace like getModuleByIds, an enabled plugin's record or any plugin whose enabled flag would change. A bound persona is
 * looked up in the card's personas, then the global ones (personaScopes.ts resolvePersonaById); one found nowhere counts every persona.
 */
export function activeChatDependencyHits(plan: SyncPlan): string[] {
    const s = captureSelection(); if (!s.characterId) return []
    const open = s.chatIds.get(s.characterId); if (!open) return []
    const db = getDatabase() as any, hits: string[] = []
    const character = (db.characters ?? []).find((c: any) => c.chaId === s.characterId), chat = character?.chats?.find((ch: any) => ch.id === open)
    const characters = new Set<string>([s.characterId, ...(character?.type === 'group' && Array.isArray(character.characters) ? character.characters : [])])
    for (const update of plan.characters) if (characters.has(update.chaId)) hits.push('character:' + update.chaId)
    for (const d of plan.deletions) if (d.kind === 'character' && characters.has(d.id)) hits.push('character:' + d.id)
    for (const key of Object.keys(plan.settings ?? {})) if (!REQUEST_NEUTRAL_SETTINGS.has(key)) hits.push('settings:' + key)
    const personas: any[] = Array.isArray(db.personas) ? db.personas : [], own: any[] = Array.isArray(character?.personas) ? character.personas : []
    const persona = chat?.bindedPersona ? own.find(p => p?.id === chat.bindedPersona) ?? personas.find(p => p?.id === chat.bindedPersona) : personas[db.selectedPersona ?? 0]
    const scoped = persona ? [persona] : chat?.bindedPersona ? [...own, ...personas] : []
    const modules = new Set<string>([...(db.enabledModules ?? []), ...(chat?.modules ?? []), ...(character?.modules ?? []),
        ...(typeof db.moduleIntergration === 'string' ? db.moduleIntergration.split(',').map((x: string) => x.trim()) : []),
        ...scoped.flatMap(p => [...(p?.id ? db.personaEnabledModules?.[p.id] ?? [] : []), ...(p?.embeddedModule?.id ? [p.embeddedModule.id] : [])])].filter(id => typeof id === 'string' && id))
    const active = (m: any) => !!m && (modules.has(m.id) || (typeof m.namespace === 'string' && modules.has(m.namespace)))
    const local = (id: string) => (db.modules ?? []).find((m: any) => m?.id === id)
    for (const item of plan.modules) if (active(item) || active(local(item?.id))) hits.push('module:' + item.id)
    for (const d of plan.deletions) if (d.kind === 'module' && (modules.has(d.id) || active(local(d.id)))) hits.push('module:' + d.id)
    const enabled = new Map<string, boolean>((db.plugins ?? []).map((p: any) => [p.name, !!p.enabled]))
    for (const item of plan.plugins) if (enabled.get(item?.name) || item?.enabled) hits.push('plugin:' + item.name)
    for (const d of plan.deletions) if (d.kind === 'plugin' && enabled.get(d.id)) hits.push('plugin:' + d.id)
    if (plan.pluginEnabled) for (const [name, value] of Object.entries(plan.pluginEnabled)) if ((enabled.get(name) ?? false) !== !!value) hits.push('pluginEnabled:' + name)
    return [...new Set(hits)]
}
async function applySyncOnce(automatic: boolean, signal?: AbortSignal, guard?: SyncApplyGuard): Promise<SyncApplyOutcome> {
    if (transferUnavailable()) { if (!automatic) transferStatus.set('기존 작업이 끝나면 동기화를 적용할 수 있어요.'); return { state: 'busy' } }
    // Before arming nothing is mutated and edits made meanwhile are protected by the overlap/recheck rules below, so the app stays
    // usable: the app-wide busy (inert overlay) starts only at arm. Slow plan/hydration on a large library no longer locks the screen.
    transferStatus.set('동기화 변경을 확인하는 중…')
    let plan: SyncPlan | undefined, before: ReturnType<typeof captureBefore> | undefined, resolved = false, tookBusy = false
    try {
        await requestImmediateSave({ flushServer: 'canonical', rejectOnFailure: true, flushSignal: signal }) // drain whatever save is in flight first; pause/disable cancels the flush wait
        if (signal?.aborted) throw new Error('sync apply cancelled') // nothing held yet: a paused/disabled coordinator stops here
        // No hold during the plan wait: the plan runs in the server's exclusive lane (behind a snapshot, possibly for seconds) and local
        // play must keep saving meanwhile. A save that lands between prepare and arm is caught by the server (NAS_SYNC_REPLAN) and by
        // `localEditsOverlap` below; the hold starts only right before arm (after a fresh drain), for the armed stage alone.
        const openedBefore = activeChatSignature()
        plan = await post('/plan', {}, signal)
        guard?.planReady?.() // Server preparation holds no UI/save lock; bound client preparation only after its answer.
        // Safe-window re-check after the wait: the user opened another chat (or character) meanwhile → this plan was prepared for a view
        // that is gone; it is released and the coordinator decides again from the new selection.
        if (!plan!.empty && activeChatSignature() !== openedBefore) throw Object.assign(new Error('대화를 바꿔서 동기화 적용을 다음 기회로 미뤘어요.'), { code: 'SYNC_RECHECK', transaction: plan!.transaction })
        // The user started interacting while the plan was prepared: this is no longer a safe window. Released, nothing held, nothing shown.
        if (!plan!.empty && guard?.interacted()) throw Object.assign(new Error('사용 중이어서 동기화 적용을 미뤘어요.'), { code: 'SYNC_RECHECK', transaction: plan!.transaction })
        // Actual targets, not the preview: a plan that would splice into the chat on screen waits for that chat to be reopened (or startup/manual).
        if (!plan!.empty && guard && !['startup', 'reopen', 'manual'].includes(guard.window) && planTouchesActiveChat(plan!)) throw Object.assign(new Error('열어 둔 대화에 받은 변경이 있어 다시 열 때 적용해요.'), { code: 'SYNC_RECHECK', reason: 'active-chat', transaction: plan!.transaction })
        // RisuBard 1.0.2 (user, 2026-12-06, cache): a plan that changes what the open chat's request reads (card, presets, promptSettings,
        // toggles, persona, active modules, enabled plugins) waits for the same windows, so a turn-to-turn foreground apply never changes the
        // request's system part mid-session. One plan is applied whole (chat rows are pinned to these units), so it waits as a unit.
        if (!plan!.empty && guard && !['startup', 'reopen', 'manual'].includes(guard.window) && activeChatDependencyHits(plan!).length) throw Object.assign(new Error('열어 둔 대화가 쓰는 설정(카드·프리셋·모듈·플러그인·토글 등)에 받은 변경이 있어 대화를 다시 열 때 적용해요.'), { code: 'SYNC_RECHECK', reason: 'active-chat', transaction: plan!.transaction })
        // The synced form of themePresets carries no device-local layout fields; this device keeps its own (per entry) so the
        // echo sent to arm, the bytes saved and the server's verification all describe the same entries.
        if (!plan!.empty && Array.isArray(plan!.settings?.themePresets)) plan!.settings = { ...plan!.settings, themePresets: withLocalThemeLayout(plan!.settings.themePresets, (getDatabase() as any).themePresets) }
        if (plan!.empty) { resolved = true; const waiting = !!plan!.pending?.length; transferStatus.set(waiting ? '받은 변경 중 차이를 확인할 자료가 있어요. 기존 자료는 유지돼요.' : '적용할 동기화 변경이 없어요.'); return { state: waiting ? 'review-needed' : 'empty', pending: plan!.pending } }
        const db = getDatabase()
        for (const row of plan!.chats) {
            const target = db.characters.find(c => c.chaId === row.characterId), index = target?.chats.findIndex(ch => ch.id === row.chat.id) ?? -1
            if (target && index >= 0) await ensureChatHydrated(target.chats, index, target.chaId)
            row.chat = normalizeChat(row.chat)
        }
        // A late response is re-checked against the present: generation/import/streaming started meanwhile, or the caller gave up
        // (disable, deadline) → the prepared plan is released, nothing applied.
        if (signal?.aborted || activityBlocksSync() || foreignBusy()) { throw Object.assign(new Error(signal?.aborted ? 'sync apply cancelled' : '다른 작업이 시작돼 동기화 적용을 미뤘어요.'), { code: 'SYNC_RECHECK', transaction: plan!.transaction }) }
        // The user's own edits win over the plan: a plan that would overwrite something edited during the waits is abandoned before
        // any mutation. The server releases its staged media/journal only after proving nothing of it was saved; the edits stay
        // tracked for the next ordinary save, and the caller plans again (the saved edit then meets the remote head as a branch).
        const defer = async (dirty: string[], armed: boolean): Promise<SyncApplyOutcome> => {
            const verdict = await finishWithRetry(plan!.transaction, false)
            if (verdict?.state === 'rolled-back' || !armed) {
                // Not armed: the server write gate never moved to this plan, so ordinary saves may flow even if the release call failed.
                resolved = true; transferStatus.set('적용 중 수정된 항목이 있어 동기화 적용을 미뤘어요. 수정 내용을 먼저 저장합니다.')
                return { state: 'deferred', transaction: plan!.transaction, deferred: dirty, error: verdict?.state === 'rolled-back' ? undefined : String(verdict?.error ?? 'release unconfirmed') }
            }
            transferStatus.set('동기화 적용을 미루는 중 서버 확인에 실패했어요. 아래에서 적용 결과 확인을 다시 시도할 수 있어요.')
            return { state: 'finish-pending', transaction: plan!.transaction, error: String(verdict?.error ?? 'unreachable'), deferred: dirty }
        }
        let dirty = localEditsOverlap(plan!)
        if (dirty.length) return await defer(dirty, false)
        const selection = captureSelection()
        const kept = plan!.deletions.filter(d => (d.kind === 'chat' && selection.characterId === d.characterId && selection.chatIds.get(d.characterId!) === d.id) || (d.kind === 'character' && selection.characterId === d.id))
        // Arm first: from here the server admits only saves carrying this transaction, so no autosave can persist a half-applied state.
        // The hold and the app-wide busy start here and end with the verdict: the armed stage is the only one that must not be interleaved.
        await requestImmediateSave({ flushServer: 'canonical', rejectOnFailure: true, flushSignal: signal }) // a save queued during the plan wait persists first (arm then sees it as REPLAN if it touched the plan)
        if (signal?.aborted || activityBlocksSync() || foreignBusy()) throw Object.assign(new Error(signal?.aborted ? 'sync apply cancelled' : '다른 작업이 시작돼 동기화 적용을 미뤘어요.'), { code: 'SYNC_RECHECK', transaction: plan!.transaction })
        if (guard?.interacted() || (!plan!.empty && activeChatSignature() !== openedBefore)) throw Object.assign(new Error('사용 중이어서 동기화 적용을 미뤘어요.'), { code: 'SYNC_RECHECK', transaction: plan!.transaction }) // last check before anything is held or shown
        syncSaveHold.set(true) // from here only this transaction's own saves may persist
        tookBusy = true; syncOwnsBusy = true; transferBusy.set(true); syncBusyOwned.set(true)
        try {
            await post('/arm', { transaction: plan!.transaction, chats: plan!.chats.map(row => ({ characterId: row.characterId, chat: row.chat })), settings: plan!.settings,
                characters: [...plan!.characters.map(c => ({ chaId: c.chaId, fields: c.fields })), ...plan!.newCharacters.map(c => { const { chatIds: _i, chats: _c, chatPage: _p, ...fields } = c as any; return { chaId: c.chaId, fields: { ...fields, chaId: c.chaId } } })],
                modules: plan!.modules, plugins: plan!.plugins, pluginEnabled: plan!.pluginEnabled, keptDeletions: kept })
        } catch (error: any) {
            if (error.code === 'NAS_SYNC_REPLAN') return await defer(['baseline-changed'], false) // a legitimate write reached a planned entity after prepare
            throw error
        }
        dirty = localEditsOverlap(plan!)
        if (dirty.length) return await defer(dirty, true) // edited while arming: still nothing mutated, the gate is released by the verdict
        forageStorage.realStorage.syncTransaction = plan!.transaction
        // From here every failure (snapshot, mutation, selection, ordering, save) is settled by the server, which compares each
        // planned entity with its pre-apply baseline: a rejected or thrown step is never proof that nothing was persisted.
        let saveError: unknown = null
        try {
            before = captureBefore(plan!)
            applyPlanToDatabase(plan!, selection)
            restoreSelection(selection)
            checkCharOrder()
            transferStatus.set('동기화 변경을 저장하는 중…')
            // Chat membership deletions must track their owner even when its metadata is deferred.
            await requestImmediateSave({ chats: plan!.chats.map(row => [row.characterId, row.chat.id!] as [string, string]), characters: [...plan!.characters, ...plan!.newCharacters].map(c => c.chaId).concat(plan!.deletions.flatMap(d => d.kind === 'chat' && d.characterId ? [d.characterId] : [])), flushServer: 'canonical', rejectOnFailure: true, syncOwned: true })
        } catch (error) { saveError = error }
        const result = await finishWithRetry(plan!.transaction, saveError === null)
        if (result?.state === 'applied') {
            resolved = true; forageStorage.realStorage.syncTransaction = undefined
            void import('./chatDeviceLabel').then(m => m.refreshChatDeviceLabelsIfShown()).catch(() => {}) // RisuBard 0.9.91-ver3: marks for chats this apply added or moved
            transferStatus.set(result.pending?.length || result.keptDeletions?.length ? '일부 적용 완료 · 확인할 변경이 남아 있어요.' : '동기화 적용 완료')
            return { state: result.pending?.length || result.keptDeletions?.length ? 'applied-pending' : 'applied', transaction: plan!.transaction, pending: result.pending, keptDeletions: result.keptDeletions }
        }
        if (result?.state === 'rolled-back') {
            // Server proved every planned entity untouched: only now is the in-memory rewind safe.
            if (before) restoreBefore(before)
            resolved = true; forageStorage.realStorage.syncTransaction = undefined
            transferStatus.set('동기화 변경을 저장하지 못해 되돌렸어요. ' + String(saveError ?? ''))
            return { state: 'save-failed', transaction: plan!.transaction, error: String(saveError ?? result.error ?? '') }
        }
        // Mixed/unknown (partial save, finish unreachable, server error after commit): keep the local state and the journal. The
        // transaction header is dropped so no autosave can pass the server gate, and the local save hold stays until recovery settles it.
        forageStorage.realStorage.syncTransaction = undefined
        transferStatus.set('동기화 변경의 저장 결과를 확인하지 못했어요. 아래에서 적용 결과 확인을 다시 시도할 수 있어요. 자료와 복구 기록은 보관 중이에요.')
        return { state: 'finish-pending', transaction: plan!.transaction, error: String(saveError ?? result?.error ?? '') }
    } catch (error: any) {
        // Failure before the plan was armed: nothing was mutated, nothing to rewind; the hold is released. A prepared plan is released
        // on the server too (best effort: the next plan call returns the same prepared plan otherwise).
        transferStatus.set(String(error))
        if (!tookBusy) {
            resolved = true
            if (error?.code === 'SYNC_RECHECK') { await finishWithRetry(error.transaction, false).catch(() => null); return { state: error.reason === 'active-chat' ? 'deferred-active-chat' : 'deferred', transaction: error.transaction, deferred: [error.reason ?? 'activity'], error: String(error) } }
            if (plan?.transaction && !plan.empty && !tookBusy) await finishWithRetry(plan.transaction, false).catch(() => null)
        }
        else {
            // Armed but the outcome never reached the server verdict path (e.g. the finish call itself threw): keep hold and journal.
            forageStorage.realStorage.syncTransaction = undefined
            transferStatus.set('동기화 적용 결과를 확인하지 못했어요. 아래에서 적용 결과 확인을 다시 시도할 수 있어요. 자료와 복구 기록은 보관 중이에요.')
            return { state: 'finish-pending', transaction: plan?.transaction, error: String(error) }
        }
        throw error
    } finally {
        if (resolved) syncSaveHold.set(false)
        // Busy ownership: only a busy this apply took (at arm) is released or kept here; a foreign transfer that began before arm keeps its own flag.
        syncOwnsBusy = tookBusy && !resolved && !!plan && !plan.empty
        unresolvedApply = syncOwnsBusy ? { transaction: plan!.transaction, before } : null
        syncApplyRecovery.set(unresolvedApply ? 'pending' : null)
        if (tookBusy) { transferBusy.set(syncOwnsBusy); syncBusyOwned.set(syncOwnsBusy) }
    }
}
interface PartialSyncUnit {
    kind: 'setting' | 'character' | 'chat' | 'module' | 'plugin' | 'pluginEnabled' | 'deletion'
    id: string; key?: string; characterId?: string; state: 'expected' | 'before' | 'other'
    fields?: string[]; expectedHash: string | null; beforeHash: string | null; currentHash: string | null
}
/** Reconstruct only missing units from the original armed plan; its expected hashes are never rearmed or weakened. */
async function resumePartialSync(transaction: string, detail: { resumable?: boolean; units?: PartialSyncUnit[] } | undefined, startup: boolean) {
    if (!detail?.resumable || !Array.isArray(detail.units) || detail.units.some(u => u.state === 'other')) throw new Error('Sync recovery requires review')
    const missing = detail.units.filter(u => u.state === 'before')
    if (!missing.length || missing.some(u => u.kind === 'deletion' || u.kind === 'pluginEnabled')) throw new Error('Sync recovery cannot reconstruct these changes')
    const memoryBefore = startup ? JSON.stringify(getDatabase()) : undefined
    const original: SyncPlan = await post('/plan')
    if (original.transaction !== transaction || original.phase !== 'saving' || activityBlocksSync() || foreignBusy()) throw new Error('Sync recovery state changed')
    const partial: SyncPlan = { ...original, settings: {}, characters: [], newCharacters: [], chats: [], modules: [], plugins: [], deletions: [], pluginEnabled: null }
    const db = getDatabase() as any
    const hash = (v: unknown) => hashLocalJson(JSON.parse(JSON.stringify(v)))
    const project = (v: any, fields: string[] | undefined) => v && fields && fields.every(k => v[k] !== undefined) ? Object.fromEntries(fields.map(k => [k, v[k]])) : undefined
    for (const unit of missing) {
        let value: any, local: any
        if (unit.kind === 'setting') {
            if (!(unit.id in original.settings)) throw new Error('Sync recovery setting is missing')
            value = original.settings[unit.id]
            if (unit.id === 'themePresets' && Array.isArray(value)) value = withLocalThemeLayout(value, db.themePresets)
            partial.settings[unit.id] = value
            local = unit.id in db ? db[unit.id] : null
        } else if (unit.kind === 'character') {
            const update = original.characters.find(c => c.chaId === unit.id)
            const added = original.newCharacters.find(c => c.chaId === unit.id)
            if (update) { value = update.fields; partial.characters.push(update) }
            else if (added) {
                const { chatIds: _i, chats: _c, chatPage: _p, ...fields } = added as any
                value = { ...fields, chaId: added.chaId }; partial.newCharacters.push(added)
            } else throw new Error('Sync recovery character is missing')
            if (!unit.fields || Object.keys(value).length !== unit.fields.length || !unit.fields.every(k => Object.hasOwn(value, k))) throw new Error('Sync recovery character fields changed')
            local = project(db.characters.find((c: any) => c.chaId === unit.id), unit.fields)
        } else if (unit.kind === 'chat') {
            const row = original.chats.find(r => r.characterId === unit.characterId && r.chat.id === unit.id)
            if (!row) throw new Error('Sync recovery chat is missing')
            const chat = normalizeChat(row.chat)
            if (!unit.fields || Object.keys(JSON.parse(JSON.stringify(chat))).length !== unit.fields.length || !unit.fields.every(k => Object.hasOwn(chat, k))) throw new Error('Sync recovery chat fields changed')
            value = chat; partial.chats.push({ ...row, chat })
            local = project(db.characters.find((c: any) => c.chaId === unit.characterId)?.chats?.find((c: any) => c.id === unit.id), unit.fields)
        } else if (unit.kind === 'module' || unit.kind === 'plugin') {
            const list = unit.kind === 'module' ? original.modules : original.plugins
            value = list.find(c => (unit.kind === 'module' ? c.id : c.name) === unit.id)
            if (!value) throw new Error('Sync recovery resource is missing')
            ;(unit.kind === 'module' ? partial.modules : partial.plugins).push(value)
            local = (db[unit.kind + 's'] ?? []).find((c: any) => (unit.kind === 'module' ? c.id : c.name) === unit.id)
        }
        if (value === undefined || await hash(value) !== unit.expectedHash) throw new Error('Sync recovery material does not match the armed version')
        // Live retry never overwrites memory: only the values already applied by this client may be saved again.
        if (!startup && (local === undefined || await hash(local) !== unit.expectedHash)) throw new Error('Sync recovery preserves newer unsaved edits')
    }
    if (activityBlocksSync() || foreignBusy() || (startup && JSON.stringify(getDatabase()) !== memoryBefore)) throw new Error('Sync recovery state changed')
    const before = startup ? captureBefore({ ...partial, settings: { ...partial.settings, characterOrder: db.characterOrder } }) : undefined
    let wrote = false
    forageStorage.realStorage.syncTransaction = transaction
    try {
        if (startup) {
            const selection = captureSelection()
            applyPlanToDatabase(partial, selection)
            restoreSelection(selection)
            checkCharOrder()
        }
        const scope = { transaction, characters: [...partial.characters, ...partial.newCharacters].map(c => c.chaId), chats: partial.chats.map(row => [row.characterId, row.chat.id!] as [string, string]) }
        if (startup) {
            const valueOf = async (database: any, unit: PartialSyncUnit, remote: boolean): Promise<any> => {
                const character = database.characters?.find((c: any) => c.chaId === (unit.characterId ?? unit.id))
                if (unit.kind === 'setting') return Object.hasOwn(database, unit.id) ? database[unit.id] : undefined
                if (unit.kind === 'character') return character ? Object.fromEntries(Object.entries(character).filter(([k]) => k !== 'chats')) : undefined
                if (unit.kind === 'chat') {
                    const index = character?.chats?.findIndex((c: any) => c.id === unit.id) ?? -1
                    if (index < 0) return undefined
                    return remote ? (await forageStorage.realStorage.fetchRawChatContent(unit.characterId!, index, unit.id)) ?? undefined : character.chats[index]
                }
                if (unit.kind === 'pluginEnabled') return Object.fromEntries((database.plugins ?? []).filter((p: any) => p.name in (original.pluginEnabled ?? {})).map((p: any) => [p.name, p.enabled ?? false]))
                if (unit.kind === 'deletion') return unit.key === 'chat' ? !!character?.chats?.some((c: any) => c.id === unit.id) : unit.key === 'character' ? !!character : (database[unit.key + 's'] ?? []).some((c: any) => (unit.key === 'plugin' ? c.name : c.id) === unit.id)
                return (database[unit.kind + 's'] ?? []).find((c: any) => (unit.kind === 'plugin' ? c.name : c.id) === unit.id)
            }
            const fingerprint = async (value: unknown) => value === undefined ? null : hash(normalizeJSON(value))
            const allowed = await Promise.all(detail.units.map(async unit => ({ unit, hashes: [unit.currentHash,
                ...(unit.state === 'before' ? [await fingerprint(await valueOf(getDatabase(), unit, false))] : [])] })))
            await writePartialSyncResume(scope, async baseline => {
                for (const { unit, hashes } of allowed) {
                    if (!hashes.includes(await fingerprint(await valueOf(baseline, unit, true)))) throw new Error('Sync recovery canonical data changed')
                }
            })
        }
        else await requestImmediateSave({ characters: scope.characters, chats: scope.chats, flushServer: 'canonical', rejectOnFailure: true, syncOwned: true })
        wrote = true
        const result = await finishWithRetry(transaction, true)
        if (result?.state !== 'applied') throw new Error(result?.error ?? 'Sync recovery completion is unconfirmed')
        return result
    } catch (error) {
        if (before && !wrote && !(error as any)?.persisted) restoreBefore(before)
        throw error
    } finally { forageStorage.realStorage.syncTransaction = undefined }
}
/** Retry only this client's unresolved transaction; the server must prove saved or untouched before any hold is released. */
export function retrySyncApply(): Promise<SyncApplyOutcome> {
    if (applying || !unresolvedApply || !syncOwnsBusy || !get(syncSaveHold)) return Promise.resolve({ state: 'busy' })
    const pending = unresolvedApply
    syncApplyRecovery.set('running')
    transferStatus.set('이전 동기화 적용 결과를 확인하는 중…')
    applying = (async (): Promise<SyncApplyOutcome> => {
        let result = await finishWithRetry(pending.transaction, false)
        if (result?.state === 'partial' && result.detail?.resumable) result = await resumePartialSync(pending.transaction, result.detail, false)
        // A lost rollback response leaves no server plan. Only a client that never mutated may safely unlock without a receipt.
        if (result?.state === 'idle' && !pending.before) result.state = 'rolled-back'
        if (result?.state !== 'applied' && result?.state !== 'rolled-back') {
            const error = result?.state === 'idle' ? '앱을 다시 열어 저장된 상태를 확인해 주세요. 현재 자료는 덮어쓰지 않았어요.' : String(result?.error ?? '서버 응답을 확인하지 못했어요.')
            transferStatus.set(result?.state === 'idle' ? error : '적용 결과 확인 대기 · 자료와 복구 기록은 보관 중이에요. 다시 시도해 주세요.')
            return { state: 'finish-pending', transaction: pending.transaction, error }
        }
        if (result.state === 'rolled-back' && pending.before) restoreBefore(pending.before)
        forageStorage.realStorage.syncTransaction = undefined
        unresolvedApply = null; syncOwnsBusy = false
        if (result.state === 'applied') void import('./chatDeviceLabel').then(m => m.refreshChatDeviceLabelsIfShown()).catch(() => {}) // RisuBard 0.9.91-ver3
        syncSaveHold.set(false); transferBusy.set(false); syncBusyOwned.set(false)
        const state = result.state === 'rolled-back' ? 'save-failed' : result.pending?.length || result.keptDeletions?.length ? 'applied-pending' : 'applied'
        transferStatus.set(state === 'save-failed' ? '저장되지 않은 변경을 되돌렸어요. 받은 자료는 보관 중이며 다시 다운로드할 수 있어요.' : state === 'applied-pending' ? '일부 적용 완료 · 확인할 변경이 남아 있어요.' : '이 기기에 적용 완료')
        return { state, transaction: pending.transaction, pending: result.pending, keptDeletions: result.keptDeletions }
    })().catch((error): SyncApplyOutcome => {
        transferStatus.set('적용 결과 확인 실패 · 자료와 복구 기록을 보관 중이에요.')
        return { state: 'finish-pending', transaction: pending.transaction, error: String(error) }
    }).finally(() => { applying = null; syncApplyRecovery.set(unresolvedApply ? 'pending' : null) })
    return applying
}
/** Ask the server to settle the transaction. Returns the server verdict, or null when it stayed unreachable. */
async function finishWithRetry(transaction: string, confirmed: boolean) {
    for (let attempt = 0; attempt < 3; attempt++) {
        try { return await post('/finish', { transaction, confirmed }) }
        catch (error: any) {
            if (error.code === 'NAS_SYNC_PARTIAL') return { state: 'partial', error: String(error), detail: error.detail }
            if (error.status && error.status !== 423 && error.status < 500) return { state: 'retained', error: String(error) }
            await new Promise(r => setTimeout(r, 300 * (attempt + 1)))
        }
    }
    return null
}
/** Startup: right after manual-transfer recovery, before autosave/plugins/generation. */
export async function recoverSync() {
    let pending: { transaction: string; phase: string }[] = []
    // Fail closed: only a server without the endpoint (legacy build) may be bypassed; a transient failure retries, then stops startup.
    for (let attempt = 0; ; attempt++) {
        try { pending = await (await syncRequest('/recovery')).json(); break }
        catch (error: any) {
            if (error.status === 404) return
            if (attempt >= 2) { transferStatus.set('동기화 복구 상태를 확인하지 못했어요. 서버 연결을 확인한 뒤 다시 열어 주세요.'); throw new Error('NAS 동기화 복구 상태를 확인할 수 없어요: ' + String(error)) }
            await new Promise(r => setTimeout(r, 300 * (attempt + 1)))
        }
    }
    if (!pending.length) { unresolvedApply = null; syncApplyRecovery.set(null); syncSaveHold.set(false); if (syncOwnsBusy) { syncOwnsBusy = false; transferBusy.set(false); syncBusyOwned.set(false) } return } // the server completed everything (e.g. a lost finish response); an own busy is released with its owned flag
    const tookBusy = syncOwnsBusy || !get(transferBusy) // never release a manual transfer's busy state
    if (tookBusy) { transferBusy.set(true); syncOwnsBusy = true; syncBusyOwned.set(true) }
    syncSaveHold.set(true)
    try {
        for (const record of pending) {
            try { forageStorage.realStorage.syncTransaction = record.transaction; await post('/finish', { transaction: record.transaction }) }
            catch (error: any) {
                if (error.code === 'NAS_SYNC_PARTIAL' && error.detail?.resumable) {
                    try { await resumePartialSync(record.transaction, error.detail, true); continue }
                    catch (resumeError) { error = resumeError }
                }
                transferStatus.set(String(error))
                // The confirmation dialog renders inside the inert <main>: release the own app-wide busy while the user decides (the
                // save hold stays, so nothing persists meanwhile) and take it back for the hold request. A manual transfer's busy is untouched.
                if (tookBusy) { transferBusy.set(false); syncBusyOwned.set(false) }
                let holdInstead: boolean
                try { holdInstead = await alertConfirm('동기화 적용 복구를 완료하지 못했어요. 현재 대화와 복구 자료를 보관한 채 이번 복구를 보류하고 앱을 열까요?\n' + String(error)) }
                finally { if (tookBusy) { transferBusy.set(true); syncBusyOwned.set(true) } }
                if (!holdInstead) throw error
                await post('/hold', { transaction: record.transaction, confirmed: true })
                transferStatus.set('동기화 복구를 보류했어요. 현재 대화와 복구 자료는 그대로 보관돼요.')
            } finally { forageStorage.realStorage.syncTransaction = undefined }
        }
        unresolvedApply = null; syncApplyRecovery.set(null)
        syncSaveHold.set(false) // every pending plan was finished or explicitly held
    } finally { if (tookBusy) { syncOwnsBusy = false; transferBusy.set(false); syncBusyOwned.set(false) } }
}
export { transferBusy as syncBusy, transferStatus as syncStatusText }
/**
 * RisuBard 2026-12-07 「대화 NAS 백업」 (chatBackup.ts): applies chat rows the chat backup service prepared (receive or revert) with the
 * same steps and rules as applySync — nothing is held while the rows are checked; arm moves the server write gate to the transaction;
 * the rows replace chats in place (same object, assignInPlace) or are added; the canonical save carries the transaction; finish
 * settles it. A rewind happens only after the server proved nothing was saved; an unknown outcome keeps the save hold and the app busy
 * until startup recovery (recoverSync, which the server answers for this transaction too). Only chats: no card, setting, module or plugin.
 */
/** Codex R2: a chat-backup receive/revert waits only for work running now and for a generation/Wiki mark on its own rows,
 *  never for a leftover mark on some other chat (the server already skips such chats one by one). */
function chatRowsBlocked(plan: SyncPlan) {
    if (applying || get(transferBusy) || get(syncSaveHold) || get(doingChat) || get(isAnyGenerating) || get(importSession).phase !== 'idle') return true
    const db = getDatabase()
    return plan.chats.some(row => {
        const chat = db.characters.find(c => c.chaId === row.characterId)?.chats.find(ch => ch.id === row.chat.id)
        return !!(chat?.isStreaming || chat?.risuBardWikiReboot)
    })
}
export async function applyChatRows(prepared: { transaction: string; chats: { characterId: string; chat: Chat }[] }, armPath = '/chat-backup/arm'): Promise<SyncApplyOutcome> {
    const plan: SyncPlan = { transaction: prepared.transaction, phase: 'prepared', settings: {}, pluginEnabled: null, characters: [], newCharacters: [], modules: [], plugins: [], deletions: [], pending: [],
        chats: prepared.chats.map(row => ({ characterId: row.characterId, chat: row.chat, update: true, root: row.chat.id!, head: '' })) }
    let armed = false, resolved = false, before: ReturnType<typeof captureBefore> | undefined
    const release = async (error: unknown): Promise<SyncApplyOutcome> => {
        const verdict = await finishWithRetry(plan.transaction, false)
        resolved = verdict?.state === 'rolled-back' || verdict?.state === 'idle'
        if (!resolved) { transferStatus.set('받기를 멈추는 중 서버 확인에 실패했어요. 앱을 다시 열면 이어서 정리해요. 자료와 복구 기록은 보관 중이에요.'); return { state: 'finish-pending', transaction: plan.transaction, error: String(error) } }
        return { state: 'deferred', transaction: plan.transaction, error: String((error as any)?.message ?? error) }
    }
    try {
        if (chatRowsBlocked(plan)) return await release('다른 작업이 진행 중이에요. 끝난 뒤 다시 받아 주세요.')
        const db = getDatabase()
        for (const row of plan.chats) {
            const target = db.characters.find(c => c.chaId === row.characterId), index = target?.chats.findIndex(ch => ch.id === row.chat.id) ?? -1
            if (target && index >= 0) await ensureChatHydrated(target.chats, index, target.chaId)
            row.chat = normalizeChat(row.chat)
        }
        await requestImmediateSave({ flushServer: 'canonical', rejectOnFailure: true }) // a save queued meanwhile persists first (arm then sees it)
        if (chatRowsBlocked(plan)) return await release('다른 작업이 시작돼 받기를 멈췄어요. 이 기기의 자료는 바뀌지 않았어요.')
        if (localEditsOverlap(plan).length) return await release('받는 동안 바뀐 대화가 있어 멈췄어요. 이 기기의 자료는 바뀌지 않았어요. 다시 받아 주세요.')
        const selection = captureSelection()
        syncSaveHold.set(true); transferBusy.set(true); armed = true
        try { await post(armPath, { transaction: plan.transaction, chats: plan.chats.map(row => ({ characterId: row.characterId, chat: row.chat })) }) }
        catch (error: any) {
            if (error?.code === 'CHAT_BACKUP_REPLAN') return await release(error) // the server answered: not armed
            transferStatus.set('받기의 서버 확인에 실패했어요. 앱을 다시 열면 이어서 정리해요. 자료와 복구 기록은 보관 중이에요.')
            return { state: 'finish-pending', transaction: plan.transaction, error: String(error) } // a lost arm response may have armed it
        }
        // Codex R1 (as applySync re-checks): a planned chat edited while arming → nothing changed; the server's verdict releases it.
        if (localEditsOverlap(plan).length) return await release('받는 동안 바뀐 대화가 있어 멈췄어요. 이 기기의 자료는 바뀌지 않았어요. 다시 받아 주세요.')
        forageStorage.realStorage.syncTransaction = plan.transaction
        let saveError: unknown = null
        try {
            before = captureBefore(plan)
            applyPlanToDatabase(plan, selection)
            restoreSelection(selection)
            transferStatus.set('받은 대화를 저장하는 중…')
            await requestImmediateSave({ chats: plan.chats.map(row => [row.characterId, row.chat.id!] as [string, string]), flushServer: 'canonical', rejectOnFailure: true, syncOwned: true })
        } catch (error) { saveError = error }
        const result = await finishWithRetry(plan.transaction, saveError === null)
        if (result?.state === 'applied') { resolved = true; void import('./chatDeviceLabel').then(m => m.refreshChatDeviceLabelsIfShown()).catch(() => {}); return { state: 'applied', transaction: plan.transaction } }
        if (result?.state === 'rolled-back') { if (before) restoreBefore(before); resolved = true; return { state: 'save-failed', transaction: plan.transaction, error: String(saveError ?? result.error ?? '') } }
        transferStatus.set('받은 대화의 저장 결과를 확인하지 못했어요. 앱을 다시 열면 이어서 마무리해요. 자료와 복구 기록은 보관 중이에요.')
        return { state: 'finish-pending', transaction: plan.transaction, error: String(saveError ?? result?.error ?? '') }
    } catch (error) {
        if (!armed) { await release(error).catch(() => null); throw error } // failed before anything was held or changed
        transferStatus.set('받은 대화의 저장 결과를 확인하지 못했어요. 앱을 다시 열면 이어서 마무리해요. 자료와 복구 기록은 보관 중이에요.')
        return { state: 'finish-pending', transaction: plan.transaction, error: String(error) }
    } finally {
        forageStorage.realStorage.syncTransaction = undefined
        if (armed && resolved) { syncSaveHold.set(false); transferBusy.set(false) }
    }
}
