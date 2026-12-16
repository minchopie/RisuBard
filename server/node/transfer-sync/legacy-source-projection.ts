// Fork-owned copy of the legacy narrative source ID projection (server/node so the Android and Windows runtime
// packaging lists, which ship server/ wholesale, carry it next to play-set-relink.cjs). Upstream 1.1.0 removed src/ts/risubard/sourceProjection.ts and
// packages/risubard-core/src/sourceSnapshot.ts (Source Snapshot feature); play-set relink still maps the source IDs stored in
// transferred legacy memory files from the sender's character/chat IDs to the receiver's. The IDs must stay byte-identical to what
// older builds wrote, so the fingerprint (FNV-1a 64 over JSON [kind, content]) and the sourceId sort are kept as they were.

type NarrativeSourceKind = 'character-description' | 'lorebook-entry'

interface NarrativeSourceInput {
    sourceId: string
    kind: NarrativeSourceKind
    content: string
}

interface NarrativeSourceRecord extends NarrativeSourceInput {
    fingerprint: string
}

export interface LegacyNarrativeSourceSnapshot {
    schemaVersion: 1
    sources: NarrativeSourceRecord[]
}

interface LegacyLoreEntry {
    id?: unknown
    key?: unknown
    secondkey?: unknown
    comment?: unknown
    content?: unknown
    mode?: unknown
}

export interface LegacyNarrativeSourceProjectionInput {
    characterId: string
    description?: string | null
    loreGroups: readonly { scopeId: string, entries: readonly LegacyLoreEntry[] }[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireNonEmptyString(value: unknown, label: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`${label} must not be empty`)
    }
    return value
}

function requireDenseArray(value: unknown, label: string): unknown[] {
    if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
    for (let index = 0; index < value.length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(value, index)) {
            throw new Error(`${label} must be a dense array`)
        }
    }
    return value
}

function optionalString(value: unknown): string {
    return typeof value === 'string' ? value : ''
}

function fingerprint(kind: NarrativeSourceKind, content: string): string {
    const bytes = new TextEncoder().encode(JSON.stringify([kind, content]))
    let hash = 0xcbf29ce484222325n
    for (const byte of bytes) {
        hash ^= BigInt(byte)
        hash = BigInt.asUintN(64, hash * 0x100000001b3n)
    }
    return hash.toString(16).padStart(16, '0')
}

function createSnapshot(inputs: NarrativeSourceInput[]): LegacyNarrativeSourceSnapshot {
    const sourceIds = new Set<string>()
    const sources = inputs.map((source) => {
        if (sourceIds.has(source.sourceId)) {
            throw new Error(`Duplicate narrative source ID: ${source.sourceId}`)
        }
        sourceIds.add(source.sourceId)
        return { ...source, fingerprint: fingerprint(source.kind, source.content) }
    })
    sources.sort((left, right) => (left.sourceId < right.sourceId ? -1 : left.sourceId > right.sourceId ? 1 : 0))
    return { schemaVersion: 1, sources }
}

function legacyIdentityFingerprint(scopeId: string, entry: LegacyLoreEntry, content: string): string {
    const identity = JSON.stringify([
        scopeId,
        optionalString(entry.key),
        optionalString(entry.secondkey),
        optionalString(entry.comment),
        optionalString(entry.mode),
        content,
    ])
    return fingerprint('lorebook-entry', identity)
}

export function projectLegacyNarrativeSources(
    value: LegacyNarrativeSourceProjectionInput
): LegacyNarrativeSourceSnapshot {
    if (!isRecord(value)) {
        throw new Error('Legacy narrative source input must be an object')
    }
    const characterId = requireNonEmptyString(value.characterId, 'Character ID')
    const loreGroups = requireDenseArray(value.loreGroups, 'Lore groups')
    const sources: NarrativeSourceInput[] = []
    if (typeof value.description === 'string' && value.description.trim().length > 0) {
        sources.push({
            sourceId: `character-description:${encodeURIComponent(characterId)}`,
            kind: 'character-description',
            content: value.description,
        })
    }

    const legacyOccurrences = new Map<string, number>()
    for (const rawGroup of loreGroups) {
        if (!isRecord(rawGroup)) throw new Error('Lore group must be an object')
        const scopeId = requireNonEmptyString(rawGroup.scopeId, 'Lore scope ID')
        const entries = requireDenseArray(rawGroup.entries, 'Lore group entries')
        for (const rawEntry of entries) {
            if (!isRecord(rawEntry)) {
                throw new Error('Lore entry must be an object')
            }
            if (rawEntry.mode === 'folder') continue
            const content = optionalString(rawEntry.content)
            if (content.trim().length === 0) continue

            const explicitId = optionalString(rawEntry.id)
            let sourceId: string
            if (explicitId.trim().length > 0) {
                sourceId = ['lorebook', encodeURIComponent(scopeId), 'id', encodeURIComponent(explicitId)].join(':')
            }
            else {
                const identity = legacyIdentityFingerprint(scopeId, rawEntry, content)
                const baseId = ['lorebook', encodeURIComponent(scopeId), 'legacy', identity].join(':')
                const occurrence = legacyOccurrences.get(baseId) ?? 0
                legacyOccurrences.set(baseId, occurrence + 1)
                sourceId = `${baseId}:${occurrence}`
            }
            sources.push({ sourceId, kind: 'lorebook-entry', content })
        }
    }

    return createSnapshot(sources)
}
