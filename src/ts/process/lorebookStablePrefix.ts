// Experimental lore placement; the device-wide legacy path is unchanged.
// The preset-scoped Argon path prepends selected always-active card lore and
// literal always-active module lore to the history header, in native order.
// Selection, budget and CBS evaluation remain in the caller. Actual cache
// reuse depends on the complete request prefix and is measured separately.
// Stage A (opt-in argonStableLoreSettingTier): always-active system module lore
// with CBS follows the ver7 tier in the header; the ver7 tier stays the minimum.

interface StableLoreCandidate {
    pos: string
    inject: unknown
    role?: string
    requestStatusKind?: string
    sourceIdentity?: {
        scopeId?: string
        entry?: {
            alwaysActive?: boolean
            mode?: string
            content?: string
            bard?: { activation?: string }
        }
    }
}

interface ArgonStableLoreBinding {
    capturedPresetId?: string
    boundPresetId?: string
    storedPresetEnabled: boolean
}

/** An always-active entry that goes to the plain lorebook block (no position, depth or injection decorator). */
export function isStableAlwaysActiveLore(lore: StableLoreCandidate): boolean {
    const entry = lore.sourceIdentity?.entry
    if (lore.pos !== '' || lore.inject !== null) return false
    // A child entry gets alwaysActive set while it mirrors its parent's activation.
    if (!entry || entry.mode === 'child') return false
    if (lore.requestStatusKind === 'grimoire') return false
    if (entry.bard) return entry.bard.activation === 'required'
    return entry.alwaysActive === true
}

