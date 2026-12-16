import { describe, expect, it } from 'vitest'
import { isStableAlwaysActiveLore, isArgonStableLore, isArgonStableHeader, canPrependArgonLore, resolveStableLoreIndex } from './lorebookStablePrefix'
import { isArgonSettingTierLore, isArgonSettingTierEnabled, chooseArgonStableLore, argonBoundPresetId } from './lorebookStablePrefix'

const cards = (...types: string[]) => types.map((type) => ({ type }))
const lore = (over: Record<string, unknown> = {}, entry: Record<string, unknown> = { alwaysActive: true, mode: 'normal' }) => ({
    pos: '',
    inject: null,
    sourceIdentity: { entry },
    ...over,
})

describe('resolveStableLoreIndex', () => {
    it('puts always-active lore right after the persona block that precedes the chat', () => {
        expect(resolveStableLoreIndex(cards('plain', 'description', 'persona', 'plain', 'chat', 'cache', 'chat', 'lorebook'))).toBe(3)
    })

    it('uses the description block when there is no persona block before the chat', () => {
        expect(resolveStableLoreIndex(cards('description', 'plain', 'chat', 'persona', 'lorebook'))).toBe(1)
    })

    it('falls back to just before the first chat block', () => {
        expect(resolveStableLoreIndex(cards('plain', 'plain', 'chat', 'lorebook'))).toBe(2)
    })

    it('does not split a lorebook block that already precedes the chat', () => {
        expect(resolveStableLoreIndex(cards('description', 'lorebook', 'chat'))).toBe(-1)
    })

    it('does not split without a chat or lorebook block', () => {
        expect(resolveStableLoreIndex(cards('description', 'lorebook'))).toBe(-1)
        expect(resolveStableLoreIndex(cards('description', 'chat'))).toBe(-1)
        expect(resolveStableLoreIndex(null)).toBe(-1)
    })
})

describe('isStableAlwaysActiveLore', () => {
    it('accepts a plain always-active entry', () => {
        expect(isStableAlwaysActiveLore(lore())).toBe(true)
    })

    it('rejects keyword-matched entries', () => {
        expect(isStableAlwaysActiveLore(lore({}, { alwaysActive: false, mode: 'normal' }))).toBe(false)
    })

    it('rejects entries with a position, depth or injection decorator', () => {
        expect(isStableAlwaysActiveLore(lore({ pos: 'depth' }))).toBe(false)
        expect(isStableAlwaysActiveLore(lore({ pos: 'after_desc' }))).toBe(false)
        expect(isStableAlwaysActiveLore(lore({ inject: { location: 'x' } }))).toBe(false)
    })

    it('rejects child entries, whose always-active flag only mirrors the parent', () => {
        expect(isStableAlwaysActiveLore(lore({}, { alwaysActive: true, mode: 'child' }))).toBe(false)
    })

    it('accepts Grimoire required entries and rejects per-turn retrieved Grimoire entries', () => {
        expect(isStableAlwaysActiveLore(lore(
            { requestStatusKind: 'grimoireRequired' },
            { alwaysActive: false, mode: 'normal', bard: { activation: 'required' } },
        ))).toBe(true)
        expect(isStableAlwaysActiveLore(lore(
            { requestStatusKind: 'grimoire' },
            { alwaysActive: false, mode: 'normal', bard: { activation: 'retrieve' } },
        ))).toBe(false)
        expect(isStableAlwaysActiveLore(lore(
            { requestStatusKind: 'grimoire' },
            { alwaysActive: true, mode: 'normal', bard: { activation: 'keyed' } },
        ))).toBe(false)
    })
})

