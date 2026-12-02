import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { expect, test } from 'vitest'

// 1.0.2-ver1 (distribution payload). 0.9.90 guard, kept through 1.0.2: the server the updater starts (on Windows now through a visible
// console, Start-Process inheriting the helper env) must not enter the NAS app-update loader (app-update/bootstrap.cjs,
// content-updates/app-code-watch.cjs) while the updater waits for readiness, even when the updater itself inherited
// RISUBARD_APP_UPDATE=1. The real startAndVerify of the assembled portable-update.cjs runs in a VM with a fake child and a fake ready
// file; no process is spawned, no file is written.
const portableUpdateSource = fileURLToPath(new URL('./portable-update.cjs', import.meta.url))

test.each(['win32', 'linux'] as const)('startAndVerify hands RISUBARD_APP_UPDATE=0 to the replacement server on %s over an inherited 1', async platform => {
    const source = readFileSync(portableUpdateSource, 'utf8')
    let captured: Record<string, string> | undefined
    let launches = 0
    const childProcess = {
        spawn(_exe: string, _args: string[], options: { env: Record<string, string> }) {
            captured = options.env; launches++
            const child = Object.assign(new EventEmitter(), {
                pid: 123, exitCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
                kill() { throw new Error('No actual kill permitted') },
            })
            setImmediate(() => child.stdout.emit('data', Buffer.from('[Server] HTTP server is running.')))
            return child
        },
        execFileSync(_exe: string, _args: string[], options: { env: Record<string, string> }) {
            captured = options.env; launches++
            return '123'
        },
    }
    const fakeFs = { existsSync: () => true, readFileSync: () => JSON.stringify({ pid: 123, ready: true }), rmSync() {} }
    const module = { exports: {} as any }
    const fakeRequire = (name: string) => {
        if (name === 'node:fs') return fakeFs
        if (name === 'node:child_process') return childProcess
        if (name === 'node:path') return path
        if (name === 'node:events') return { EventEmitter }
        if (name === 'node:os') return { tmpdir: () => join(tmpdir(), 'risubard-updater-env-test') }
        throw new Error('Unexpected dependency: ' + name)
    }
    const fakeProcess = { platform, env: {}, pid: 321, execPath: 'fake/node', kill() { throw new Error('No process signal permitted') } }
    vm.runInNewContext(source, {
        require: fakeRequire, module, exports: module.exports, process: fakeProcess, __filename: portableUpdateSource,
        Buffer, setTimeout, clearTimeout, setImmediate, console: { log() {}, warn() {}, error() {} },
    }, { filename: portableUpdateSource })

    const child = await module.exports.startAndVerify(join(tmpdir(), 'risubard-fake-package'),
        { RISUBARD_APP_UPDATE: '1', RISUBARD_UPDATE_HIDE_CONSOLE: '1' }, 1000)

    expect(child.pid).toBe(123)
    expect(launches).toBe(1)
    expect(captured?.OPEN_BROWSER).toBe('0')
    expect(captured?.RISUBARD_APP_UPDATE).toBe('0')
})
