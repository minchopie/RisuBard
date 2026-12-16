import { describe, expect, it } from 'vitest'
import * as orig from './__orig_lorebookStickyReset'
import {
    HISTORY_BEGIN, HISTORY_END, committedStickyRecord, planStickyReset, stickyBranchMatches,
    stickyBranchMatchesOrReroll, stickyHash, stickyPinTurns,
    type StickyItem, type StickyRecord,
} from './lorebookStickyReset'

type Msg = { role: 'system' | 'user' | 'assistant', content: string, requestStatusSources?: any[] }
const item = (n: string, extra: Partial<StickyItem> = {}): StickyItem => ({ key: 'character:c:' + n, hash: 'h' + n, content: 'Lore ' + n + ' body', name: 'N' + n, kind: 'lorebook', ...extra })
const source = (v: StickyItem) => ({ kind: v.kind, name: v.name, role: 'system' as const, content: v.content })
const request = (history: Msg[], active: StickyItem[]): Msg[] => [
    { role: 'system', content: 'system' },
    { role: 'user', content: '# Previous Response\n\n' + HISTORY_BEGIN, requestStatusSources: [
        { kind: 'instruction', name: 'header', role: 'user', content: '# Previous Response\n\n' + HISTORY_BEGIN }] },
    ...history,
    { role: 'user', content: HISTORY_END },
    ...(active.length ? [{ role: 'system' as const, content: active.map(v => v.content).join('\n\n'), requestStatusSources: active.map(source) }] : []),
    { role: 'user', content: '[MGE_RECORD_V2] turn record' },
]
const lastAssistant = (m: Msg[]) => m.map(v => v.role).lastIndexOf('assistant')

// A small chat driver: window keeps 6..(6+step-1) messages, cut every `step` messages, like the card's 16-message stair.
async function drive(turnsActive: StickyItem[][], opts: { pinTurns?: number, turns?: number, step?: number, all?: StickyItem[] } = {}) {
    const step = opts.step ?? 8
    const chat: { role: 'user' | 'char', data: string }[] = [{ role: 'char', data: 'greeting' }]
    let saved: StickyRecord | undefined
    const out: { messages: Msg[], plan: Awaited<ReturnType<typeof planStickyReset<Msg>>> }[] = []
    for (let t = 0; t < turnsActive.length; t++) {
        chat.push({ role: 'user', data: 'user ' + t })
        let cutoff = chat.length - 6
        cutoff = cutoff > 0 ? cutoff - (cutoff % step) : 0
        const history: Msg[] = chat.slice(cutoff).map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.data }))
        const active = turnsActive[t]
        const sources = [...active, ...(opts.all ?? []).filter(v => !active.includes(v) && v.pinnable !== false)]
        const plan = await planStickyReset<Msg>({
            enabled: true, presetHash: 'p', messages: request(history, active), active, sources, previous: saved,
            branchMatches: await stickyBranchMatchesOrReroll(saved, chat), turns: opts.turns ?? 1,
            ...(opts.pinTurns ? { pinTurns: opts.pinTurns } : {}),
        })
        expect(plan.aborted).toBe(false)
        out.push({ messages: plan.messages, plan })
        chat.push({ role: 'char', data: 'reply ' + t })
        saved = (await committedStickyRecord(plan, true, chat.length - 1, chat.at(-1)!.data, chat.at(-2)!.data)) ?? saved
    }
    return out
}