describe('preset-scoped Argon stable lore placement', () => {
    const markers = [
        '<!--MGE_ARGON_STATIC_V1_BEGIN-->', '<!--MGE_ARGON_STATIC_V1_END-->',
        '<!--MGE_ARGON_HISTORY_V1_BEGIN-->', '<!--MGE_ARGON_HISTORY_V1_END-->',
    ]
    const template = () => [
        { type: 'plain', text: markers[0] }, { type: 'persona' },
        { type: 'plain', text: markers[1] }, { type: 'plain', role: 'user', type2: 'normal', text: markers[2] + '\nPrevious fixture' },
        { type: 'chat' }, { type: 'plain', text: markers[3] }, { type: 'lorebook' },
    ]
    const binding = { capturedPresetId: 'target', boundPresetId: 'target', storedPresetEnabled: true }

    it('keeps legacy callers unchanged and returns the opt-in HB message for post-parse prepend', () => {
        expect(resolveStableLoreIndex(template())).toBe(2)
        expect(resolveStableLoreIndex(template(), binding)).toBe(3)
    })

    it('does not use a mismatched or stale preset mirror', () => {
        expect(resolveStableLoreIndex(template(), { ...binding, boundPresetId: 'other' })).toBe(-1)
        expect(resolveStableLoreIndex(template(), { ...binding, boundPresetId: undefined })).toBe(-1)
        expect(resolveStableLoreIndex(template(), { ...binding, capturedPresetId: undefined })).toBe(-1)
        expect(resolveStableLoreIndex(template(), { ...binding, storedPresetEnabled: false })).toBe(-1)
    })

    it('treats an unbound chat as bound to the active preset, but never overrides another binding', () => {
        expect(argonBoundPresetId(undefined, 'target')).toBe('target')
        expect(argonBoundPresetId('', 'target')).toBe('target')
        expect(argonBoundPresetId(null, 'target')).toBe('target')
        expect(argonBoundPresetId('other', 'target')).toBe('other')
        expect(argonBoundPresetId(undefined, undefined)).toBeUndefined()
        const forChat = (chatBound: string | undefined) => resolveStableLoreIndex(template(), {
            ...binding, boundPresetId: argonBoundPresetId(chatBound, binding.capturedPresetId) })
        expect(forChat(undefined)).toBe(3)
        expect(forChat('target')).toBe(3)
        expect(forChat('other')).toBe(-1)
        expect(resolveStableLoreIndex(template(), { ...binding, boundPresetId: argonBoundPresetId(undefined, 'target'), storedPresetEnabled: false })).toBe(-1)
    })

    it.each(markers)('does not hoist with missing or duplicate marker %s', marker => {
        expect(resolveStableLoreIndex(template().map(card => ({ ...card, text: card.text?.replace(marker, '') })), binding)).toBe(-1)
        const duplicate = template()
        duplicate[3].text += marker
        expect(resolveStableLoreIndex(duplicate, binding)).toBe(-1)
    })

    it('does not hoist with reversed, partial or non-Argon boundaries', () => {
        const reversed = template()
        ;[reversed[3], reversed[5]] = [reversed[5], reversed[3]]
        expect(resolveStableLoreIndex(reversed, binding)).toBe(-1)
        expect(resolveStableLoreIndex(cards('persona', 'chat', 'lorebook'), binding)).toBe(-1)
    })

    it('does not split multiple lore slots or chat outside the marked region', () => {
        expect(resolveStableLoreIndex([...template(), { type: 'lorebook' }], binding)).toBe(-1)
        expect(resolveStableLoreIndex([...template(), { type: 'chat' }], binding)).toBe(-1)
    })
})


