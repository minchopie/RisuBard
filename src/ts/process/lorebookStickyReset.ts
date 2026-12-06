// B2′ keeps keyword lore at the Argon history boundary until the next history cut.
// The saved chat record contains only identifiers and hashes; source text is resolved anew.
import type { RequestInjectionSource } from '../status/requestStatus'

export const HISTORY_BEGIN = '<!--MGE_ARGON_HISTORY_V1_BEGIN-->'
export const HISTORY_END = '<!--MGE_ARGON_HISTORY_V1_END-->'
export const DEFAULT_STICKY_TURNS = 3

export interface StickyItem {
    key: string
    hash: string
    content: string
    name: string
    kind: 'lorebook' | 'grimoire' | 'grimoireRequired'
}

export interface StickyRecord {
    version: 1
    presetHash: string
    history: string[]
    headIndex: number
    headHash: string
    streaks: { key: string, hash: string, count: number }[]
    promoted: { key: string, hash: string }[]
}

interface Message {
    role: 'system' | 'user' | 'assistant' | 'function'
    content: string
    requestStatusSources?: RequestInjectionSource[]
}

export interface StickyPlan<T> {
    messages: T[]
    record: StickyRecord | null
    reset: boolean
    aborted: boolean
    movedCharacters: number
    addedCharacters: number
    retainedAbsent: number
}

export function stickyTurns(value: unknown): number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 50
        ? value : DEFAULT_STICKY_TURNS
}

export function stickyEnabled(
    request: { argonStableLoreBeforeHistory?: boolean, argonStickyLoreAtResetTurn?: boolean } | undefined,
    stored: { argonStableLoreBeforeHistory?: boolean, argonStickyLoreAtResetTurn?: boolean } | undefined,
    stableLoreIndex: number,
): boolean {
    return stableLoreIndex >= 0
        && request?.argonStableLoreBeforeHistory === true && request.argonStickyLoreAtResetTurn === true
        && stored?.argonStableLoreBeforeHistory === true && stored.argonStickyLoreAtResetTurn === true
}

