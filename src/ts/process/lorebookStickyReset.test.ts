import { describe, expect, it } from 'vitest'
import { chooseArgonStableLore } from './lorebookStablePrefix'
import {
    HISTORY_BEGIN, HISTORY_END, committedStickyRecord, historyWasCut, planStickyReset,
    stickyBranchMatches, stickyEnabled, stickyHash, stickyTurns,
    type StickyItem, type StickyRecord,
} from './lorebookStickyReset'

const A: StickyItem = { key: 'card:a', hash: 'a1', content: 'Lore A', name: 'A', kind: 'lorebook' }
const B: StickyItem = { key: 'card:b', hash: 'b1', content: 'Lore B', name: 'B', kind: 'lorebook' }
const C: StickyItem = { key: 'card:c', hash: 'c1', content: 'Lore C', name: 'C', kind: 'lorebook' }
const source = (item: StickyItem) => ({ kind: item.kind, name: item.name, role: 'system' as const, content: item.content })
const request = (items = [A, B, C], history = ['one']) => [
    { role: 'system' as const, content: 'system' },
    { role: 'user' as const, content: 'fixed\n\n' + HISTORY_BEGIN, requestStatusSources: [
        { kind: 'instruction' as const, name: 'header', role: 'user' as const, content: 'fixed\n\n' + HISTORY_BEGIN },
    ] },
    ...history.map(content => ({ role: 'user' as const, content })),
    { role: 'user' as const, content: HISTORY_END },
    { role: 'system' as const, content: items.map(v => v.content).join('\n\n'), requestStatusSources: items.map(source) },
]
const separateRequest = (items = [A, B, C]) => [
    ...request([], ['one']).slice(0, -1),
    ...items.map(item => ({ role: 'system' as const, content: item.content, requestStatusSources: [source(item)] })),
]
const plan = (options: Partial<Parameters<typeof planStickyReset>[0]> = {}) => planStickyReset({
    enabled: true, presetHash: 'preset', messages: request(), active: [A, B], sources: [A, B, C],
    branchMatches: true, turns: 1, ...options,
})
const chars = (messages: readonly { content: string }[]) => messages.reduce((n, message) => n + message.content.length, 0)

