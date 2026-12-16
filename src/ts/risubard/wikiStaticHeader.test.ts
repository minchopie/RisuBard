import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import ts from 'typescript'
import {
    createNarrativeSourcesPrompt, createNarrativeStaticHeader,
    deduplicateNarrativeEvidenceRules, insertBeforeLatestUserMessage,
} from './narrativeContext'
import { createRequiredWikiMessage } from './requiredWikiContext'
import {
    ARGON_STATIC_BEGIN, ARGON_STATIC_END, planWikiStaticHeader, wikiStaticHeaderEnabled,
    WIKI_STATIC_HEADER_SOURCE_NAME,
} from './wikiStaticHeader'

type Msg = { role: 'system' | 'user' | 'assistant' | 'function', content: string, requestStatusSources?: any[] }
const GUIDE = 'GUIDE_LINE_1\nGUIDE_LINE_2 가나다'
const src = (id: string, content: string) => ({ id, kind: 'memory' as const, role: 'system' as const, content, tokens: 4 })
const wikiMessage = (sources: ReturnType<typeof src>[], guide = GUIDE): Msg => ({
    role: 'system',
    content: createNarrativeSourcesPrompt(sources, '', undefined, guide)!,
    requestStatusSources: [
        ...(guide ? [{ kind: 'wiki', role: 'system', name: 'guide', content: guide }] : []),
        ...sources.map(s => ({ kind: 'wiki', role: 'system', name: s.id, content: s.content })),
    ],
})
const base = (): Msg[] => [
    { role: 'system', content: `${ARGON_STATIC_BEGIN}PRESET_A<!--MGE_ARGON_RECORD_RULES_V1-->`, requestStatusSources: [{ kind: 'instruction', role: 'system', content: 'PRESET_A' }] },
    { role: 'system', content: `PRESET_B\n${ARGON_STATIC_END}` },
    { role: 'user', content: '<!--MGE_ARGON_HISTORY_V1_BEGIN-->H1' },
    { role: 'assistant', content: 'A1<!--MGE_ARGON_HISTORY_V1_END-->' },
    { role: 'user', content: 'INPUT' },
    { role: 'user', content: 'ANCHOR' },
]