export async function stickyHash(value: string): Promise<string> {
    const bytes = new TextEncoder().encode(value)
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function stickyBranchMatches(record: StickyRecord | undefined, messages: readonly { data: string }[]): Promise<boolean> {
    return !record || (Number.isInteger(record.headIndex) && record.headIndex >= 0
        && typeof messages[record.headIndex]?.data === 'string'
        && await stickyHash(messages[record.headIndex].data) === record.headHash)
}

function markerIndex(messages: readonly Message[], marker: string): number {
    let found = -1
    for (let i = 0; i < messages.length; i++) {
        const first = messages[i].content.indexOf(marker)
        if (first < 0) continue
        if (found >= 0 || messages[i].content.indexOf(marker, first + marker.length) >= 0) return -1
        found = i
    }
    return found
}

function historyBounds(messages: readonly Message[]): { header: number, end: number } | null {
    const header = markerIndex(messages, HISTORY_BEGIN)
    const end = markerIndex(messages, HISTORY_END)
    return header >= 0 && end > header && messages[header].role === 'user' ? { header, end } : null
}

export function historyWasCut(previous: readonly string[] | undefined, current: readonly string[]): boolean {
    if (!previous) return true
    let common = 0
    while (common < previous.length && common < current.length && previous[common] === current[common]) common++
    return current.length < previous.length || common < previous.length - 2
}

function removeWholeEntry(content: string, text: string): string | null {
    const at = content.indexOf(text)
    if (at < 0 || content.indexOf(text, at + 1) >= 0) return null
    const before = at === 0 || content.slice(at - 2, at) === '\n\n'
    const after = at + text.length === content.length || content.slice(at + text.length, at + text.length + 2) === '\n\n'
    if (!before || !after) return null
    const start = at === 0 || at + text.length < content.length ? at : at - 2
    const end = at + text.length < content.length ? at + text.length + 2 : at + text.length
    return content.slice(0, start) + content.slice(end)
}

function validRecord(value: StickyRecord | undefined): value is StickyRecord {
    return value?.version === 1 && typeof value.presetHash === 'string'
        && Array.isArray(value.history) && value.history.every(v => typeof v === 'string')
        && Array.isArray(value.streaks) && value.streaks.every(v => typeof v.key === 'string' && typeof v.hash === 'string' && Number.isInteger(v.count))
        && Array.isArray(value.promoted) && value.promoted.every(v => typeof v.key === 'string' && typeof v.hash === 'string')
}

/** Pure request plan. The caller persists `record` only after a confirmed response. */
export async function planStickyReset<T extends Message>(input: {
    enabled: boolean
    presetHash: string
    messages: readonly T[]
    active: readonly StickyItem[]
    sources: readonly StickyItem[]
    previous?: StickyRecord
    branchMatches: boolean
    turns: number
}): Promise<StickyPlan<T>> {
    const unchanged = (): StickyPlan<T> => ({ messages: input.messages as T[], record: null, reset: false, aborted: false, movedCharacters: 0, addedCharacters: 0, retainedAbsent: 0 })
    if (!input.enabled) return unchanged()
    const bounds = historyBounds(input.messages)
    if (!bounds) return { ...unchanged(), aborted: true }
    const history = await Promise.all(input.messages.slice(bounds.header + 1, bounds.end)
        .map(message => stickyHash(message.role + '\0' + message.content)))
    const previous = validRecord(input.previous) && input.branchMatches && input.previous.presetHash === input.presetHash
        ? input.previous : undefined
    const reset = historyWasCut(previous?.history, history)
    const unique = (items: readonly StickyItem[]) => {
        const counts = new Map<string, number>()
        for (const item of items) counts.set(item.content, (counts.get(item.content) ?? 0) + 1)
        return items.filter(item => item.key && item.hash && item.content.trim() === item.content
            && counts.get(item.content) === 1)
    }
    const active = unique(input.active)
    const sourceMap = new Map(unique(input.sources).map(item => [item.key + '\0' + item.hash, item]))
    const wanted = reset
        ? active.filter(item => input.turns === 1 || previous?.streaks.some(v => v.key === item.key && v.hash === item.hash && v.count >= input.turns - 1))
            .map(({ key, hash }) => ({ key, hash }))
        : previous!.promoted
    const resolved = wanted.map(id => sourceMap.get(id.key + '\0' + id.hash)).filter((item): item is StickyItem => !!item)
    const nextStreaks = active.map(item => ({ key: item.key, hash: item.hash,
        count: Math.min(50, 1 + (previous?.streaks.find(v => v.key === item.key && v.hash === item.hash)?.count ?? 0)) }))
    const nextRecord: StickyRecord = {
        version: 1, presetHash: input.presetHash, history, headIndex: -1, headHash: '',
        streaks: nextStreaks, promoted: resolved.map(({ key, hash }) => ({ key, hash })),
    }
    if (!resolved.length) return { ...unchanged(), record: nextRecord, reset }

    const texts = new Set(resolved.map(item => item.content))
    if (texts.size !== resolved.length) return { ...unchanged(), aborted: true, reset }
    const messages = [...input.messages]
    const header = { ...messages[bounds.header], requestStatusSources: [...(messages[bounds.header].requestStatusSources ?? [])] }
    let movedCharacters = 0, addedCharacters = 0, retainedAbsent = 0
    let insertion = ''
    const movedSources: (RequestInjectionSource & { mgeArgonStickyLore: true })[] = []
    for (const item of resolved) {
        const activeItem = active.find(v => v.key === item.key && v.hash === item.hash)
        if (!activeItem) {
            insertion += item.content + '\n\n'
            addedCharacters += item.content.length + 2
            retainedAbsent++
            movedSources.push({ kind: item.kind, name: item.name, role: 'system', content: item.content, mgeArgonStickyLore: true })
            continue
        }
        const matches = messages.flatMap((message, index) => index > bounds.end && message.role === 'system'
            && message.requestStatusSources?.some(source => source.content === item.content && source.name === item.name)
            ? [index] : [])
        if (matches.length !== 1) return { ...unchanged(), aborted: true, reset }
        const index = matches[0]
        const tail = messages[index]
        const removed = removeWholeEntry(tail.content, item.content)
        if (removed === null) return { ...unchanged(), aborted: true, reset }
        const sourceIndex = tail.requestStatusSources!.findIndex(source => source.content === item.content && source.name === item.name)
        if (sourceIndex < 0) return { ...unchanged(), aborted: true, reset }
        const sources = [...tail.requestStatusSources!]
        movedSources.push({ ...sources.splice(sourceIndex, 1)[0], mgeArgonStickyLore: true })
        if (removed === '') {
            if (sources.length) return { ...unchanged(), aborted: true, reset }
            messages.splice(index, 1)
        } else {
            messages[index] = { ...tail, content: removed, requestStatusSources: sources } as T
        }
        insertion += item.content + '\n\n'
        movedCharacters += item.content.length + 2
    }
    const at = header.content.indexOf(HISTORY_BEGIN)
    header.content = header.content.slice(0, at) + insertion + header.content.slice(at)
    header.requestStatusSources.splice(Math.max(0, header.requestStatusSources.length - 1), 0, ...movedSources)
    messages[bounds.header] = header as T
    return { messages, record: nextRecord, reset, aborted: false, movedCharacters, addedCharacters, retainedAbsent }
}

export async function committedStickyRecord(plan: StickyPlan<unknown>, confirmed: boolean, messageIndex: number, text: string): Promise<StickyRecord | null> {
    return confirmed && plan.record && !plan.aborted && messageIndex >= 0 && text.trim()
        ? { ...plan.record, headIndex: messageIndex, headHash: await stickyHash(text) }
        : null
}