describe('pin mode is off unless both values match', () => {
    it('stickyPinTurns needs the same whole number 1~50 on request and mirror', () => {
        expect(stickyPinTurns(undefined, undefined)).toBe(0)
        expect(stickyPinTurns(1, undefined)).toBe(0)
        expect(stickyPinTurns(1, 2)).toBe(0)
        expect(stickyPinTurns(0, 0)).toBe(0)
        expect(stickyPinTurns(51, 51)).toBe(0)
        expect(stickyPinTurns(1.5, 1.5)).toBe(0)
        expect(stickyPinTurns(2, 2)).toBe(2)
    })
    it('off: plan and committed record equal the current B2′ code for many inputs (bytes and identity)', async () => {
        const A = item('a'), B = item('b'), C = item('c')
        const histories = [['one'], ['one', 'two', 'three'], ['x']]
        const prevRecords: (StickyRecord | undefined)[] = [undefined]
        for (const turns of [1, 2, 3]) for (const h of histories) for (const act of [[A], [A, B], [A, B, C], []]) {
            for (const prev of [...prevRecords]) {
                const messages = request(h.map(content => ({ role: 'user' as const, content })), act)
                const input = { enabled: true, presetHash: 'p', messages, active: act, sources: [A, B, C], previous: prev, branchMatches: true, turns }
                const a = await orig.planStickyReset(input as never)
                const b = await planStickyReset(input as never)
                const c = await planStickyReset({ ...input, pinTurns: 0 } as never)
                expect(JSON.stringify(b)).toBe(JSON.stringify(a))
                expect(JSON.stringify(c)).toBe(JSON.stringify(a))
                expect(b.messages === messages).toBe(a.messages === messages)
                const ra = await orig.committedStickyRecord(a, true, 3, 'reply')
                const rb = await committedStickyRecord(b, true, 3, 'reply')
                expect(JSON.stringify(rb)).toBe(JSON.stringify(ra))
                if (ra && prevRecords.length < 8) prevRecords.push(ra)
            }
        }
        const off = request([{ role: 'user', content: 'one' }], [A])
        const disabled = await planStickyReset({ enabled: false, presetHash: 'p', messages: off, active: [A], sources: [A], branchMatches: true, turns: 1, pinTurns: 2 })
        expect(disabled.messages).toBe(off)
    })
})

