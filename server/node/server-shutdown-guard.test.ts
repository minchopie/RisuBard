import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test, expect, vi } from 'vitest'

// 1.0.2-ver1 (host-bridges; first written for 0.9.104-ver1): the fork's lifecycle guard (0.9.96-ver7) is one function,
// refuseShutdownWhileBusy, called by both the settings 「서버 끄기」 route (/api/server-shutdown) and the stock sidebar stop
// (/api/shutdown-from-browser, upstream since .104). The real route callbacks are evaluated with fakes; shutdownGracefully is a
// mock, so nothing stops. Runs against the assembled tree (the guard lives in the compat adapter, not in the base server.cjs).
const source = readFileSync(resolve(process.cwd(), 'server/node/server.cjs'), 'utf8')
// 1.1.3: the stock route's loopback checks are module-level helpers (shared with the local auto-auth); evaluate the real ones.
const helpersStart = source.indexOf('function isLoopbackAddress(remote) {')
const helpers = source.slice(helpersStart, source.indexOf('function isLocalAutoAuthAllowed(req) {', helpersStart))
const start = source.indexOf('function refuseShutdownWhileBusy(req, res) {')
const endMarker = "setImmediate(() => shutdownGracefully('settings shutdown request'));\n});"
const body = helpers + source.slice(start, source.indexOf(endMarker, start) + endMarker.length)

type Fakes = Partial<{
    embedded: boolean, account: boolean, transferBusy: boolean, nasBusy: boolean, activeJobs: unknown[], relayedRequests: number,
    relayedJobs: Record<string, string>, proxyDone: boolean[], auth: boolean,
}>

function fixture(fakes: Fakes = {}) {
    const routes = new Map<string, (req: any, res: any) => Promise<void>>()
    const app = { post: (path: string, handler: any) => { routes.set(path, handler) } }
    const checkAuth = vi.fn(async () => fakes.auth !== false)
    const gate = (code: string | null) => ({ assertWrite: vi.fn(() => { if (code) throw Object.assign(new Error(code), { code }) }) })
    const playTransfer = gate(fakes.transferBusy ? 'TRANSFER_BUSY' : null)
    const nasSync = gate(fakes.nasBusy ? 'NAS_SYNC_BUSY' : null)
    const relayedJobs = new Set(Object.keys(fakes.relayedJobs ?? {}))
    const modelJobs = {
        getJob: vi.fn((id: string) => fakes.relayedJobs?.[id] ? { status: fakes.relayedJobs[id] } : undefined),
        listJobs: vi.fn(() => fakes.activeJobs ?? []),
    }
    const proxyStreamJobs = new Map((fakes.proxyDone ?? []).map((done, index) => [String(index), { done }]))
    const shutdownGracefully = vi.fn(), scheduled: Array<() => void> = []
    new Function('app', 'checkAuth', 'embedded', 'risuAccountImport', 'playTransfer', 'nasSync', 'relayedJobs', 'modelJobs',
        'relayedRequests', 'proxyStreamJobs', 'shutdownGracefully', 'setImmediate', body)(
        app, checkAuth, { enabled: fakes.embedded === true }, { isBlocking: () => fakes.account === true }, playTransfer, nasSync,
        relayedJobs, modelJobs, fakes.relayedRequests ?? 0, proxyStreamJobs, shutdownGracefully, (fn: () => void) => { scheduled.push(fn) })
    return { routes, checkAuth, relayedJobs, shutdownGracefully, scheduled }
}

function request(origin = 'http://127.0.0.1:6001', remoteAddress = '127.0.0.1') {
    const res: any = { code: 200, body: undefined, status(code: number) { res.code = code; return res }, json(value: unknown) { res.body = value; return res } }
    return { req: { socket: { remoteAddress }, headers: { origin } }, res }
}

const stock = '/api/shutdown-from-browser', settings = '/api/server-shutdown'
const reason = { [stock]: 'browser shutdown request', [settings]: 'settings shutdown request' }

