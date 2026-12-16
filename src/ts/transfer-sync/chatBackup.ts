// RisuBard 2026-12-07 「대화 NAS 백업」 (transfer-sync): the client of /api/nas-sync/chat-backup/* (server/node/transfer-sync/chat-backup.cjs).
// Upload: every chat of every character with its memory/Wiki and save slots → one NAS file. Receive/revert: the server prepares the
// rows, nasSync.ts applyChatRows saves them through the NAS sync apply steps. Nothing here touches cards, settings, modules or plugins.
import { get } from 'svelte/store'
import { requestImmediateSave } from '../globalApi.svelte'
import { doingChat, isAnyGenerating } from '../process/generationState'
import { importSession } from '../importSession'
import { syncRequest, applyChatRows, type SyncApplyOutcome } from './nasSync'
import { transferBusy, syncSaveHold, chatBackupRunning } from './transferState'
import { thisDeviceKind } from './chatDeviceLabel'
import { DEVICE_KIND_LABEL, type SyncDeviceKind } from './nasSyncUi'

export interface ChatBackupEntry {
    name: string; createdAt: number | null; damaged?: boolean; incomplete?: boolean; device?: { kind: SyncDeviceKind; name: string; id?: string }
    /** 2026-12-11 (ver9), upload reply only: this device's older NAS backups removed / not removable / kept because a receive here uses them /
     *  left because an older version's record cannot prove it is this device's (`unsure`), or why none were looked at (`verify`: the new
     *  backup did not read back the same; `list`: the NAS list could not be read). */
    prune?: { removed: string[]; failed: string[]; kept: string[]; unsure?: string[]; stopped?: 'verify' | 'list' }
    skipped?: { chaId: string; chatId: string; name: string; reason: string }[]
    characters?: ChatBackupCharacter[]; characterCount?: number; chatCount?: number; memoryFiles?: number; bytes?: number
}
/** 2026-12-11 (ver8): one backup character; `match` = the character of this device its chats go to by default (server list: the same
 *  chaId, the same card by the play-set rule, or the only character of that name; `target` null = 받지 않음 until the user picks one). */
export interface ChatBackupCharacter {
    chaId: string; name: string; chats: number; messages: number; originalId?: string; type?: 'group' | 'character'
    match?: { target: string | null; by: 'id' | 'card' | 'name' | null; candidates: string[] }
}
export interface ChatBackupSummary {
    name?: string; restore?: string; replaced: number; added: number; unchanged: number; notSelected: number; missingMedia: number
    skippedCharacters: { chaId: string; name: string; chats: number }[]; skippedChats: { characterId: string; chatId: string; name?: string; reason: string }[]
    /** ver8: which character of this device each backup character's chats went to (chats = replaced + added + unchanged). */
    received?: { chaId: string; name: string; target: string; targetName: string; chats: number }[]
    /** ver8 (Codex R2): memory files received into another character that still name a lore entry the receiving card does not have. */
    unlinked?: number
}
export interface ChatRestorePoint {
    id: string; kind: 'receive' | 'revert'; createdAt: number; state: 'applied' | 'reverted' | 'abandoned'; replaced: number; added: number
    source: { name?: string | null; device?: { kind: SyncDeviceKind; name: string } | null; createdAt?: number; restore?: string } | null
    chats: { characterId: string; chatId: string; name: string; action: 'replace' | 'add' }[]
}
/** Codex R2: a receive the startup recovery could not finish and the user held; it waits for 「이어서 마무리」 or 「마무리하지 않고 정리」. */
export interface HeldChatBackup { transaction: string; phase: string; heldAt: number; kind: 'receive' | 'revert' | null; source: ChatRestorePoint['source']; chats: ChatRestorePoint['chats'] }
export type ChatBackupOutcome = (SyncApplyOutcome | { state: 'empty' }) & { summary?: ChatBackupSummary }

