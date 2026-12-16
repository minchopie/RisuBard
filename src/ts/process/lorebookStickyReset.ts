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
    /** Pin mode only: false when the request text is not the stored text (CBS, decorators); such entries are never pinned. */
    pinnable?: boolean
}

export interface StickyRecord {
    version: 1
    presetHash: string
    history: string[]
    headIndex: number
    headHash: string
    streaks: { key: string, hash: string, count: number }[]
    promoted: { key: string, hash: string }[]
    /** Pin mode only (argonStickyLorePinTurns): lore kept inside the history, right after the history message hashed as `after`. */
    pins?: StickyPin[]
    /** Pin mode only: number of history messages up to and including the last assistant message (the cache point). */
    lastAssistantEnd?: number
    /** Pin mode only: hash of the stored message before the head, so a regenerated reply keeps the record. */
    headPrevHash?: string
}

export interface StickyPin {
    /** Hash of the history message the block follows; '' = the start of the history. */
    after: string
    items: { key: string, hash: string }[]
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

/** Pin mode: the request preset and its stored mirror must hold the same whole number 1~50; anything else is off (0). */
export function stickyPinTurns(request: unknown, stored: unknown): number {
    return typeof request === 'number' && Number.isInteger(request) && request >= 1 && request <= 50 && request === stored
        ? request : 0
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

/** Pin mode: also accepts a record whose head reply was just removed for a regeneration (same preceding message). */
export async function stickyBranchMatchesOrReroll(record: StickyRecord | undefined, messages: readonly { data: string }[]): Promise<boolean> {
    if (await stickyBranchMatches(record, messages)) return true
    return !!record && Number.isInteger(record.headIndex) && record.headIndex >= 1 && record.headIndex === messages.length
        && typeof record.headPrevHash === 'string' && typeof messages[record.headIndex - 1]?.data === 'string'
        && await stickyHash(messages[record.headIndex - 1].data) === record.headPrevHash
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
        && (value.pins === undefined || (Array.isArray(value.pins) && value.pins.every(p => typeof p?.after === 'string'
            && Array.isArray(p.items) && p.items.every(v => typeof v?.key === 'string' && typeof v?.hash === 'string'))))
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
    /** 0 or absent: off (B2′ only, unchanged). N: lore active N requests in a row is kept inside the history (append-only). */
    pinTurns?: number
}): Promise<StickyPlan<T>> {
    if (input.enabled && input.pinTurns && input.pinTurns > 0) return planStickyPins({ ...input, pinTurns: input.pinTurns })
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

export async function committedStickyRecord(plan: StickyPlan<unknown>, confirmed: boolean, messageIndex: number, text: string, previousText?: string): Promise<StickyRecord | null> {
    if (previousText !== undefined && plan.record?.pins) {
        return confirmed && !plan.aborted && messageIndex >= 0 && text.trim()
            ? { ...plan.record, headIndex: messageIndex, headHash: await stickyHash(text), headPrevHash: await stickyHash(previousText) }
            : null
    }
    return confirmed && plan.record && !plan.aborted && messageIndex >= 0 && text.trim()
        ? { ...plan.record, headIndex: messageIndex, headHash: await stickyHash(text) }
        : null
}

/**
 * Pin mode (append-only). Promoted lore goes to the history header at a cut, as in B2′. Between cuts, lore active
 * `pinTurns` requests in a row is inserted once, at the previous request's cache point (normally just before the
 * second-to-last user message of the history), and kept
 * at that same place until the next cut, so the next request's cached prefix already holds it. Nothing already
 * placed moves; entries no longer active stay until the next cut (counted in retainedAbsent). Text is not changed.
 */
async function planStickyPins<T extends Message>(input: {
    presetHash: string
    messages: readonly T[]
    active: readonly StickyItem[]
    sources: readonly StickyItem[]
    previous?: StickyRecord
    branchMatches: boolean
    turns: number
    pinTurns: number
}): Promise<StickyPlan<T>> {
    const unchanged = (): StickyPlan<T> => ({ messages: input.messages as T[], record: null, reset: false, aborted: false, movedCharacters: 0, addedCharacters: 0, retainedAbsent: 0 })
    const bounds = historyBounds(input.messages)
    if (!bounds) return { ...unchanged(), aborted: true }
    const historyMessages = input.messages.slice(bounds.header + 1, bounds.end)
    const history = await Promise.all(historyMessages.map(message => stickyHash(message.role + '\0' + message.content)))
    const previous = validRecord(input.previous) && input.branchMatches && input.previous.presetHash === input.presetHash
        ? input.previous : undefined
    const reset = historyWasCut(previous?.history, history)
    const unique = (items: readonly StickyItem[]) => {
        const counts = new Map<string, number>()
        for (const item of items) counts.set(item.content, (counts.get(item.content) ?? 0) + 1)
        return items.filter(item => item.key && item.hash && item.content.trim() === item.content
            && counts.get(item.content) === 1)
    }
    const id = (item: { key: string, hash: string }) => item.key + '\0' + item.hash
    const active = unique(input.active)
    const sourceMap = new Map(unique(input.sources).map(item => [id(item), item]))
    const streakOf = (item: { key: string, hash: string }) => previous?.streaks.find(v => v.key === item.key && v.hash === item.hash)?.count ?? 0
    // An entry whose request text is not its stored text (CBS, decorators) cannot be found again once it stops being
    // active, so promoting it would change the header before the next cut. Such entries stay in the tail.
    const wanted = reset
        ? active.filter(item => item.pinnable !== false && (input.turns === 1 || streakOf(item) >= input.turns - 1)).map(({ key, hash }) => ({ key, hash }))
        : previous!.promoted
    const promotedIds = new Set(wanted.map(id))
    const onlyAt = (hash: string) => { const at = history.indexOf(hash); return at >= 0 && history.indexOf(hash, at + 1) < 0 ? at : -1 }
    const placeOf = (after: string) => after === '' ? 0 : onlyAt(after) >= 0 ? onlyAt(after) + 1 : -1
    const keptPins = (reset ? [] : previous?.pins ?? [])
        .filter(pin => placeOf(pin.after) >= 0)
        .map(pin => ({ after: pin.after, items: pin.items.filter(item => !promotedIds.has(id(item))) }))
        .filter(pin => pin.items.length)
    const pinnedIds = new Set(keptPins.flatMap(pin => pin.items.map(id)))
    // Where new pins go: at a cut, before the second-to-last user message; otherwise at the previous request's cache
    // point (after its last assistant message) or where this history first differs from it, whichever comes first.
    const lastAssistantEnd = historyMessages.map(message => message.role).lastIndexOf('assistant') + 1
    let at = -1
    if (reset || !previous) {
        const userAt = historyMessages.flatMap((message, index) => message.role === 'user' ? [index] : [])
        at = userAt.length >= 2 ? userAt[userAt.length - 2] : -1
    } else {
        let common = 0
        while (common < previous.history.length && common < history.length && previous.history[common] === history[common]) common++
        at = Math.min(common, previous.lastAssistantEnd ?? previous.history.length - 1, history.length - 1)
    }
    const after = at > 0 ? history[at - 1] : ''
    const fresh = at >= 0 && (at === 0 || onlyAt(after) === at - 1)
        ? active.filter(item => item.pinnable !== false && !promotedIds.has(id(item)) && !pinnedIds.has(id(item)) && 1 + streakOf(item) >= input.pinTurns)
            .map(({ key, hash }) => ({ key, hash }))
        : []
    const pins = fresh.length ? [...keptPins, { after, items: fresh }] : keptPins
    const resolve = (ids: readonly { key: string, hash: string }[]) => ids.map(v => sourceMap.get(id(v))).filter((item): item is StickyItem => !!item)
    const promoted = resolve(wanted)
    const pinned = pins.map(pin => ({ after: pin.after, items: resolve(pin.items) })).filter(pin => pin.items.length)
    const nextRecord: StickyRecord = {
        version: 1, presetHash: input.presetHash, history, headIndex: -1, headHash: '',
        streaks: active.map(item => ({ key: item.key, hash: item.hash, count: Math.min(50, 1 + streakOf(item)) })),
        promoted: promoted.map(({ key, hash }) => ({ key, hash })),
        pins: pinned.map(pin => ({ after: pin.after, items: pin.items.map(({ key, hash }) => ({ key, hash })) })),
        lastAssistantEnd,
    }
    const all = [...promoted, ...pinned.flatMap(pin => pin.items)]
    if (!all.length) return { ...unchanged(), record: nextRecord, reset }
    if (new Set(all.map(item => item.content)).size !== all.length) return { ...unchanged(), aborted: true, reset }

    const messages = [...input.messages]
    let movedCharacters = 0, addedCharacters = 0, retainedAbsent = 0
    // Takes one entry out of the lore after the history (as B2′ does); null aborts the whole plan.
    const take = (item: StickyItem, mark: 'mgeArgonStickyLore' | 'mgeArgonPinnedLore'): RequestInjectionSource | null => {
        const activeItem = active.find(v => v.key === item.key && v.hash === item.hash)
        if (!activeItem) {
            // The same text can still reach the lore after the history through another entry (an entry with identical
            // text, so not counted as active). Take that one whole copy out instead of sending the text twice.
            const copies = messages.flatMap((message, index) => index > bounds.end && message.role === 'system'
                && removeWholeEntry(message.content, item.content) !== null ? [index] : [])
            if (copies.length === 1) {
                const index = copies[0]
                const tail = messages[index]
                const removed = removeWholeEntry(tail.content, item.content)!
                const sources = [...(tail.requestStatusSources ?? [])]
                const sourceIndex = sources.findIndex(source => source.content === item.content)
                const moved = (sourceIndex >= 0
                    ? { ...sources.splice(sourceIndex, 1)[0], [mark]: true }
                    : { kind: item.kind, name: item.name, role: 'system', content: item.content, [mark]: true }) as RequestInjectionSource
                if (removed === '') {
                    if (sources.length) return null
                    messages.splice(index, 1)
                } else {
                    messages[index] = { ...tail, content: removed, requestStatusSources: sources } as T
                }
                movedCharacters += item.content.length + 2
                return moved
            }
            addedCharacters += item.content.length + 2
            retainedAbsent++
            return { kind: item.kind, name: item.name, role: 'system', content: item.content, [mark]: true } as RequestInjectionSource
        }
        const matches = messages.flatMap((message, index) => index > bounds.end && message.role === 'system'
            && message.requestStatusSources?.some(source => source.content === item.content && source.name === item.name)
            ? [index] : [])
        if (matches.length !== 1) return null
        const index = matches[0]
        const tail = messages[index]
        const removed = removeWholeEntry(tail.content, item.content)
        if (removed === null) return null
        const sourceIndex = tail.requestStatusSources!.findIndex(source => source.content === item.content && source.name === item.name)
        if (sourceIndex < 0) return null
        const sources = [...tail.requestStatusSources!]
        const moved = { ...sources.splice(sourceIndex, 1)[0], [mark]: true } as RequestInjectionSource
        if (removed === '') {
            if (sources.length) return null
            messages.splice(index, 1)
        } else {
            messages[index] = { ...tail, content: removed, requestStatusSources: sources } as T
        }
        movedCharacters += item.content.length + 2
        return moved
    }
    if (promoted.length) {
        const header = { ...messages[bounds.header], requestStatusSources: [...(messages[bounds.header].requestStatusSources ?? [])] }
        let insertion = ''
        const movedSources: RequestInjectionSource[] = []
        for (const item of promoted) {
            const source = take(item, 'mgeArgonStickyLore')
            if (!source) return { ...unchanged(), aborted: true, reset }
            movedSources.push(source)
            insertion += item.content + '\n\n'
        }
        const at = header.content.indexOf(HISTORY_BEGIN)
        header.content = header.content.slice(0, at) + insertion + header.content.slice(at)
        header.requestStatusSources.splice(Math.max(0, header.requestStatusSources.length - 1), 0, ...movedSources)
        messages[bounds.header] = header as T
    }
    const blocks: { at: number, message: T }[] = []
    for (const pin of pinned) {
        const movedSources: RequestInjectionSource[] = []
        for (const item of pin.items) {
            const source = take(item, 'mgeArgonPinnedLore')
            if (!source) return { ...unchanged(), aborted: true, reset }
            movedSources.push(source)
        }
        blocks.push({ at: bounds.header + 1 + placeOf(pin.after), message: {
            role: 'user', content: pin.items.map(item => item.content).join('\n\n'), requestStatusSources: movedSources,
        } as T })
    }
    // Later blocks first, so earlier positions stay valid; blocks at the same place keep their order (stable sort).
    blocks.sort((a, b) => a.at - b.at)
    for (let i = blocks.length - 1; i >= 0; i--) messages.splice(blocks[i].at, 0, blocks[i].message)
    return { messages, record: nextRecord, reset, aborted: false, movedCharacters, addedCharacters, retainedAbsent }
}