describe('B-WIKI(a) static wiki header', () => {
    test('header is exactly the fixed opening of every wiki prompt, with and without a guide', () => {
        for (const guide of ['', GUIDE, `  ${GUIDE}\n`]) {
            const prompt = createNarrativeSourcesPrompt([src('a', 'EVIDENCE')], '', undefined, guide)!
            const header = createNarrativeStaticHeader(guide)
            expect(prompt.startsWith(`${header}\n\nRelevant narrative memory:\n`)).toBe(true)
        }
        // Required + optional (cache-friendly dedup) keeps the header only in the first message.
        const required = createRequiredWikiMessage([src('r', 'REQ')], GUIDE)!
        const optional = { role: 'system', content: createNarrativeSourcesPrompt([src('o', 'OPT')], '', undefined, '')! }
        const [first, second] = deduplicateNarrativeEvidenceRules([required, optional])
        expect(first.content.startsWith(`${createNarrativeStaticHeader(GUIDE)}\n\n`)).toBe(true)
        expect(second.content.startsWith('Relevant narrative memory:\n')).toBe(true)
    })

    test('flag needs both the request preset and its stored mirror', () => {
        const on = { argonWikiStaticHeaderInSystem: true }
        expect(wikiStaticHeaderEnabled(on, on)).toBe(true)
        expect(wikiStaticHeaderEnabled(on, undefined)).toBe(false)
        expect(wikiStaticHeaderEnabled(undefined, on)).toBe(false)
        expect(wikiStaticHeaderEnabled({}, {})).toBe(false)
        expect(wikiStaticHeaderEnabled({ argonWikiStaticHeaderInSystem: 'true' as unknown as boolean }, on)).toBe(false)
    })

    test('off returns the same arrays (byte-identical request)', () => {
        const messages = base()
        const wiki = [wikiMessage([src('a', 'E')])]
        const plan = planWikiStaticHeader(messages, wiki, '', GUIDE)
        expect(plan.applied).toBe(false)
        expect(plan.messages).toBe(messages)
        expect(plan.wikiMessages).toBe(wiki)
    })

    test('on: header moves losslessly before the END marker; evidence stays; inputs untouched', () => {
        const messages = base()
        const wiki = [wikiMessage([src('a', 'EVIDENCE_A'), src('b', 'EVIDENCE_B')])]
        const snapshot = structuredClone([messages, wiki])
        const header = createNarrativeStaticHeader(GUIDE)
        const plan = planWikiStaticHeader(messages, wiki, header, GUIDE)
        expect(plan.applied).toBe(true)
        expect([messages, wiki]).toEqual(snapshot)
        expect(plan.messages[1].content).toBe(`PRESET_B\n\n${header}\n\n${ARGON_STATIC_END}`)
        expect(`${header}\n\n${plan.wikiMessages[0].content}`).toBe(wiki[0].content)
        expect(plan.wikiMessages[0].content.startsWith('Relevant narrative memory:\n')).toBe(true)
        expect(plan.wikiMessages[0].requestStatusSources!.some(s => s.content === GUIDE)).toBe(false)
        expect(plan.messages[1].requestStatusSources).toBeUndefined()
        expect(plan.messages.filter((_, i) => i !== 1)).toEqual(messages.filter((_, i) => i !== 1))
        // Status sources are appended only where the target already lists sources.
        const tagged = base()
        tagged[1].requestStatusSources = [{ kind: 'instruction', role: 'system', content: 'PRESET_B' }]
        const taggedPlan = planWikiStaticHeader(tagged, wiki, header, GUIDE)
        expect(taggedPlan.messages[1].requestStatusSources!.at(-1)).toEqual({ kind: 'wiki', role: 'system', name: WIKI_STATIC_HEADER_SOURCE_NAME, content: header })
    })

    test('system part is the same with, without and with different wiki evidence', () => {
        const header = createNarrativeStaticHeader(GUIDE)
        const turns = [
            planWikiStaticHeader(base(), [wikiMessage([src('a', 'X')])], header, GUIDE),
            planWikiStaticHeader(base(), [], header, GUIDE),
            planWikiStaticHeader(base(), [wikiMessage([src('b', 'Y'), src('c', 'Z')])], header, GUIDE),
        ]
        expect(turns.every(t => t.applied)).toBe(true)
        expect(new Set(turns.map(t => JSON.stringify(t.messages.slice(0, 2).map(m => m.content)))).size).toBe(1)
    })

    test.each([
        ['no END marker', (m: Msg[]) => { m[1].content = 'PRESET_B' }],
        ['two END markers', (m: Msg[]) => { m[0].content += ARGON_STATIC_END }],
        ['END in a user message', (m: Msg[]) => { m[1].role = 'user' }],
        ['no BEGIN marker', (m: Msg[]) => { m[0].content = m[0].content.replace(ARGON_STATIC_BEGIN, '') }],
        ['BEGIN after END', (m: Msg[]) => { m[0].content = m[0].content.replace(ARGON_STATIC_BEGIN, ''); m[2].content += ARGON_STATIC_BEGIN }],
        ['header already present', (m: Msg[]) => { m[0].content += createNarrativeStaticHeader(GUIDE) }],
    ])('fail-closed: %s', (_, mutate) => {
        const messages = base(); mutate(messages)
        const wiki = [wikiMessage([src('a', 'E')])]
        const plan = planWikiStaticHeader(messages, wiki, createNarrativeStaticHeader(GUIDE), GUIDE)
        expect(plan.applied).toBe(false)
        expect(plan.messages).toBe(messages)
        expect(plan.wikiMessages).toBe(wiki)
    })

    test('END marker alone in a user block (Argon cache preset #121) takes the header as a system message (1.0.2-ver6)', () => {
        const messages = base()
        messages[1] = { role: 'system', content: 'PRESET_B' }
        messages.splice(2, 0, { role: 'user', content: ARGON_STATIC_END })
        const header = createNarrativeStaticHeader(GUIDE)
        const wiki = [wikiMessage([src('a', 'E')])]
        const plan = planWikiStaticHeader(messages, wiki, header, GUIDE)
        expect(plan.applied).toBe(true)
        expect(plan.messages[2]).toEqual({ role: 'system', content: `${header}${ARGON_STATIC_END}` })
        expect(messages[2]).toEqual({ role: 'user', content: ARGON_STATIC_END })
        expect(plan.messages.filter((m, i) => m !== messages[i]).length).toBe(1)
        expect(plan.wikiMessages[0].content.startsWith(header)).toBe(false)
        // Without wiki evidence this turn the marker message is the same.
        expect(planWikiStaticHeader(messages, [], header, GUIDE).messages[2]).toEqual(plan.messages[2])
        // Anything but the bare marker in a non-system message: nothing moves.
        for (const content of [` ${ARGON_STATIC_END} x`, ` ${ARGON_STATIC_END}`, `${ARGON_STATIC_END}\n`]) {
            const other = base(); other[1] = { role: 'user', content }
            const otherPlan = planWikiStaticHeader(other, wiki, header, GUIDE)
            expect(otherPlan.applied).toBe(false)
            expect(otherPlan.messages).toBe(other)
            expect(otherPlan.wikiMessages).toBe(wiki)
        }
    })

    test('fail-closed when the wiki message does not open with the exact header', () => {
        const header = createNarrativeStaticHeader(GUIDE)
        for (const wiki of [
            [wikiMessage([src('a', 'E')], 'OTHER GUIDE')],
            [{ role: 'system', content: header + '\n\n' } as Msg],
            [wikiMessage([src('a', 'E')]), wikiMessage([src('b', 'F')])],
        ]) {
            const messages = base()
            const plan = planWikiStaticHeader(messages, wiki, header, GUIDE)
            expect(plan.applied).toBe(false)
            expect(plan.messages).toBe(messages)
            expect(plan.wikiMessages).toBe(wiki)
        }
    })

    test('END marker at message start or after a newline keeps one blank line around the header', () => {
        const header = createNarrativeStaticHeader('')
        for (const [content, expected] of [
            [ARGON_STATIC_END, `${header}\n\n${ARGON_STATIC_END}`],
            [`X\n${ARGON_STATIC_END}Y`, `X\n\n${header}\n\n${ARGON_STATIC_END}Y`],
            [`X\n\n${ARGON_STATIC_END}`, `X\n\n${header}\n\n${ARGON_STATIC_END}`],
        ] as const) {
            const messages = base(); messages[1].content = content
            expect(planWikiStaticHeader(messages, [], header).messages[1].content).toBe(expected)
        }
    })

    test('assembled index.svelte.ts region: off is identical to the 1.0.2-ver4 insertion, on strips the tail header', async () => {
        const source = readFileSync('src/ts/process/index.svelte.ts', 'utf8').replace(/\r\n/g, '\n')
        const start = source.indexOf('    const wikiStaticHeader = cacheFriendlyContext')
        const end = source.indexOf('    if (requiredWikiMessage) {', start)
        expect(start).toBeGreaterThan(-1)
        expect(end).toBeGreaterThan(start)
        const region = ts.transpileModule(source.slice(start, end), {
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        }).outputText
        const run = (flag: boolean, formated: Msg[], wiki: Msg[]) => new Function(
            'planWikiStaticHeader', 'wikiStaticHeaderEnabled', 'createNarrativeStaticHeader', 'insertBeforeLatestUserMessage',
            'isNarrativeContextOptedIn', 'cacheFriendlyContext', 'requestSettings', 'capturedLorePreset',
            'responseWikiPromptGuide', 'cacheFriendlyWikiMessages', 'requiredWikiMessage', 'formatedIn',
            `let formated = formatedIn; ${region}; return { formated, wiki: cacheFriendlyWikiMessages }`,
        )(planWikiStaticHeader, wikiStaticHeaderEnabled, createNarrativeStaticHeader, insertBeforeLatestUserMessage,
            () => true, true, { promptSettings: { argonWikiStaticHeaderInSystem: flag } },
            { promptSettings: { argonWikiStaticHeaderInSystem: true } }, GUIDE, wiki, wiki[0] ?? null, formated) as { formated: Msg[], wiki: Msg[] }
        const wiki = [wikiMessage([src('a', 'EVIDENCE')])]
        const original = insertBeforeLatestUserMessage(base(), wiki)
        const offWiki = [...wiki]
        const off = run(false, base(), offWiki)
        expect(JSON.stringify(off.formated)).toBe(JSON.stringify(original))
        expect(off.wiki[0]).toBe(wiki[0])
        const on = run(true, base(), [...wiki]).formated
        expect(on.length).toBe(original.length)
        expect(on.map(m => m.content).join('\n')).toContain(createNarrativeStaticHeader(GUIDE))
        expect(on.find(m => m.content.startsWith('Relevant narrative memory:'))).toBeDefined()
        expect(on.filter(m => m.content.includes('Narrative continuity:')).length).toBe(1)
    })
})