describe('pin mode (append-only)', () => {
    it('keeps every earlier request prefix up to its last reply, and moves lore into the history', async () => {
        const A = item('a'), B = item('b'), C = item('c'), D = item('d')
        const seq = [[A], [A, B], [A, B], [B, C], [B, C], [C], [C, D], [D], [D], [A, D], [A]]
        const runs = await drive(seq, { pinTurns: 1, all: [A, B, C, D] })
        for (let t = 1; t < runs.length; t++) {
            const prev = runs[t - 1].messages, cur = runs[t].messages
            const cut = runs[t].plan.reset
            if (cut) continue
            const p = lastAssistant(prev)
            expect(JSON.stringify(cur.slice(0, p + 1))).toBe(JSON.stringify(prev.slice(0, p + 1)))
        }
        // nothing lost: every active entry is in the request exactly once
        for (let t = 0; t < runs.length; t++) {
            const text = runs[t].messages.map(m => m.content).join('\n')
            for (const v of seq[t]) expect(text.split(v.content).length - 1).toBe(1)
        }
    })
    it('puts new pins just before the second-to-last user message and takes them out of the tail', async () => {
        const A = item('a'), B = item('b')
        const runs = await drive([[A], [A, B], [A, B]], { pinTurns: 1, turns: 3, all: [A, B] })
        const m = runs[1].messages
        const pinAt = m.findIndex(v => v.role === 'user' && v.content.includes(B.content))
        expect(pinAt).toBeGreaterThan(1)
        expect(m[pinAt + 1].content).toBe('user 0')
        expect(m[pinAt].content).toBe(A.content + '\n\n' + B.content)
        expect(m[pinAt].role).toBe('user')
        expect(m[pinAt].requestStatusSources?.[0]?.mgeArgonPinnedLore).toBe(true)
        expect(m.filter(v => v.role === 'system' && v.content.includes(B.content)).length).toBe(0)
    })
    it('keeps a pinned entry after it stops being active, until the next cut', async () => {
        const A = item('a'), B = item('b')
        const runs = await drive([[A, B], [A, B], [A], [A], [A]], { pinTurns: 1, turns: 3, all: [A, B] })
        expect(runs[2].plan.retainedAbsent).toBeGreaterThan(0)
        expect(runs[2].messages.some(m => m.content.includes(B.content))).toBe(true)
    })
    it('pinTurns 2 waits for a second request in a row', async () => {
        const A = item('a')
        const runs = await drive([[], [A], [A]], { pinTurns: 2, turns: 3, all: [A] })
        expect(runs[1].messages.some(m => m.role === 'user' && m.content === A.content)).toBe(false)
        expect(runs[2].messages.some(m => m.role === 'user' && m.content === A.content)).toBe(true)
    })
    it('never pins an entry whose request text is not its stored text', async () => {
        const A = item('a', { pinnable: false })
        const runs = await drive([[], [A], [A], [A]], { pinTurns: 1, turns: 3, all: [] })
        for (const r of runs) expect(r.messages.some(m => m.role === 'user' && m.content === A.content)).toBe(false)
    })
    it('clears pins at a cut and promotes with B2′ there', async () => {
        const A = item('a'), B = item('b')
        const seq = Array.from({ length: 12 }, (_, i) => i < 6 ? [A] : [B])
        const runs = await drive(seq, { pinTurns: 1, turns: 1, all: [A, B], step: 8 })
        const cutAt = runs.findIndex((r, i) => i > 0 && r.plan.reset)
        expect(cutAt).toBeGreaterThan(0)
        const header = runs[cutAt].messages[1].content
        for (const v of seq[cutAt]) expect(header.includes(v.content)).toBe(true)
        expect(runs[cutAt].messages.slice(2).some(m => m.role === 'user' && m.content === A.content && !seq[cutAt].includes(A))).toBe(false)
    })
    it('a regenerated reply keeps the record (pin mode only)', async () => {
        const chat = [{ role: 'char', data: 'g' }, { role: 'user', data: 'u1' }, { role: 'char', data: 'r1' }]
        const record: StickyRecord = { version: 1, presetHash: 'p', history: [], headIndex: 2, headHash: await stickyHash('r1'), streaks: [], promoted: [], pins: [], headPrevHash: await stickyHash('u1') }
        expect(await stickyBranchMatches(record, chat)).toBe(true)
        const rerolled = chat.slice(0, 2)
        expect(await stickyBranchMatches(record, rerolled)).toBe(false)
        expect(await stickyBranchMatchesOrReroll(record, rerolled)).toBe(true)
        const edited = [{ role: 'char', data: 'g' }, { role: 'user', data: 'edited' }]
        expect(await stickyBranchMatchesOrReroll(record, edited)).toBe(false)
        expect(await stickyBranchMatchesOrReroll({ ...record, headPrevHash: undefined }, rerolled)).toBe(false)
    })
    it('a query the card drops next turn does not move a new pin in front of the previous cache point', async () => {
        const A = item('a'), B = item('b')
        const hist = (...v: [string, string][]) => v.map(([r, c]) => ({ role: r as 'user' | 'assistant', content: c }))
        const p1 = await planStickyReset<Msg>({ enabled: true, presetHash: 'p', messages: request(hist(['assistant', 'g'], ['user', 'u0'], ['assistant', 'r0'], ['user', 'u1']), [A]),
            active: [A], sources: [A, B], branchMatches: true, turns: 1, pinTurns: 1 })
        const r1 = await committedStickyRecord(p1, true, 4, 'r1', 'u1')
        const p2 = await planStickyReset<Msg>({ enabled: true, presetHash: 'p', messages: request(hist(['assistant', 'g'], ['user', 'u0'], ['assistant', 'r0'], ['user', 'u1'], ['assistant', 'r1'], ['user', 'Q']), [A]),
            active: [A], sources: [A, B], previous: r1!, branchMatches: true, turns: 1, pinTurns: 1 })
        const r2 = await committedStickyRecord(p2, true, 6, 'ansQ', 'Q')
        // next request: the card dropped the query and its answer; history ends ..., r1, u3
        const p3 = await planStickyReset<Msg>({ enabled: true, presetHash: 'p', messages: request(hist(['assistant', 'g'], ['user', 'u0'], ['assistant', 'r0'], ['user', 'u1'], ['assistant', 'r1'], ['user', 'u3']), [A, B]),
            active: [A, B], sources: [A, B], previous: r2!, branchMatches: true, turns: 1, pinTurns: 1 })
        expect(p3.reset).toBe(false)
        const prev = p2.messages, cur = p3.messages
        const cp = lastAssistant(prev)
        expect(JSON.stringify(cur.slice(0, cp + 1))).toBe(JSON.stringify(prev.slice(0, cp + 1)))
        const pinB = cur.findIndex(m => m.role === 'user' && m.content === B.content)
        expect(cur[pinB - 1].content).toBe('r1')
        expect(cur[pinB + 1].content).toBe('u3')
    })
    it('aborts like B2′ when an active entry cannot be found once in the tail', async () => {
        const A = item('a')
        const history: Msg[] = [{ role: 'user', content: 'u0' }, { role: 'assistant', content: 'r0' }, { role: 'user', content: 'u1' }]
        const messages = request(history, [A])
        messages.push({ role: 'system', content: A.content, requestStatusSources: [source(A)] })
        const plan = await planStickyReset<Msg>({ enabled: true, presetHash: 'p', messages, active: [A], sources: [A], branchMatches: true, turns: 3, pinTurns: 1 })
        expect(plan.aborted).toBe(true)
        expect(plan.messages).toBe(messages)
    })
})