/** The known HB literal starts at the marker; prefixing must not change a prior native trim. */
export function isArgonStableHeader(text: string | undefined): boolean {
    return typeof text === 'string' && text.startsWith('<!--MGE_ARGON_HISTORY_V1_BEGIN-->')
        && !/\{\{|\{#/.test(text)
}

/** P3 only: selected card always-active lore and literal always-active modules. */
export function isArgonStableLore(lore: StableLoreCandidate, characterScopeId: string): boolean {
    if (!isStableAlwaysActiveLore(lore) || lore.role !== 'system') return false
    const scope = lore.sourceIdentity?.scopeId
    if (scope === characterScopeId) return true
    const raw = lore.sourceIdentity?.entry?.content
    return typeof scope === 'string' && scope.startsWith('module:')
        && typeof raw === 'string' && !/\{\{|\{#/.test(raw)
}

/**
 * Stage A tier 1: an always-active system module entry that isArgonStableLore
 * rejected only because its raw text has CBS. Its rendered text is constant
 * while the settings it reads stay the same.
 */
export function isArgonSettingTierLore(lore: StableLoreCandidate, characterScopeId: string): boolean {
    if (isArgonStableLore(lore, characterScopeId)) return false
    if (!isStableAlwaysActiveLore(lore) || lore.role !== 'system') return false
    const scope = lore.sourceIdentity?.scopeId
    const raw = lore.sourceIdentity?.entry?.content
    return typeof scope === 'string' && scope.startsWith('module:')
        && typeof raw === 'string' && /\{\{|\{#/.test(raw)
}

interface ArgonTierSettings {
    argonStableLoreBeforeHistory?: boolean
    argonStableLoreSettingTier?: boolean
}

/** Tier 1 needs both flags on the request preset and on its stored mirror, and a resolved (bound) header index. */
export function isArgonSettingTierEnabled(
    request: ArgonTierSettings | undefined,
    stored: ArgonTierSettings | undefined,
    stableLoreIndex: number,
): boolean {
    return stableLoreIndex >= 0
        && request?.argonStableLoreBeforeHistory === true && request.argonStableLoreSettingTier === true
        && stored?.argonStableLoreBeforeHistory === true && stored.argonStableLoreSettingTier === true
}

interface RenderedLorePrompt {
    role: string
    content: string
    memo?: string
    name?: string
}

/**
 * Unknown native merge shapes and trim-sensitive endpoints keep the original lore block.
 * `stable` is in header order, which may differ from the original order (tier 0, then tier 1).
 */
export function canPrependArgonLore<T extends RenderedLorePrompt>(original: readonly T[], stable: readonly T[]): boolean {
    const active = original.filter(p => p.content.trim())
    const moved = stable.filter(p => p.content.trim())
    const selected = new Set(moved)
    const remaining = active.filter(p => !selected.has(p))
    if (!moved.length) return false
    // Each moved prompt must be a distinct prompt of the original list.
    if (selected.size !== moved.length || moved.length + remaining.length !== active.length) return false
    const first = active[0]
    if (active.some(p => p.role !== 'system' || p.memo !== first.memo || p.name !== first.name)) return false
    // A new leading/trailing whole-message trim must not remove previously internal text,
    // and text a native endpoint trim removed before must not become internal text.
    if (moved[0].content !== moved[0].content.trimStart()) return false
    if (selected.has(first) && first.content !== first.content.trimStart()) return false
    if (remaining.length && remaining[0] !== first && remaining[0].content !== remaining[0].content.trimStart()) return false
    const last = active[active.length - 1]
    const remainingLast = remaining[remaining.length - 1]
    if (selected.has(last) && last.content !== last.content.trimEnd()) return false
    if (remainingLast && remainingLast !== last && remainingLast.content !== remainingLast.content.trimEnd()) return false
    return true
}

/**
 * Stage A layered fallback. Returns the prompts to prepend in header order:
 * tier 0 + tier 1 when that set is safe, else tier 0 alone (the ver7 result)
 * when that is safe, else none (the original lore block).
 */
export function chooseArgonStableLore<T extends RenderedLorePrompt>(original: readonly T[], tier0: readonly T[], tier1: readonly T[]): T[] {
    if (tier1.length) {
        const combined = [...tier0, ...tier1]
        if (canPrependArgonLore(original, combined)) return combined
    }
    return canPrependArgonLore(original, tier0) ? [...tier0] : []
}

/**
 * RisuBard: the preset id an Argon request treats as the chat's binding. A chat
 * with no prompt-preset binding follows the active preset; a chat bound to some
 * preset keeps that binding, so a chat bound to another preset stays excluded.
 */
export function argonBoundPresetId(chatBoundPresetId: string | undefined | null, activePresetId: string | undefined): string | undefined {
    return chatBoundPresetId ? chatBoundPresetId : activePresetId
}

/**
 * Template index in front of which always-active lore is emitted, or -1 to
 * leave everything in the lorebook block.
 *
 * Only a lorebook block that comes after the first chat block is split; one
 * that already precedes the chat history is in the cacheable prefix as is.
 * The entries go right after the last persona or description block before the
 * chat, so they do not land under a header the preset wrote for the chat.
 */
export function resolveStableLoreIndex(
    template: readonly { type: string, text?: string, role?: string, role2?: string, type2?: string, innerFormat?: string }[] | null | undefined,
    argonBinding?: ArgonStableLoreBinding,
): number {
    // Argon defers dynamic blocks before HISTORY_BEGIN and folds STATIC blocks
    // into system; this opt-in therefore prepends to the parsed HISTORY_BEGIN message.
    // An explicit preset opt-in is exclusive: invalid bindings/markers must not
    // fall back to the device-wide legacy option, even when that option is on.
    if (argonBinding) {
        if (!template || !argonBinding.capturedPresetId
            || argonBinding.capturedPresetId !== argonBinding.boundPresetId
            || !argonBinding.storedPresetEnabled) return -1
        const markers = [
            '<!--MGE_ARGON_STATIC_V1_BEGIN-->', '<!--MGE_ARGON_STATIC_V1_END-->',
            '<!--MGE_ARGON_HISTORY_V1_BEGIN-->', '<!--MGE_ARGON_HISTORY_V1_END-->',
        ]
        const positions: number[] = []
        for (const marker of markers) {
            let count = 0, position = -1
            template.forEach((card, index) => {
                const found = (card.text ?? '').split(marker).length - 1
                count += found
                if (found) position = index
            })
            if (count !== 1) return -1
            positions.push(position)
        }
        const [begin, end, historyBegin, historyEnd] = positions
        const firstChat = template.findIndex(card => card.type === 'chat')
        const lorebooks = template.map((card, index) => card.type === 'lorebook' ? index : -1).filter(index => index >= 0)
        if (!(begin < end && end < historyBegin && historyBegin + 1 === firstChat
            && firstChat < historyEnd && lorebooks.length === 1 && historyEnd < lorebooks[0])) return -1
        if (template.some((card, index) => card.type === 'chat' && (index <= historyBegin || index >= historyEnd))) return -1
        const header = template[historyBegin]
        const lore = template[lorebooks[0]]
        if (header.type !== 'plain' || header.role !== 'user' || header.type2 !== 'normal'
            || header.innerFormat || !isArgonStableHeader(header.text) || !header.text?.replace(markers[2], '').trim()
            || lore.innerFormat || lore.role2 !== undefined) return -1
        return historyBegin
    }
    if (!template) return -1
    const firstChat = template.findIndex((card) => card.type === 'chat')
    const firstLorebook = template.findIndex((card) => card.type === 'lorebook')
    if (firstChat < 0 || firstLorebook < firstChat) return -1
    for (let i = firstChat - 1; i >= 0; i--) {
        if (template[i].type === 'persona' || template[i].type === 'description') return i + 1
    }
    return firstChat
}