test('the guard and both routes are present in the assembled server', () => {
    expect(helpersStart).toBeGreaterThan(0)
    expect(helpers).toContain('function isLoopbackHostname(hostname) {')
    expect(start).toBeGreaterThan(0)
    expect(body).toContain(`app.post('${stock}'`)
    expect(body).toContain(`app.post('${settings}'`)
})

test.each([stock, settings])('%s: idle -> stopping, and only the scheduled callback stops the server', async (route) => {
    const f = fixture(), { req, res } = request()
    await f.routes.get(route)!(req, res)
    expect(res.code).toBe(200)
    expect(res.body).toEqual({ status: 'stopping' })
    expect(f.shutdownGracefully).not.toHaveBeenCalled()
    expect(f.scheduled).toHaveLength(1)
    f.scheduled[0]()
    expect(f.shutdownGracefully).toHaveBeenCalledExactlyOnceWith(reason[route])
})

test.each([stock, settings])('%s: the embedded Android server refuses with 409 and never schedules a stop', async (route) => {
    const f = fixture({ embedded: true }), { req, res } = request()
    await f.routes.get(route)!(req, res)
    expect(res.code).toBe(409)
    expect(res.body).toEqual({ error: '이 기기에서는 앱이 서버를 직접 관리해서 여기서 끌 수 없어요.' })
    expect(f.scheduled).toHaveLength(0)
})

const busy: Array<[string, Fakes, string]> = [
    ['account import', { account: true }, 'RisuAI 계정 가져오기가 진행 중이에요.'],
    ['transfer write gate', { transferBusy: true }, '전송 작업을 마무리하는 중이에요.'],
    ['NAS sync write gate', { nasBusy: true }, 'NAS 동기화를 적용하는 중이에요.'],
    ['active model job', { activeJobs: [{ id: 'main' }] }, '모델 요청(답변·번역·기록 정리 등)이 진행 중이에요. 끝난 뒤 다시 눌러 주세요.'],
    ['relayed proxy request', { relayedRequests: 1 }, '모델 요청(답변·번역·기록 정리 등)이 진행 중이에요. 끝난 뒤 다시 눌러 주세요.'],
    ['remembered running aux job (before its first stream read)', { relayedJobs: { aux1: 'running' } }, '모델 요청(답변·번역·기록 정리 등)이 진행 중이에요. 끝난 뒤 다시 눌러 주세요.'],
    ['unfinished proxy stream', { proxyDone: [true, false] }, '모델 요청(답변·번역·기록 정리 등)이 진행 중이에요. 끝난 뒤 다시 눌러 주세요.'],
]
for (const route of [stock, settings]) {
    test.each(busy)(`${route}: %s -> 423 without a stop`, async (_name, fakes, message) => {
        const f = fixture(fakes), { req, res } = request()
        await f.routes.get(route)!(req, res)
        expect(res.code).toBe(423)
        expect(res.body).toEqual({ error: message })
        expect(f.scheduled).toHaveLength(0)
    })
}

test.each([stock, settings])('%s: a remembered job that already finished is forgotten and no longer blocks the stop', async (route) => {
    const f = fixture({ relayedJobs: { stale: 'done', gone: undefined as unknown as string } }), { req, res } = request()
    await f.routes.get(route)!(req, res)
    expect([...f.relayedJobs]).toEqual([])
    expect(res.code).toBe(200)
    expect(f.scheduled).toHaveLength(1)
})

test('stock sidebar stop keeps its own origin check first: a non-loopback page gets 403 before any guard', async () => {
    const f = fixture({ embedded: true }), { req, res } = request('http://192.168.0.5:6001')
    await f.routes.get(stock)!(req, res)
    expect(res.code).toBe(403)
    expect(res.body).toEqual({ error: 'Only this computer can stop the server.' })
    expect(f.scheduled).toHaveLength(0)
})

test.each([stock, settings])('%s: a failed sign-in answers nothing here and schedules nothing', async (route) => {
    const f = fixture({ auth: false }), { req, res } = request()
    await f.routes.get(route)!(req, res)
    expect(f.checkAuth).toHaveBeenCalledOnce()
    expect(res.body).toBeUndefined()
    expect(f.scheduled).toHaveLength(0)
})
