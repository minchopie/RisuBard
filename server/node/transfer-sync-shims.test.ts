// server/node/<name>.cjs are one-line shims over server/node/transfer-sync/<name>.cjs: same object, so server.cjs, the memory runtime
// and every test keep their old paths while packaging (release.yml server/, package-runtime.mjs server/node) includes the module folder.
import { test, expect } from 'vitest'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const MODULE = ['nas-route', 'nas-sync-core', 'nas-sync-manifest', 'nas-sync-projection', 'nas-sync-remote', 'nas-sync-service', 'nas-sync-share', 'nas-sync-store', 'nas-sync-vault',
    'play-set-archive', 'play-set-fingerprint', 'play-set-memory', 'play-set-relink', 'play-set-service', 'transfer-remote', 'transfer-secrets', 'transfer-windows']

// 2026-12-07: chat-backup (대화 NAS 백업) is internal to the folder like reconcile/persona-bundle (no legacy path, no shim).
// 2026-12-16 (1.1.3-ver1): slot-compat (schema 2/3 store page lists, Story Tree sidecar) is an internal helper of the folder too.
const IMPLEMENTATIONS = [...MODULE, 'nas-sync-reconcile', 'persona-bundle', 'chat-backup', 'slot-compat']
// 1.1.3-ver1: path/ID helpers kept from the Source Snapshot code upstream 1.1.0 removed; TypeScript, folder-internal, no shim.
const FOLDER_TS = ['legacy-source-workspace.ts', 'legacy-source-projection.ts']
// The one function each typed helper gives the folder; nothing else in the folder is TypeScript.
const FOLDER_TS_EXPORTS: Record<string, string> = { 'legacy-source-workspace.ts': 'resolveLegacySourceSnapshotWorkspace', 'legacy-source-projection.ts': 'projectLegacyNarrativeSources' }

test('every legacy shim shares its implementation; the module folder includes its internal reconcile and persona-bundle helpers', () => {
    for (const name of MODULE) {
        const shim = require(`./${name}.cjs`), impl = require(`./transfer-sync/${name}.cjs`)
        expect(shim).toBe(impl)
        expect(readFileSync(join(__dirname, `${name}.cjs`), 'utf8')).toMatch(new RegExp(`module\\.exports = require\\('\\./transfer-sync/${name}\\.cjs'\\);`))
    }
    expect(readdirSync(join(__dirname, 'transfer-sync')).filter(f => f.endsWith('.cjs')).map(f => f.replace(/\.cjs$/, '')).sort()).toEqual([...IMPLEMENTATIONS].sort())
    expect(readdirSync(join(__dirname, 'transfer-sync')).filter(f => f.endsWith('.ts')).sort()).toEqual([...FOLDER_TS].sort())
    for (const name of FOLDER_TS) {
        expect(typeof require(`./transfer-sync/${name}`)[FOLDER_TS_EXPORTS[name]]).toBe('function')
        expect(existsSync(join(__dirname, name))).toBe(false) // folder-internal: no legacy path, no shim
    }
    // The implementation never reaches back through a shim (no self-import cycles): module-internal requires stay inside the folder.
    for (const name of IMPLEMENTATIONS) {
        const source = readFileSync(join(__dirname, 'transfer-sync', `${name}.cjs`), 'utf8')
        for (const m of source.matchAll(/require\('(\.\.?\/[^']+)'\)/g)) {
            const target = m[1]
            if (target.startsWith('./')) expect([...IMPLEMENTATIONS, ...FOLDER_TS]).toContain(target.replace(/^\.\//, '').replace(/\.cjs$/, ''))
            else if (name === 'nas-sync-service' && target === '../logs.cjs') {
                const logger = readFileSync(join(__dirname, 'logs.cjs'), 'utf8')
                for (const dependency of logger.matchAll(/require\('(\.\/[^']+)'\)/g)) {
                    expect(dependency[1]).toMatch(/^\.\/(file-store|data-root)\.cjs$/)
                }
            } else expect(target).toMatch(/^\.\.\/(file-store\.cjs|risubard-[a-z-]+\.ts)$|^\.\.\/\.\.\/\.\.\/(shared\/play-set|src\/ts\/(risubard|preset\/adapter))\//)
        }
    }
})