describe('B2′ preset and boundaries', () => {
    it('is off by default and leaves exact request bytes and object identity intact', async () => {
        const messages = request()
        const result = await plan({ enabled: false, messages })
        expect(result.messages).toBe(messages)
        expect(JSON.stringify(result.messages)).toBe(JSON.stringify(messages))
        expect(result.record).toBeNull()
        expect(stickyEnabled(undefined, undefined, 1)).toBe(false)
        const on = { argonStableLoreBeforeHistory: true, argonStickyLoreAtResetTurn: true }
        expect(stickyEnabled(on, on, 1)).toBe(true)
        expect(stickyEnabled(on, { ...on, argonStickyLoreAtResetTurn: false }, 1)).toBe(false)
        expect(stickyEnabled(on, on, -1)).toBe(false)
        expect(stickyTurns(undefined)).toBe(3)
        expect(stickyTurns(1)).toBe(1)
        expect(stickyTurns(51)).toBe(3)
    })

    it('moves only whole active lore, preserving all content characters and source count', async () => {
        const messages = request()
        const result = await plan({ messages, active: [A, B], sources: [A, B] })
        expect(result.aborted).toBe(false)
        expect(result.reset).toBe(true)
        expect(chars(result.messages)).toBe(chars(messages))
        expect(result.messages[1].content).toBe('fixed\n\nLore A\n\nLore B\n\n' + HISTORY_BEGIN)
        expect(result.messages.at(-1)?.content).toBe('Lore C')
        expect(result.messages.flatMap(v => v.requestStatusSources ?? []).filter(v => v.name === 'A')).toHaveLength(1)
        expect(result.messages.flatMap(v => v.requestStatusSources ?? []).filter(v => v.name === 'B')).toHaveLength(1)
        expect(result.movedCharacters).toBe(A.content.length + B.content.length + 4)
        expect(result.messages[1].requestStatusSources?.slice(0, 2)).toEqual([
            expect.objectContaining({ name: 'A', mgeArgonStickyLore: true }),
            expect.objectContaining({ name: 'B', mgeArgonStickyLore: true }),
        ])
    })

    it('keeps one separator at every boundary for first, middle, last, and all entries', async () => {
        for (const [selected, tail, added] of [
            [[A], 'Lore B\n\nLore C', 0],
            [[B], 'Lore A\n\nLore C', 0],
            [[C], 'Lore A\n\nLore B', 0],
            [[A, C], 'Lore B', 0],
            [[A, B, C], null, 2],
        ] as const) {
            const before = request()
            const result = await plan({ messages: before, active: selected, sources: [A, B, C] })
            expect(result.aborted).toBe(false)
            expect(result.messages[1].content).toBe('fixed\n\n' + selected.map(x => x.content).join('\n\n') + '\n\n' + HISTORY_BEGIN)
            expect(result.messages.at(-1)?.content).toBe(tail ?? HISTORY_END)
            expect(result.messages.some(x => x.content === '')).toBe(false)
            expect(chars(result.messages) - chars(before)).toBe(added)
            for (const item of [A, B, C]) {
                expect(result.messages.filter(x => x.content.includes(item.content))).toHaveLength(1)
            }
        }
    })

    it('keeps Stage A and B2′ entries once when both move every remaining lore entry', async () => {
        const setting = { role: 'system', content: 'Setting lore' }
        expect(chooseArgonStableLore([setting], [], [setting])).toEqual([setting])
        const before = request()
        before[1].content = 'fixed\n\nSetting lore\n\n' + HISTORY_BEGIN
        const result = await plan({ messages: before, active: [A, B, C], sources: [A, B, C] })
        expect(result.aborted).toBe(false)
        expect(result.messages[1].content).toBe('fixed\n\nSetting lore\n\nLore A\n\nLore B\n\nLore C\n\n' + HISTORY_BEGIN)
        expect(result.messages.at(-1)?.content).toBe(HISTORY_END)
        expect(result.messages.some(message => message.content === '')).toBe(false)
        for (const content of ['Setting lore', A.content, B.content, C.content]) {
            expect(result.messages.filter(message => message.content.includes(content))).toHaveLength(1)
        }
    })

    it('moves whole one-entry system messages without leaving empty messages', async () => {
        for (const selected of [[A], [B], [C], [A, B], [A, B, C]]) {
            const before = separateRequest()
            const result = await plan({ messages: before, active: selected, sources: [A, B, C] })
            expect(result.aborted).toBe(false)
            expect(result.messages[1].content).toBe('fixed\n\n' + selected.map(x => x.content).join('\n\n') + '\n\n' + HISTORY_BEGIN)
            expect(result.messages).toHaveLength(before.length - selected.length)
            expect(result.messages.some(x => x.content === '')).toBe(false)
            expect(chars(result.messages) - chars(before)).toBe(2 * selected.length)
            for (const item of [A, B, C]) {
                expect(result.messages.filter(x => x.content.includes(item.content))).toHaveLength(1)
            }
        }
    })

    it('changes the bundle only on a cut, never on an append', async () => {
        const first = await plan({ turns: 3 })
        const firstRecord = await committedStickyRecord(first, true, 1, 'reply 1')
        expect(firstRecord?.promoted).toEqual([])
        const second = await plan({ turns: 3, previous: firstRecord!, messages: request([A, B, C], ['one', 'two']) })
        expect(second.reset).toBe(false)
        const secondRecord = await committedStickyRecord(second, true, 2, 'reply 2')
        const cut = await plan({ turns: 3, previous: secondRecord!, messages: request([A, B, C], ['two']) })
        expect(cut.reset).toBe(true)
        expect(cut.record?.promoted.map(v => v.key)).toEqual([A.key, B.key])
        const cutRecord = await committedStickyRecord(cut, true, 3, 'reply 3')
        const append = await plan({ turns: 3, previous: cutRecord!, active: [B],
            messages: request([B, C], ['two', 'three']) })
        expect(append.reset).toBe(false)
        expect(append.record?.promoted.map(v => v.key)).toEqual([A.key, B.key])
        expect(append.retainedAbsent).toBe(1)
        expect(append.messages[1].content).toContain('Lore A')
        expect(append.messages.at(-1)?.content).toBe('Lore C')
    })

    it('does not count blocked, cancelled, or filtered attempts', async () => {
        const first = await plan()
        expect(await committedStickyRecord(first, false, 1, 'blocked')).toBeNull()
        expect(await committedStickyRecord(first, false, 1, 'cancelled')).toBeNull()
        expect(await committedStickyRecord(first, true, 1, '')).toBeNull()
        const retry = await plan()
        expect(retry.record?.streaks.find(v => v.key === A.key)?.count).toBe(1)
    })

    it('isolates chats, survives restart or NAS JSON transfer without lore text, and detects swipes', async () => {
        const first = await plan()
        const record = (await committedStickyRecord(first, true, 1, 'reply')) as StickyRecord
        const transferred = JSON.parse(JSON.stringify({ risuBardStickyLore: record }))
        const restored = transferred.risuBardStickyLore as StickyRecord
        expect(JSON.stringify(transferred)).not.toContain(A.content)
        expect(await stickyBranchMatches(restored, [{ data: 'other' }, { data: 'reply' }])).toBe(true)
        expect(await stickyBranchMatches(restored, [{ data: 'other' }, { data: 'swiped' }])).toBe(false)
        const resumed = await plan({ previous: restored, active: [B], messages: request([B, C], ['one', 'two']) })
        expect(resumed.reset).toBe(false)
        expect(resumed.retainedAbsent).toBe(1)
        const swiped = await plan({ previous: restored, branchMatches: false, turns: 3 })
        expect(swiped.reset).toBe(true)
        expect(swiped.record?.promoted).toEqual([])
        const otherChat = await plan({ turns: 3 })
        expect(otherChat.record?.streaks.find(v => v.key === A.key)?.count).toBe(1)
    })

    it('drops an unavailable or changed source and rejects ambiguous movement', async () => {
        const first = await plan()
        const record = (await committedStickyRecord(first, true, 1, 'reply'))!
        const unavailable = await plan({ previous: record, active: [B], sources: [B, C],
            messages: request([B, C], ['one', 'two']) })
        expect(unavailable.record?.promoted.map(v => v.key)).toEqual([B.key])
        const changed = await plan({ previous: record, active: [{ ...A, hash: 'new' }, B],
            sources: [{ ...A, hash: 'new' }, B, C], messages: request([A, B, C], ['one', 'two']) })
        expect(changed.record?.promoted.map(v => v.key)).toEqual([B.key])
        const onlyOne = request([A])
        const whole = await plan({ messages: onlyOne, active: [A], sources: [A] })
        expect(whole.aborted).toBe(false)
        expect(whole.messages).toHaveLength(onlyOne.length - 1)
        const ambiguous = request([A, B])
        ambiguous.at(-1)!.content = 'Lore A\nLore B'
        const rejected = await plan({ messages: ambiguous, active: [A], sources: [A, B] })
        expect(rejected.aborted).toBe(true)
        expect(rejected.messages).toBe(ambiguous)
    })

    it('detects shortened history with hashes while allowing a changed in-flight last pair', async () => {
        expect(historyWasCut(['a', 'b', 'c', 'd'], ['b', 'c', 'd'])).toBe(true)
        expect(historyWasCut(['a', 'b'], ['a', 'b', 'c'])).toBe(false)
        expect(historyWasCut(['a', 'b', 'c', 'd'], ['a', 'b', 'x', 'y'])).toBe(false)
        await expect(stickyHash('secret')).resolves.toMatch(/^[0-9a-f]{64}$/)
    })
})
