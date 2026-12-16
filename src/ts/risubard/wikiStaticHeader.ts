// B-WIKI(a): the BardWiki evidence rules and the wiki preset response guide are
// the same text every turn, but the cache-friendly wiki message sits in the
// per-turn tail. Behind a default-off preset flag this text is moved, unchanged,
// into the Argon fixed system region once per request; only the evidence stays
// in the tail. Any unexpected message shape leaves the request untouched.
import type { RequestInjectionSource } from '../status/requestStatus'

export const ARGON_STATIC_BEGIN = '<!--MGE_ARGON_STATIC_V1_BEGIN-->'
export const ARGON_STATIC_END = '<!--MGE_ARGON_STATIC_V1_END-->'
export const WIKI_STATIC_HEADER_SOURCE_NAME = 'BardWiki 고정 안내'

type FlagSettings = { argonWikiStaticHeaderInSystem?: boolean } | undefined

/** Both the request preset and its stored mirror must opt in (same rule as B2′). */
export function wikiStaticHeaderEnabled(request: FlagSettings, stored: FlagSettings): boolean {
    return request?.argonWikiStaticHeaderInSystem === true
        && stored?.argonWikiStaticHeaderInSystem === true
}

interface HeaderMessage {
    role: string
    content: string
    requestStatusSources?: RequestInjectionSource[]
}

export interface WikiStaticHeaderPlan<T> {
    messages: T[]
    wikiMessages: T[]
    applied: boolean
}

function locate(messages: readonly HeaderMessage[], marker: string): { count: number, index: number } {
    let count = 0
    let index = -1
    for (let i = 0; i < messages.length; i++) {
        const content = messages[i]?.content
        if (typeof content !== 'string') continue
        const n = content.split(marker).length - 1
        if (n > 0 && index < 0) index = i
        count += n
    }
    return { count, index }
}

/**
 * Pure plan. `header` is createNarrativeStaticHeader(guide) or '' when off.
 * Off (empty header) returns the very same arrays, so the request is byte-identical.
 */
export function planWikiStaticHeader<T extends HeaderMessage>(
    messages: readonly T[],
    wikiMessages: readonly T[],
    header: string,
    guide = '',
): WikiStaticHeaderPlan<T> {
    const unchanged: WikiStaticHeaderPlan<T> = {
        messages: messages as T[], wikiMessages: wikiMessages as T[], applied: false,
    }
    if (!header) return unchanged
    const end = locate(messages, ARGON_STATIC_END)
    const begin = locate(messages, ARGON_STATIC_BEGIN)
    // END sits in a system message, or (Argon cache presets, plain user block
    // #121) in its own message that holds exactly the marker and nothing else.
    // 1.0.2-ver6: the Life normalizer folds only system messages between BEGIN
    // and END into the single static system message; a non-empty user message
    // there is moved after the history (1.0.2-ver5 (d)). So the marker-only
    // message carries the header as a system message: `${header}${END}`. Once
    // the normalizer strips END it joins as one more fixed part ('\n\n' + header),
    // which is exactly what leaves the tail (header + '\n\n').
    const endMessage = end.index >= 0 ? messages[end.index] : undefined
    const endIsMarkerOnly = typeof endMessage?.content === 'string' && endMessage.content === ARGON_STATIC_END
    if (!endMessage || end.count !== 1 || begin.count !== 1 || begin.index > end.index
        || (endMessage.role !== 'system' && !endIsMarkerOnly)) return unchanged
    if (messages.some(message => typeof message?.content === 'string' && message.content.includes(header))) return unchanged
    let nextWiki = wikiMessages as T[]
    if (wikiMessages.length > 0) {
        const prefix = `${header}\n\n`
        const first = wikiMessages[0]
        if (typeof first?.content !== 'string' || !first.content.startsWith(prefix)
            || first.content.length === prefix.length) return unchanged
        if (wikiMessages.slice(1).some(message => typeof message?.content !== 'string'
            || message.content.includes(header))) return unchanged
        const sources = first.requestStatusSources
        const moved = guide && sources
            ? sources.filter(source => source.kind === 'wiki' && source.content === guide)
            : []
        nextWiki = [{
            ...first,
            content: first.content.slice(prefix.length),
            ...(sources ? { requestStatusSources: sources.filter(source => !moved.includes(source)) } : {}),
        }, ...wikiMessages.slice(1)]
    }
    const target = messages[end.index]
    const at = target.content.indexOf(ARGON_STATIC_END)
    const before = target.content.slice(0, at)
    const separator = before === '' || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'
    const asSystem = target.role !== 'system'
    const content = asSystem ? `${header}${ARGON_STATIC_END}` : `${before}${separator}${header}\n\n${target.content.slice(at)}`
    const targetSources = target.requestStatusSources
    const nextMessages = messages.slice() as T[]
    nextMessages[end.index] = {
        ...target,
        ...(asSystem ? { role: 'system' } : {}),
        content,
        ...(targetSources ? { requestStatusSources: [...targetSources, {
            kind: 'wiki', role: 'system', name: WIKI_STATIC_HEADER_SOURCE_NAME, content: header,
        } as RequestInjectionSource] } : {}),
    }
    return { messages: nextMessages, wikiMessages: nextWiki, applied: true }
}