describe('P3 opt-in source classification', () => {
    const entry = (scopeId: string, content = 'neutral', extra = {}) => ({
        pos: '', inject: null, role: 'system',
        sourceIdentity: { scopeId, entry: { alwaysActive: true, mode: 'constant', content } },
        ...extra,
    })
    it('keeps selected card always-active policy and literal modules, excludes chat-local and conditional modules', () => {
        expect(isArgonStableLore(entry('character:fixture'), 'character:fixture')).toBe(true)
        expect(isArgonStableLore(entry('character:fixture', '{{getvar::future}}'), 'character:fixture')).toBe(true)
        expect(isArgonStableLore(entry('module:fixture'), 'character:fixture')).toBe(true)
        expect(isArgonStableLore(entry('module:fixture', '{{getglobalvar::toggle_fixture}}'), 'character:fixture')).toBe(false)
        expect(isArgonStableLore(entry('module:fixture', '{#legacy#}'), 'character:fixture')).toBe(false)
        expect(isArgonStableLore(entry('chat:fixture'), 'character:fixture')).toBe(false)
        expect(isArgonStableLore(entry('character:other'), 'character:fixture')).toBe(false)
    })
    it('does not absorb assistant/user roles or positioned entries', () => {
        for (const role of ['assistant', 'user']) expect(isArgonStableLore(entry('character:fixture', 'neutral', { role }), 'character:fixture')).toBe(false)
        expect(isArgonStableLore(entry('character:fixture', 'neutral', { pos: 'depth' }), 'character:fixture')).toBe(false)
        expect(isArgonStableLore(entry('character:fixture', 'neutral', { inject: {} }), 'character:fixture')).toBe(false)
    })
    it('leaves the existing legacy predicate independent of P3 raw/scope/role classification', () => {
        expect(isStableAlwaysActiveLore(entry('module:fixture', '{{getvar::fixture}}', { role: 'assistant' }))).toBe(true)
    })
})

describe('P3 native merge and trim safety', () => {
    const p = (content: string, extra = {}) => ({ role: 'system', content, ...extra })
    it('uses exact fallback for zero promoted and accepts an empty rendered remainder', () => {
        const a = p('fixed'), b = p('variable'), empty = p('  ')
        expect(canPrependArgonLore([a, b], [])).toBe(false)
        expect(canPrependArgonLore([a, b], [a, b])).toBe(true)
        expect(canPrependArgonLore([a, empty], [a])).toBe(true)
    })
    it('keeps the history header bytes and position when keyword lore appears or disappears', () => {
        const fixed = [p('fixed one'), p('fixed two')]
        const keyword = p('keyword lore')
        const header = '<!--MGE_ARGON_HISTORY_V1_BEGIN-->\nPrevious fixture'
        const render = (active: ReturnType<typeof p>[]) => {
            expect(canPrependArgonLore(active, fixed)).toBe(true)
            return fixed.map(item => item.content).join('\n\n') + '\n\n' + header
        }
        expect(render([...fixed, keyword])).toBe(render(fixed))
    })
    it('accepts a selected last source without inventing a following delimiter', () => {
        const a = p('variable'), b = p('fixed')
        expect(canPrependArgonLore([a, b], [b])).toBe(true)
    })
    it('rejects leading whitespace that native HB whole-message trim would remove', () => {
        const a = p('variable'), b = p(' fixed')
        expect(canPrependArgonLore([a, b], [b])).toBe(false)
    })
    it('rejects newly exposed trim-sensitive remaining endpoints', () => {
        const a = p('fixed'), b = p(' variable'), c = p('fixed tail')
        expect(canPrependArgonLore([a, b, c], [a, c])).toBe(false)
        const d = p('variable ')
        expect(canPrependArgonLore([a, d, c], [a, c])).toBe(false)
        const e = p('fixed ')
        expect(canPrependArgonLore([d, e], [e])).toBe(false)
    })
    it('falls back for incompatible native role, memo, or name merge shapes', () => {
        const a = p('fixed')
        for (const b of [p('variable', { role: 'user' }), p('variable', { memo: 'different' }), p('variable', { name: 'different' })]) {
            expect(canPrependArgonLore([a, b], [a])).toBe(false)
        }
    })
})


