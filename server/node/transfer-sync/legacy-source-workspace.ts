// Fork-owned path resolver for the pre-Wiki memory fallback files (source-snapshot.json, baseline-summary.txt) that older
// RisuBard builds left under risubard/characters/<id>/chats/<id>. Upstream 1.1.0 removed the Source Snapshot feature together
// with server/node/risubard-source-workspace.ts; NAS sync, chat backup and play-set transfer still move these files so an old
// workspace stays complete and a deleted Wiki cannot revive from them. Same path rules as the removed stock resolver.
import { relative, resolve } from 'node:path'

export interface LegacySourceSnapshotWorkspace {
    directory: string
    sourceSnapshotFile: string
    baselineFile: string
}

function requireString(value: string, label: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`${label} must not be empty`)
    }
    return value
}

function confinedPath(root: string, ...segments: string[]): string {
    const target = resolve(root, ...segments)
    const relation = relative(root, target)
    if (relation === '..'
        || relation.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
        || target === resolve(root)) {
        throw new Error('Source snapshot path escapes its storage root')
    }
    return target
}

export function resolveLegacySourceSnapshotWorkspace(
    userDataDirectory: string,
    characterId: string,
    chatId: string
): LegacySourceSnapshotWorkspace {
    const encodeId = (value: string, label: string) =>
        encodeURIComponent(requireString(value, label)).replaceAll('.', '%2E')
    const storageRoot = resolve(userDataDirectory, 'risubard')
    const directory = confinedPath(
        storageRoot,
        'characters',
        encodeId(characterId, 'characterId'),
        'chats',
        encodeId(chatId, 'chatId')
    )
    return {
        directory,
        sourceSnapshotFile: confinedPath(directory, 'source-snapshot.json'),
        baselineFile: confinedPath(directory, 'baseline-summary.txt'),
    }
}