describe('pin mode: entries that cannot be found again are never promoted', () => {
    it('a CBS/decorator entry active at the cut stays in the tail, and the header does not change between cuts', async () => {
        const A = item('a'), X = item('x', { pinnable: false })
        const seq = [[A, X], [A], [A], [A, X], [], [X]]
        const runs = await drive(seq, { pinTurns: 1, all: [A, X] })
        const header = (m: Msg[]) => m[1].content
        const count = (m: Msg[], v: StickyItem) => m.map(x => x.content).join('\n').split(v.content).length - 1
        expect(runs[0].plan.record!.promoted.map(v => v.key)).toEqual([A.key])
        for (let t = 0; t < runs.length; t++) {
            const m = runs[t].messages
            if (t > 0 && !runs[t].plan.reset) expect(header(m)).toBe(header(runs[t - 1].messages))
            expect(header(m).includes(X.content)).toBe(false)
            expect(count(m, A)).toBe(1)
            expect(count(m, X)).toBe(seq[t].includes(X) ? 1 : 0)
        }
    })
    it('B2′ without pin mode keeps the previous behaviour for the same input (CBS entry is still promoted)', async () => {
        const A = item('a'), X = item('x', { pinnable: false })
        const messages = request([{ role: 'user', content: 'one' }], [A, X])
        const input = { enabled: true, presetHash: 'p', messages, active: [A, X], sources: [A, X], branchMatches: true, turns: 1 }
        const a = await orig.planStickyReset(input as never)
        const b = await planStickyReset(input as never)
        expect(JSON.stringify(b)).toBe(JSON.stringify(a))
        expect(b.record!.promoted.map(v => v.key)).toEqual([A.key, X.key])
    })
})

describe('pin mode: no second copy in the tail', () => {
    it('a kept entry whose text still arrives through another (identical) entry is sent once, the header unchanged', async () => {
        const A = item('a'), B = item('b')
        const history0 = [{ role: 'user' as const, content: 'user 0' }]
        const first = await planStickyReset<Msg>({ enabled: true, presetHash: 'p', messages: request(history0, [A, B]), active: [A, B], sources: [A, B],
            branchMatches: true, turns: 1, pinTurns: 1 })
        expect(first.record!.promoted.map(v => v.key)).toEqual([A.key, B.key])
        const saved = (await committedStickyRecord(first, true, 1, 'reply 0', 'user 0'))!
        const history1 = [...history0, { role: 'assistant' as const, content: 'reply 0' }, { role: 'user' as const, content: 'user 1' }]
        // A's text is in the lore block again, but A itself is not counted active (two entries with the same text).
        const second = await planStickyReset<Msg>({ enabled: true, presetHash: 'p', messages: request(history1, [A]), active: [], sources: [A, B],
            branchMatches: true, turns: 1, pinTurns: 1, previous: saved })
        expect(second.aborted).toBe(false)
        const text = second.messages.map(m => m.content).join('\n')
        expect(text.split(A.content).length - 1).toBe(1)
        expect(text.split(B.content).length - 1).toBe(1)
        expect(second.messages[1].content).toBe(first.messages[1].content)
        expect(second.retainedAbsent).toBe(1)
    })
})