describe('P3 header native trim safety', () => {
    const hb = '<!--MGE_ARGON_HISTORY_V1_BEGIN-->'
    it('accepts the original literal and rejects raw or parsed leading whitespace and dynamic headers', () => {
        expect(isArgonStableHeader(hb + '\nPrevious fixture')).toBe(true)
        expect(isArgonStableHeader(' ' + hb + '\nPrevious fixture')).toBe(false)
        expect(isArgonStableHeader('\n' + hb + '\nPrevious fixture')).toBe(false)
        expect(isArgonStableHeader(hb + '{{getvar::fixture}}')).toBe(false)
    })
})


describe('Stage A setting tier classification and flags', () => {
    const scope = 'character:fixture'
    const entry = (scopeId: string, content = 'neutral', extra = {}, flags = {}) => ({
        pos: '', inject: null, role: 'system',
        sourceIdentity: { scopeId, entry: { alwaysActive: true, mode: 'constant', content, ...flags } },
        ...extra,
    })
    it('takes only always-active system module entries that tier 0 rejected for CBS', () => {
        expect(isArgonSettingTierLore(entry('module:fixture', '{{getglobalvar::toggle_fixture}}'), scope)).toBe(true)
        expect(isArgonSettingTierLore(entry('module:fixture', '{#legacy#}'), scope)).toBe(true)
        expect(isArgonSettingTierLore(entry('module:fixture'), scope)).toBe(false)
        expect(isArgonSettingTierLore(entry(scope, '{{getvar::fixture}}'), scope)).toBe(false)
    })
    it('keeps a CBS module entry with a non-system role in the lore block', () => {
        for (const role of ['assistant', 'user']) {
            expect(isArgonSettingTierLore(entry('module:fixture', '{{getglobalvar::toggle_fixture}}', { role }), scope)).toBe(false)
        }
    })
    it('keeps chat-local and other-character CBS entries in the lore block', () => {
        expect(isArgonSettingTierLore(entry('chat:fixture', '{{getglobalvar::toggle_fixture}}'), scope)).toBe(false)
        expect(isArgonSettingTierLore(entry('character:other', '{{getglobalvar::toggle_fixture}}'), scope)).toBe(false)
    })
    it('keeps positioned, injected, child and keyword entries in the lore block', () => {
        const cbs = '{{getglobalvar::toggle_fixture}}'
        expect(isArgonSettingTierLore(entry('module:fixture', cbs, { pos: 'depth' }), scope)).toBe(false)
        expect(isArgonSettingTierLore(entry('module:fixture', cbs, { inject: {} }), scope)).toBe(false)
        expect(isArgonSettingTierLore(entry('module:fixture', cbs, {}, { mode: 'child' }), scope)).toBe(false)
        expect(isArgonSettingTierLore(entry('module:fixture', cbs, {}, { alwaysActive: false }), scope)).toBe(false)
    })
    it('needs both flags on the request preset and its stored mirror and a resolved index', () => {
        const on = { argonStableLoreBeforeHistory: true, argonStableLoreSettingTier: true }
        expect(isArgonSettingTierEnabled(on, on, 3)).toBe(true)
        expect(isArgonSettingTierEnabled({ argonStableLoreBeforeHistory: true }, on, 3)).toBe(false)
        expect(isArgonSettingTierEnabled({ ...on, argonStableLoreSettingTier: false }, on, 3)).toBe(false)
        expect(isArgonSettingTierEnabled(on, { argonStableLoreBeforeHistory: true }, 3)).toBe(false)
        expect(isArgonSettingTierEnabled(on, undefined, 3)).toBe(false)
        expect(isArgonSettingTierEnabled({ argonStableLoreSettingTier: true }, on, 3)).toBe(false)
        expect(isArgonSettingTierEnabled(on, { argonStableLoreSettingTier: true }, 3)).toBe(false)
        expect(isArgonSettingTierEnabled(on, on, -1)).toBe(false)
    })
})