const post = async (path: string, body: unknown = {}) => (await syncRequest(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()
export const listChatBackups = async (): Promise<ChatBackupEntry[]> => (await syncRequest('/chat-backup/list')).json()
export const chatRestorePoints = async (): Promise<ChatRestorePoint[]> => (await syncRequest('/chat-backup/local')).json()
export const chatBackupProgress = async (signal?: AbortSignal) => (await syncRequest('/chat-backup/progress', { signal })).json()
/** Deletes one NAS backup (the panel asks first). */
export const removeChatBackup = (name: string) => post('/chat-backup/remove', { name, confirmed: true })
/** Deletes one local restore point (the panel asks first). */
export const removeChatRestorePoint = (id: string) => post('/chat-backup/local/remove', { id, confirmed: true })
export const heldChatBackups = async (): Promise<HeldChatBackup[]> => (await syncRequest('/chat-backup/held')).json()
/** 「이어서 마무리」 of a held receive (the server finishes it like the startup recovery or holds it again). */
export const resumeChatBackup = (transaction: string) => marked(() => post('/chat-backup/resume', { transaction }))
/** 「마무리하지 않고 정리」 (the panel asks first): keeps the chats and memory as they are; its restore point stays. */
export const setAsideChatBackup = (transaction: string) => marked(() => post('/chat-backup/abandon', { transaction, confirmed: true }))

/** Codex R2: only work that is running now blocks (generation, import, another transfer or a sync apply). A chat whose saved copy still
 *  carries a generation/Wiki mark is skipped by the server per chat, never a reason to refuse every other chat. */
const running = () => get(transferBusy) || get(syncSaveHold) || get(chatBackupRunning) || get(doingChat) || get(isAnyGenerating) || get(importSession).phase !== 'idle'
function idle() { if (running()) throw new Error('진행 중인 생성·가져오기·동기화 적용이 끝난 뒤 다시 해 주세요.') }
/** Codex R7/R8: the whole upload, a whole receive/revert (preparation, download, check and apply) and 「이어서 마무리」/「마무리하지 않고
 *  정리」 mark chatBackupRunning, so the app code 「지금 적용」 / PC 「서버 끄기」 waits for them (transferState). Cleared however they
 *  end; one at a time. 「이어서 마무리」/「정리」 keep their earlier rule of not waiting for a reply (marked without idle()). */
async function marked<T>(work: () => Promise<T>): Promise<T> {
    if (get(chatBackupRunning)) throw new Error('진행 중인 대화 NAS 백업 작업이 끝난 뒤 다시 해 주세요.')
    chatBackupRunning.set(true)
    try { return await work() } finally { chatBackupRunning.set(false) }
}
async function owned<T>(work: () => Promise<T>): Promise<T> {
    idle()
    return marked(work)
}
/** 「대화 NAS에 올리기」: saves what is open first, then the server packs the saved chats. Nothing on this device changes. */
export function uploadChatBackup(): Promise<ChatBackupEntry> {
    return owned(async () => {
        await requestImmediateSave({ flushServer: 'canonical', rejectOnFailure: true })
        return post('/chat-backup/upload', { device: { kind: thisDeviceKind() } })
    })
}
function apply(prepare: () => Promise<any>): Promise<ChatBackupOutcome> {
    return owned(async () => {
        await requestImmediateSave({ flushServer: 'canonical', rejectOnFailure: true })
        const prepared = await prepare()
        if (prepared.empty) return { state: 'empty', summary: prepared.summary }
        return { ...await applyChatRows(prepared), summary: prepared.summary }
    })
}
/** 「이 기기로 받기」: ver8 `targets` = { backup chaId: the character of this device to receive into | null (받지 않음) } (absent = the same
 *  chaId only, the ver7 rule). */
export const receiveChatBackup = (name: string, targets?: Record<string, string | null>) => apply(() => post('/chat-backup/prepare', { name, ...(targets ? { targets } : {}) }))
/** 「되돌리기」: the chats a receive replaced go back to their copies in the restore point. */
export const revertChatBackup = (id: string) => apply(() => post('/chat-backup/revert', { id }))

const when = (at: number | null | undefined) => at ? new Date(at).toLocaleString('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '시각 모름'
const size = (bytes = 0) => bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.ceil(bytes / 1024)).toLocaleString()} KB`
const deviceText = (device?: { kind: SyncDeviceKind; name: string } | null) => device ? `${DEVICE_KIND_LABEL[device.kind] ?? device.kind}${device.name ? ` (${device.name})` : ''}` : '기기 모름'
/** One NAS backup row: which device, when, how many characters/chats, how large. */
export function chatBackupLabel(entry: ChatBackupEntry): string {
    if (entry.damaged) return entry.incomplete ? `목록 정보가 없는 파일(올리는 중이거나 중단된 파일) · ${entry.name}` : `읽을 수 없는 백업 · ${entry.name}`
    return `${deviceText(entry.device)} · ${when(entry.createdAt)} · 캐릭터 ${entry.characterCount ?? 0} · 대화 ${entry.chatCount ?? 0} · ${size(entry.bytes)}`
}
/** Why a chat was left out (upload) or not received (receive/revert). */
export const CHAT_BACKUP_SKIP_REASON: Record<string, string> = {
    'play-context': '예전 방식으로 가져온 플레이 세트 대화(자동 동기화도 같은 이유로 건너뛰어요)', busy: '생성·Wiki 정리 중으로 저장된 대화',
    'other-character': '다른 캐릭터에 같은 대화가 있음', 'slot-conflict': '같은 저장 슬롯이 다른 대화에 있음', twice: '같은 대화가 이 백업 안에 두 번 있음(앞의 것만 받음)', 'unsupported-id': "대화나 캐릭터 id에 '/'가 있어 처리할 수 없음",
}
/** The line after 「대화 NAS에 올리기」, with the chats that were left out and why. */
export function chatBackupUploadText(entry: ChatBackupEntry): string {
    const skipped = entry.skipped ?? [], prune = entry.prune
    // ver9: 「예전 백업 n개 정리 · 정리 실패 n개」 on the same line; what to do about them on the lines after.
    const cleaned = prune ? [prune.removed.length ? `예전 백업 ${prune.removed.length}개 정리` : '', prune.failed.length ? `정리 실패 ${prune.failed.length}개` : ''].filter(Boolean).map(text => ` · ${text}`).join('') : ''
    const notes = prune ? [
        prune.failed.length ? '정리하지 못한 예전 백업은 목록에서 「NAS에서 지우기」로 지울 수 있어요.' : '',
        prune.kept.length ? `받는 중이거나 마무리하지 못한 받기가 쓰는 예전 백업 ${prune.kept.length}개는 남겨 뒀어요.` : '',
        prune.unsure?.length ? `예전 판이 올린 백업 ${prune.unsure.length}개는 이 기기 것인지 확인할 수 없어 남겨 뒀어요. 필요 없으면 목록에서 「NAS에서 지우기」로 지워 주세요.` : '',
        prune.stopped === 'verify' ? '올린 백업을 NAS에서 다시 확인하지 못해 예전 백업은 지우지 않았어요.' : prune.stopped === 'list' ? 'NAS 목록을 읽지 못해 예전 백업은 정리하지 못했어요. 목록에서 「NAS에서 지우기」로 지울 수 있어요.' : '',
    ].filter(Boolean) : []
    return `올렸어요 · ${chatBackupLabel(entry)}${cleaned}` + notes.map(note => '\n' + note).join('') + (skipped.length ? `\n올리지 않은 대화 ${skipped.length}개: ${skipped.map(s => `${s.name || s.chatId}(${CHAT_BACKUP_SKIP_REASON[s.reason] ?? s.reason})`).join(', ')}` : '')
}
export function restorePointLabel(point: ChatRestorePoint): string {
    const what = point.kind === 'revert' ? '되돌리기 전' : `${deviceText(point.source?.device)} ${when(point.source?.createdAt ?? null)} 백업 받기 전`
    return `${when(point.createdAt)} · ${what} · 바뀐 대화 ${point.replaced}${point.added ? ` · 추가된 대화 ${point.added}` : ''}${point.state === 'reverted' ? ' · 되돌림' : point.state === 'abandoned' ? ' · 마무리하지 않고 정리함' : ''}`
}
export function heldLabel(held: HeldChatBackup): string {
    const what = held.kind === 'revert' ? '되돌리기' : `${deviceText(held.source?.device)} ${when(held.source?.createdAt ?? null)} 백업 받기`
    return `${when(held.heldAt)} 보류 · ${what} · 대화 ${held.chats.length}${held.chats.length ? ` (${held.chats.slice(0, 5).map(c => c.name || c.chatId).join(', ')}${held.chats.length > 5 ? ' …' : ''})` : ''}`
}
/** The result line after a receive/revert: 교체·추가·그대로·건너뜀 counts and what was left out. */
export function chatBackupResultText(outcome: ChatBackupOutcome): string {
    const s = outcome.summary
    if (outcome.state === 'save-failed') return `받은 대화를 저장하지 못해 되돌렸어요. 이 기기의 자료는 바뀌지 않았어요. ${(outcome as any).error ?? ''}`.trim()
    if (outcome.state === 'finish-pending') return '받은 대화의 저장 결과를 확인하지 못했어요. 앱을 다시 열면 이어서 마무리해요. 자료와 복구 기록은 보관 중이에요.'
    if (outcome.state !== 'applied' && outcome.state !== 'empty') return String((outcome as any).error ?? '받기를 멈췄어요. 이 기기의 자료는 바뀌지 않았어요.')
    if (!s) return '완료'
    const skipped = s.skippedCharacters.reduce((n, c) => n + c.chats, 0) + s.skippedChats.length
    const parts = [`교체 ${s.replaced}`, `추가 ${s.added}`, `그대로 ${s.unchanged}`, `건너뜀 ${skipped}`]
    if (s.notSelected) parts.push(`고르지 않음 ${s.notSelected}`)
    let text = (outcome.state === 'empty' ? '바꿀 대화가 없어요 · ' : '받기 완료 · ') + parts.join(' · ')
    for (const r of s.received ?? []) text += r.target === r.chaId ? `\n받은 캐릭터: ${r.name || r.chaId} (같은 캐릭터 · 대화 ${r.chats})` : `\n받은 캐릭터: ${r.name || r.chaId} → 이 기기의 ${r.targetName || r.target} (대화 ${r.chats})`
    if (s.skippedCharacters.length) text += `\n이 기기에 없는 캐릭터라 건너뜀: ${s.skippedCharacters.map(c => `${c.name || c.chaId}(대화 ${c.chats})`).join(', ')}`
    for (const [reason, label] of Object.entries(CHAT_BACKUP_SKIP_REASON)) {
        const rows = s.skippedChats.filter(c => c.reason === reason)
        if (rows.length) text += `\n건너뜀 · ${label}: ${rows.map(c => c.name || c.chatId).join(', ')}`
    }
    if (s.unlinked) text += `\n다른 캐릭터로 받은 기억 파일 ${s.unlinked}개는 받은 카드에 없는 로어를 가리켜요(대화·기억은 그대로 받았고, 그 근거만 이 기기 로어와 이어지지 않아요).`
    if (s.missingMedia) text += `\n이 기기에 없는 그림 ${s.missingMedia}개: 백업에는 그림이 들어가지 않아요. 자동 동기화를 쓰면 그 그림이 이 기기에 올 때까지 「빠진 그림」으로 표시될 수 있어요.`
    if (outcome.state === 'applied' && s.replaced) text += '\n바뀌기 전 대화(기억·위키·저장 슬롯 포함)는 아래 「받기 전 백업」에서 되돌릴 수 있어요.'
    return text
}
export const CHAT_BACKUP_STAGES: Record<string, string> = { collect: '대화 모으는 중', pack: '파일로 묶는 중', upload: 'NAS에 올리는 중', finish: '마무리하는 중', download: 'NAS에서 받는 중', verify: '파일 확인 중', check: '이 기기 대화와 비교하는 중' }
/** Progress line from GET /chat-backup/progress (null when nothing runs). */
export function chatBackupProgressText(progress: { stage: string; bytes: number; bytesTotal: number | null; items: number; itemsTotal: number | null } | null): string | null {
    if (!progress) return null
    const label = CHAT_BACKUP_STAGES[progress.stage] ?? progress.stage
    if (progress.bytesTotal) return `${label} ${Math.min(100, Math.floor(progress.bytes * 100 / progress.bytesTotal))}% (${size(progress.bytes)} / ${size(progress.bytesTotal)})`
    if (progress.itemsTotal) return `${label} ${progress.items}/${progress.itemsTotal}`
    return label
}