// Optional harness: run the real Life plugin normalizer when its copy is supplied.
const lifePath = process.env.BWIKI_LIFE_PLUGIN ?? ''
describe.skipIf(!lifePath || !existsSync(lifePath))('B-WIKI(a) with Life mgeArgonNormalize', () => {
    test('one system message; header inside it; tail keeps only evidence; system stable across turns', async () => {
        const text = readFileSync(lifePath, 'utf8')
        const from = text.indexOf("const MGE_ARGON_BEGIN = '")
        const to = text.indexOf("await risuai.addRisuReplacer('beforeRequest', mgeArgonNormalize);")
        expect(from).toBeGreaterThan(-1)
        expect(to).toBeGreaterThan(from)
        const risuai = { pluginStorage: { getItem: async () => '0' } }
        const normalize = new Function('risuai', `${text.slice(from, to)}; return mgeArgonNormalize;`)(risuai) as
            (m: unknown[], model: string) => Promise<Msg[]>
        const header = createNarrativeStaticHeader(GUIDE)
        const turn = async (flag: boolean, wiki: Msg[]) => {
            const plan = planWikiStaticHeader(base(), wiki, flag ? header : '', GUIDE)
            return normalize(structuredClone(insertBeforeLatestUserMessage(plan.messages, plan.wikiMessages)), 'model')
        }
        const a = await turn(true, [wikiMessage([src('a', 'X')])])
        const b = await turn(true, [])
        const c = await turn(true, [wikiMessage([src('b', 'Y')])])
        const off = await turn(false, [wikiMessage([src('a', 'X')])])
        for (const r of [a, b, c, off]) expect(r.filter(m => m.role === 'system').length).toBe(1)
        expect(a[0].content).toContain(header)
        expect(a[0].content).toBe(b[0].content)
        expect(a[0].content).toBe(c[0].content)
        expect(off[0].content).not.toContain('Narrative continuity:')
        const tailA = a.slice(1).map(m => m.content).join('\n')
        expect(tailA).not.toContain('Narrative continuity:')
        expect(tailA).toContain('Relevant narrative memory:')
        // Off keeps the whole wiki text (header + evidence) in the tail, as in 1.0.2-ver4.
        expect(off.slice(1).map(m => m.content).join('\n')).toContain(`${header}\n\nRelevant narrative memory:`)
    })

    test('Argon cache preset shape (END alone in a user block): header joins the system, same bytes with and without wiki; text kept', async () => {
        const text = readFileSync(lifePath, 'utf8')
        const from = text.indexOf("const MGE_ARGON_BEGIN = '")
        const to = text.indexOf("await risuai.addRisuReplacer('beforeRequest', mgeArgonNormalize);")
        const risuai = { pluginStorage: { getItem: async () => '0' } }
        const normalize = new Function('risuai', `${text.slice(from, to)}; return mgeArgonNormalize;`)(risuai) as
            (m: unknown[], model: string) => Promise<Msg[]>
        const header = createNarrativeStaticHeader(GUIDE)
        const shaped = (): Msg[] => {
            const m = base()
            m[1] = { role: 'system', content: 'PRESET_B' }
            m.splice(2, 0, { role: 'user', content: ARGON_STATIC_END })
            return m
        }
        const turn = async (flag: boolean, wiki: Msg[]) => {
            const plan = planWikiStaticHeader(shaped(), wiki, flag ? header : '', GUIDE)
            return normalize(structuredClone(insertBeforeLatestUserMessage(plan.messages, plan.wikiMessages)), 'model')
        }
        const withWiki = [wikiMessage([src('a', 'X')])]
        const a = await turn(true, withWiki)
        const b = await turn(true, [])
        const c = await turn(true, [wikiMessage([src('b', 'Y')])])
        const off = await turn(false, withWiki)
        for (const r of [a, b, c, off]) expect(r.filter(m => m.role === 'system').length).toBe(1)
        expect(a[0].content).toBe(`${off[0].content}\n\n${header}`)
        expect(a[0].content).toBe(b[0].content)
        expect(a[0].content).toBe(c[0].content)
        expect(a.length).toBe(off.length)
        const tail = (r: Msg[]) => r.slice(1).map(m => m.content)
        expect(tail(a).join('\n')).not.toContain('Narrative continuity:')
        expect(tail(a).join('\n')).toContain('Relevant narrative memory:')
        expect(tail(off).join('\n')).toContain(`${header}\n\nRelevant narrative memory:`)
        // Every character the tail lost is in the system, nothing else changed.
        const all = (r: Msg[]) => [...r.map(m => m.content).join('')].sort().join('')
        expect(all(a)).toBe(all(off))
        expect(tail(a).map((t, i) => t === tail(off)[i] ? '' : t)).toEqual(tail(off).map((t, i) => t === tail(a)[i] ? '' : t.replace(`${header}\n\n`, '')))
    })
})