describe('Stage A layered placement', () => {
    const p = (content: string, extra = {}) => ({ role: 'system', content, ...extra })
    // Mirrors the caller's header join: non-empty moved prompts, '\n\n', then the original header.
    const header = (moved: { content: string }[]) => moved.filter(x => x.content.trim()).map(x => x.content).join('\n\n') + '\n\n' + 'header fixture'
    const remainingOf = <T>(original: T[], chosen: T[]) => original.filter(x => !new Set(chosen).has(x))
    const same = <T>(actual: T[], expected: T[]) => {
        expect(actual.length).toBe(expected.length)
        actual.forEach((x, i) => expect(x).toBe(expected[i]))
    }

    it('gives the ver7 result when the new flag is off (no tier 1 candidates)', () => {
        const s = p('setting fixture'), a = p('fixed a'), v = p('variable'), b = p('fixed b')
        const original = [s, a, v, b]
        expect(canPrependArgonLore(original, [a, b])).toBe(true)
        same(chooseArgonStableLore(original, [a, b], []), [a, b])
        same(remainingOf(original, [a, b]), [s, v])
    })
    it('puts tier 1 after tier 0 and keeps the tier 0 prefix byte-identical', () => {
        const s1 = p('setting one'), a = p('fixed a'), v = p('variable'), s2 = p('setting two'), b = p('fixed b')
        const original = [s1, a, v, s2, b]
        const chosen = chooseArgonStableLore(original, [a, b], [s1, s2])
        same(chosen, [a, b, s1, s2])
        const ver7Prefix = header([a, b]).slice(0, -'header fixture'.length)
        expect(header(chosen).startsWith(ver7Prefix)).toBe(true)
        expect(header(chosen)).toBe('fixed a\n\nfixed b\n\nsetting one\n\nsetting two\n\nheader fixture')
        same(remainingOf(original, chosen), [v])
    })
    it('falls back to tier 0 only when the combined set fails the safety check', () => {
        // The first original prompt had its leading space trimmed; behind tier 0 it would become internal text.
        const s = p(' setting fixture'), v = p('variable'), a = p('fixed a')
        const original = [s, v, a]
        expect(canPrependArgonLore(original, [a, s])).toBe(false)
        same(chooseArgonStableLore(original, [a], [s]), [a])
        same(remainingOf(original, [a]), [s, v])
    })
    it('moves nothing when tier 0 also fails', () => {
        const v = p('variable'), a = p(' fixed a'), s = p('setting fixture')
        same(chooseArgonStableLore([v, a, s], [a], [s]), [])
    })
    it('moves tier 1 alone when tier 0 is empty', () => {
        const v = p('variable'), s = p('setting fixture')
        same(chooseArgonStableLore([v, s], [], [s]), [s])
        expect(header([s])).toBe('setting fixture\n\nheader fixture')
        same(chooseArgonStableLore([s], [], [s]), [s])
    })
    it('checks trim endpoints by original position for a reordered moved list', () => {
        // The last original prompt had its trailing space trimmed; first in the header it would become internal text.
        const s = p('setting fixture'), v = p('variable'), a = p('fixed a ')
        expect(canPrependArgonLore([s, v, a], [a, s])).toBe(false)
        same(chooseArgonStableLore([s, v, a], [a], [s]), [])
        const b = p('fixed b'), c = p('fixed c')
        expect(canPrependArgonLore([s, v, b, c], [b, c, s])).toBe(true)
    })
    it('rejects moved prompts that are duplicated or not in the original list', () => {
        const a = p('fixed a'), v = p('variable')
        expect(canPrependArgonLore([a, v], [a, a])).toBe(false)
        expect(canPrependArgonLore([a, v], [p('fixed a')])).toBe(false)
    })
    it('uses tier 0 only when the stored preset mirror lacks the new flag', () => {
        const request = { argonStableLoreBeforeHistory: true, argonStableLoreSettingTier: true }
        const stored = { argonStableLoreBeforeHistory: true }
        const s = p('setting fixture'), a = p('fixed a'), v = p('variable')
        const tier1 = isArgonSettingTierEnabled(request, stored, 3) ? [s] : []
        same(chooseArgonStableLore([s, a, v], [a], tier1), [a])
    })
})
