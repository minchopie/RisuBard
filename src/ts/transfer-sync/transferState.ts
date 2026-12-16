import { writable } from 'svelte/store'
export const transferBusy = writable(false)
/** True while `transferBusy` is held by the NAS sync apply (armed stage or startup recovery): the busy overlay then offers a pause. */
export const syncBusyOwned = writable(false)
/** Only an unresolved apply from this running client can be retried without reloading its canonical data. */
export const syncApplyRecovery = writable<'pending' | 'running' | null>(null)
export const transferStatus = writable('')
/** While set, ordinary autosave is held: only the NAS sync apply's own saves (syncOwned) may persist. Cleared on a verified
 *  finish, a proven rollback or an explicit recovery hold; an unresolved outcome keeps it so no autosave can overwrite evidence. */
export const syncSaveHold = writable(false)
/** Set to Date.now() by the save runtime after an ordinary (not sync-owned) save persisted: the NAS sync coordinator's trigger. */
export const canonicalSaveSettled = writable(0)
/** 1.0.2-ver7 (Codex R7): true while 「대화 NAS 백업」 uploads, or prepares and applies a receive/revert (chatBackup.ts). The app code
 *  「지금 적용」 and the PC 「서버 끄기」 treat it as busy, so no restart or exit cuts it short; replies and saves go on meanwhile. */
export const chatBackupRunning = writable(false)
