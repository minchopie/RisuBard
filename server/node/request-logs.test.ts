import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import http from 'node:http'
import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import pkg from './request-logs.cjs'
import { requestPurposeLabels } from '../../src/ts/requestPurpose'

const { createRequestLogs, truncateBody, truncateTail, dayKey } = pkg as {
    createRequestLogs: (opts: Record<string, unknown>) => any
    truncateBody: (v: string, max: number) => { text: string; truncated: boolean }
    truncateTail: (v: string, max: number) => { text: string; truncated: boolean }
    dayKey: (ts: number) => string
}

let tmpDir: string
let logs: any

function entry(overrides: Record<string, unknown> = {}) {
    return {
        timestamp: Date.now(),
        category: 'llm',
        source: 'main',
        purpose: 'chat-response',
        url: 'https://api.example.com/v1/chat/completions',
        method: 'POST',
        status: 200,
        success: true,
        streaming: true,
        route: 'proxy',
        model: 'gpt-test',
        provider: 'openai',
        durationMs: 1200,
        inputTokens: 100,
        outputTokens: 50,
        requestBody: '{"messages":[]}',
        responseBody: 'hello',
        ...overrides,
    }
}

beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reqlogs-'))
    logs = createRequestLogs({ saveDir: tmpDir })
})

afterEach(() => {
    logs?.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('truncation', () => {
    it('keeps head and tail of an oversized request body', () => {
        const head = 'H'.repeat(100)
        const middle = 'M'.repeat(1000)
        const tail = 'T'.repeat(100)
        const { text, truncated } = truncateBody(head + middle + tail, 200)
        expect(truncated).toBe(true)
        expect(text.startsWith('H')).toBe(true)
        expect(text.endsWith('T')).toBe(true)
        expect(text).toContain('KB omitted')
        // Middle is gone: the marker replaced it, so no full run of M survives.
        expect(text).not.toContain(middle)
    })

    it('leaves a body under the cap untouched', () => {
        const { text, truncated } = truncateBody('short', 1000)
        expect(truncated).toBe(false)
        expect(text).toBe('short')
    })

    it('cuts a response from the tail with a marker', () => {
        const { text, truncated } = truncateTail('A'.repeat(500), 100)
        expect(truncated).toBe(true)
        expect(text.endsWith('...[truncated]')).toBe(true)
    })
})

describe('insert and query', () => {
    it('stores only embedding vector counts and dimensions while retaining log field shapes', () => {
        const vector = Array(1536).fill(0.123456789)
        const body = JSON.stringify({ data: [{ embedding: vector }, { data: [{ embedding: [0.123456789, 0.5] }] }] })
        logs.addRequestLogBatch([
            entry({ category: 'embedding', responseBody: body }),
            entry({ category: 'llm', responseBody: '{"ok":true}' }),
        ])
        const rows = logs.queryRequestLogs({ withBodies: true })
        const embedding = rows.find((row: { category: string }) => row.category === 'embedding')
        const llm = rows.find((row: { category: string }) => row.category === 'llm')
        expect(JSON.parse(embedding.responseBody)).toEqual({ vectors: 2, dimensions: [2, 1536] })
        expect(embedding.responseBody.length).toBeLessThan(body.length / 100)
        expect(llm.responseBody).toBe('{"ok":true}')
        expect(Object.keys(embedding).sort()).toEqual(Object.keys(llm).sort())
        expect(typeof embedding.responseBody).toBe('string')
        expect(logs.queryUsage({}).total.requests).toBe(1)
        const disk = fs.readFileSync(path.join(tmpDir, 'request-logs', 'requests.jsonl'), 'utf8')
        expect(disk).not.toContain('0.123456789')
        logs.addRequestLogBatch([entry({ category: 'embedding', responseBody: 'unparseable 0.123456789' })])
        expect(logs.queryRequestLogs({ withBodies: true })[0].responseBody).toBe('[embedding response omitted]')
    })

    it('masks opaque and encoded query credentials before persistence and detail display', () => {
        const url = 'https://example.invalid/generate?model=keep&%6bey=url-secret&access_token=opaque-token&view=full'
        logs.addRequestLogBatch([entry({ url, requestHeaders: '{"Authorization":"Bearer header-secret","x-api-key":"header-key"}', errorMessage: `Failed ${url}` })])
        const row = logs.getRequestLog(logs.queryRequestLogs({})[0].id)
        expect(row.url).toBe('https://example.invalid/generate?model=keep&%6bey=[REDACTED]&access_token=[REDACTED]&view=full')
        const disk = fs.readFileSync(path.join(tmpDir, 'request-logs', 'requests.jsonl'), 'utf8')
        for (const secret of ['url-secret', 'opaque-token', 'header-secret', 'header-key']) {
            expect(JSON.stringify(row)).not.toContain(secret)
            expect(disk).not.toContain(secret)
        }
    })

    it('writes a request row and a matching usage row', () => {
        expect(logs.addRequestLogBatch([entry()])).toBe(1)

        const rows = logs.queryRequestLogs({})
        expect(rows).toHaveLength(1)
        expect(rows[0].model).toBe('gpt-test')
        expect(rows[0].source).toBe('main')
        expect(rows[0].success).toBe(true)

        const usage = logs.queryUsage({})
        expect(usage.total.requests).toBe(1)
        expect(usage.total.inputTokens).toBe(100)
        expect(usage.total.outputTokens).toBe(50)
        expect(usage.byModel[0].model).toBe('gpt-test')
        expect(usage.bySource[0].source).toBe('main')
    })

    it('preserves the wiki administrator request source', () => {
        logs.addRequestLogBatch([entry({ source: 'wiki-admin' })])
        expect(logs.queryRequestLogs({})[0].source).toBe('wiki-admin')
    })

    it('preserves the Grimoire analysis request purpose', () => {
        logs.addRequestLogBatch([entry({ source: 'other', purpose: 'bard-lore-analysis' })])
        expect(logs.queryRequestLogs({})[0].purpose).toBe('bard-lore-analysis')
    })

    it('preserves every purpose the client can send', () => {
        const purposes = Object.keys(requestPurposeLabels)
        logs.addRequestLogBatch(purposes.map((purpose) => entry({ source: 'other', purpose })))
        const stored = logs.queryRequestLogs({ limit: purposes.length }).map((row: { purpose: string | null }) => row.purpose)
        expect(stored.sort()).toEqual([...purposes].sort())
    })

    it('persists body-free chat evidence metadata in list rows', () => {
        logs.addRequestLogBatch([entry({
            sessionChatId: 'chat-evidence',
            injectionManifest: {
                totalTokens: 130,
                estimated: true,
                items: [
                    { kind: 'systemPrompt', tokens: 20 },
                    { kind: 'lorebook', name: 'Main', tokens: 110 },
                ],
            },
        })])

        const [row] = logs.queryRequestLogs({ sessionChatId: 'chat-evidence' })
        expect(row.sessionChatId).toBe('chat-evidence')
        expect(row.injectionManifest).toEqual({
            totalTokens: 130,
            estimated: true,
            items: [
                { kind: 'systemPrompt', tokens: 20 },
                { kind: 'lorebook', name: 'Main', tokens: 110 },
            ],
        })
        expect(row.requestBody).toBeUndefined()
        expect(row.responseBody).toBeUndefined()
    })

    it('omits bodies from the list view but serves them on the detail view', () => {
        logs.addRequestLogBatch([entry()])
        const [listRow] = logs.queryRequestLogs({})
        expect(listRow.requestBody).toBeUndefined()

        const detail = logs.getRequestLog(listRow.id)
        expect(detail.requestBody).toBe('{"messages":[]}')
        expect(detail.responseBody).toBe('hello')
    })

    it('rejects entries without a url', () => {
        expect(logs.addRequestLogBatch([{ category: 'llm' }])).toBe(0)
        expect(logs.queryRequestLogs({})).toHaveLength(0)
    })

    it('falls back to safe defaults for unknown category and source', () => {
        logs.addRequestLogBatch([entry({ category: 'bogus', source: 'nope', purpose: 'nope' })])
        const [row] = logs.queryRequestLogs({})
        expect(row.category).toBe('other')
        expect(row.source).toBe('other')
        expect(row.purpose).toBeNull()
    })
})

describe('file-native schema', () => {
    it('persists chat evidence without creating a SQLite database', () => {
        const legacyDir = path.join(tmpDir, 'legacy')
        fs.mkdirSync(legacyDir)

        const migrated = createRequestLogs({ saveDir: legacyDir })
        try {
            expect(migrated.addRequestLogBatch([entry({
                sessionChatId: 'migrated-chat',
                injectionManifest: {
                    totalTokens: 10,
                    items: [{ kind: 'wiki', name: 'current-scene', tokens: 10 }],
                },
            })])).toBe(1)
            const [row] = migrated.queryRequestLogs({ sessionChatId: 'migrated-chat' })
            expect(row.injectionManifest.items[0].name).toBe('current-scene')
            expect(fs.existsSync(path.join(legacyDir, 'request-logs.db'))).toBe(false)
            expect(fs.existsSync(path.join(legacyDir, 'request-logs', 'requests.jsonl'))).toBe(true)
        } finally {
            migrated.close()
        }
    })
})

describe('masking', () => {
    it('redacts api keys and bearer tokens before persisting', () => {
        logs.addRequestLogBatch([entry({
            requestHeaders: '{"authorization":"Bearer sk-ant-abcdefghijklmnopqrstuvwxyz012345"}',
            requestBody: '{"key":"sk-abcdefghijklmnopqrstuvwxyz012345"}',
        })])
        const [row] = logs.queryRequestLogs({})
        const detail = logs.getRequestLog(row.id)
        expect(detail.requestHeaders).not.toContain('sk-ant-')
        expect(detail.requestHeaders).toContain('REDACTED')
        expect(detail.requestBody).not.toContain('sk-abcdefghijklmnopqrstuvwxyz')
        expect(detail.requestBody).toContain('REDACTED')
    })
})

describe('filters', () => {
    beforeEach(() => {
        logs.addRequestLogBatch([
            entry({ category: 'llm', source: 'main', chatId: 'chat-1', success: true }),
            entry({ category: 'llm', source: 'translate', chatId: 'chat-2', success: false }),
            entry({ category: 'tts', source: 'tts', chatId: 'chat-3', success: true }),
        ])
    })

    it('filters by category', () => {
        expect(logs.queryRequestLogs({ categories: ['llm'] })).toHaveLength(2)
        expect(logs.countRequestLogs({ categories: ['llm'] })).toBe(2)
    })

    it('filters by source', () => {
        const rows = logs.queryRequestLogs({ sources: ['translate'] })
        expect(rows).toHaveLength(1)
        expect(rows[0].chatId).toBe('chat-2')
    })

    it('filters by chat id — the per-message log lookup', () => {
        const rows = logs.queryRequestLogs({ chatId: 'chat-1' })
        expect(rows).toHaveLength(1)
        expect(rows[0].source).toBe('main')
    })

    it('filters by owning session chat id', () => {
        logs.addRequestLogBatch([
            entry({ chatId: 'generation-4', sessionChatId: 'session-4' }),
            entry({ chatId: 'generation-5', sessionChatId: 'session-5' }),
        ])
        const rows = logs.queryRequestLogs({ sessionChatId: 'session-4' })
        expect(rows).toHaveLength(1)
        expect(rows[0].chatId).toBe('generation-4')
    })

    it('filters by success and failure', () => {
        expect(logs.queryRequestLogs({ successOnly: true })).toHaveLength(2)
        expect(logs.queryRequestLogs({ failedOnly: true })).toHaveLength(1)
    })

    it('paginates by id cursor without repeating rows', () => {
        const first = logs.queryRequestLogs({ limit: 2 })
        expect(first).toHaveLength(2)
        const second = logs.queryRequestLogs({ limit: 2, beforeId: first[1].id })
        expect(second).toHaveLength(1)
        expect(second[0].id).toBeLessThan(first[1].id)
    })
})

describe('rotation by byte budget', () => {
    it('drops the oldest rows once the total exceeds the budget', () => {
        const rotating = createRequestLogs({
            saveDir: path.join(tmpDir, 'rot'),
            maxTotalBytes: 10_000,
            minRows: 2,
            rotateEveryNRows: 1,
        })
        try {
            // Each row carries ~2KB of body, so 10 rows blow past a 10KB budget.
            for (let i = 0; i < 10; i++) {
                rotating.addRequestLogBatch([entry({ requestBody: 'X'.repeat(2000), model: `m${i}` })])
            }
            const rows = rotating.queryRequestLogs({ limit: 100 })
            expect(rows.length).toBeLessThan(10)
            expect(rows.length).toBeGreaterThanOrEqual(2)
            // Survivors are the newest ones.
            expect(rows[0].model).toBe('m9')

            // Usage rows are never rotated — the statistics outlive the bodies.
            expect(rotating.queryUsage({}).total.requests).toBe(10)
        } finally {
            rotating.close()
        }
    })

    it('keeps at least minRows even when every row exceeds the budget', () => {
        const rotating = createRequestLogs({
            saveDir: path.join(tmpDir, 'rot2'),
            maxTotalBytes: 100,
            minRows: 3,
            rotateEveryNRows: 1,
        })
        try {
            for (let i = 0; i < 6; i++) {
                rotating.addRequestLogBatch([entry({ requestBody: 'Y'.repeat(5000) })])
            }
            expect(rotating.queryRequestLogs({ limit: 100 })).toHaveLength(3)
        } finally {
            rotating.close()
        }
    })
})

describe('usage aggregation', () => {
    it('groups per day using the local calendar day', () => {
        const t = new Date(2026, 6, 20, 10, 0, 0).getTime()
        logs.addRequestLogBatch([
            entry({ timestamp: t, inputTokens: 10, outputTokens: 1 }),
            entry({ timestamp: t + 3600_000, inputTokens: 20, outputTokens: 2 }),
            entry({ timestamp: t + 86400_000, inputTokens: 30, outputTokens: 3 }),
        ])
        const { daily } = logs.queryUsage({})
        expect(daily).toHaveLength(2)
        expect(daily[0].day).toBe(dayKey(t))
        expect(daily[0].requests).toBe(2)
        expect(daily[0].inputTokens).toBe(30)
        expect(daily[1].inputTokens).toBe(30)
    })

    it('splits totals per model and reports failures', () => {
        logs.addRequestLogBatch([
            entry({ model: 'a', inputTokens: 10, outputTokens: 5 }),
            entry({ model: 'a', inputTokens: 10, outputTokens: 5 }),
            entry({ model: 'b', inputTokens: 1, outputTokens: 1, success: false }),
        ])
        const { total, byModel } = logs.queryUsage({})
        expect(total.requests).toBe(3)
        expect(total.failed).toBe(1)
        expect(byModel[0].model).toBe('a')
        expect(byModel[0].requests).toBe(2)
        expect(byModel[0].inputTokens).toBe(20)
    })

    it('respects a time window', () => {
        const t = Date.now()
        logs.addRequestLogBatch([
            entry({ timestamp: t - 86400_000 * 5, inputTokens: 100 }),
            entry({ timestamp: t, inputTokens: 7 }),
        ])
        const recent = logs.queryUsage({ since: t - 3600_000 })
        expect(recent.total.requests).toBe(1)
        expect(recent.total.inputTokens).toBe(7)
    })

    it('exposes the distinct dimensions for filter chips', () => {
        // Dimensions come from the usage table, which holds LLM rows only —
        // the tts row below is in the request log but not in the statistics.
        logs.addRequestLogBatch([
            entry({ model: 'a', source: 'main', category: 'llm' }),
            entry({ model: 'b2', source: 'translate', category: 'llm' }),
            entry({ model: 'c', source: 'tts', category: 'tts' }),
        ])
        const dims = logs.usageDimensions()
        expect(dims.models).toEqual(['a', 'b2'])
        expect(dims.categories).toEqual(['llm'])
        expect(dims.sources.sort()).toEqual(['main', 'translate'])
    })

    it('counts tokens as zero when the provider reported none', () => {
        logs.addRequestLogBatch([entry({ inputTokens: undefined, outputTokens: undefined })])
        const { total } = logs.queryUsage({})
        expect(total.inputTokens).toBe(0)
        expect(total.outputTokens).toBe(0)
    })
})

describe('clearing', () => {
    it('wipes request bodies but keeps usage statistics by default', () => {
        logs.addRequestLogBatch([entry()])
        logs.clearRequestLogs()
        expect(logs.queryRequestLogs({})).toHaveLength(0)
        expect(logs.queryUsage({}).total.requests).toBe(1)
    })

    it('wipes usage too when asked explicitly', () => {
        logs.addRequestLogBatch([entry()])
        logs.clearRequestLogs()
        logs.clearUsage()
        expect(logs.queryUsage({}).total.requests).toBe(0)
    })
})

describe('storage stats', () => {
    it('reports row count and byte total', () => {
        logs.addRequestLogBatch([entry({ requestBody: 'Z'.repeat(1000) })])
        const stats = logs.storageStats()
        expect(stats.requestCount).toBe(1)
        expect(stats.requestBytes).toBeGreaterThan(1000)
        expect(stats.usageCount).toBe(1)
    })
})

describe('url masking', () => {
    it('redacts an api key carried in the query string', () => {
        // Gemini's classic path puts the key in the URL, so an unmasked url
        // column is a cleartext credential on disk.
        logs.addRequestLogBatch([entry({
            url: 'https://generativelanguage.googleapis.com/v1beta/models/x:generateContent?key=AIzaSyABCDEFGHIJKLMNOPQRSTUVWXYZ0123456',
        })])
        const [row] = logs.queryRequestLogs({})
        expect(row.url).not.toContain('AIzaSy')
        expect(row.url).toContain('REDACTED')
        expect(row.url).toContain('generativelanguage.googleapis.com')
    })

    it('keeps masked urls after a JSONL restart', () => {
        logs.addRequestLogBatch([entry()])
        logs.close()
        logs = createRequestLogs({ saveDir: tmpDir })
        const [row] = logs.queryRequestLogs({})
        expect(row.url).toBe('https://api.example.com/v1/chat/completions')
        expect(fs.existsSync(path.join(tmpDir, 'request-logs.db'))).toBe(false)
    })
})

describe('restart safety', () => {
    it('enforces the byte budget even when restarts reset the insert counter', () => {
        const dir = path.join(tmpDir, 'restarts')
        // rotateEveryNRows is never reached within a single "session", so
        // without a startup sweep the budget would never be enforced at all.
        const open = () => createRequestLogs({
            saveDir: dir, maxTotalBytes: 20_000, minRows: 2, rotateEveryNRows: 100,
        })
        for (let i = 0; i < 8; i++) {
            const inst = open()
            inst.addRequestLogBatch([entry({ requestBody: 'X'.repeat(5000), model: `m${i}` })])
            inst.close()
        }
        const final = open()
        try {
            const rows = final.queryRequestLogs({ limit: 100 })
            expect(rows.length).toBeLessThan(8)
            const totalBytes = rows.reduce((n, r) => n + (r.sizeBytes ?? 0), 0)
            expect(totalBytes).toBeLessThanOrEqual(20_000)
        } finally {
            final.close()
        }
    })
})

describe('usage table scope', () => {
    it('counts llm requests only', () => {
        // The usage table is never rotated, so non-token traffic (TTS, images,
        // polling) would permanently inflate the request count.
        logs.addRequestLogBatch([
            entry({ category: 'llm', inputTokens: 10, outputTokens: 5 }),
            entry({ category: 'tts', source: 'tts', inputTokens: undefined, outputTokens: undefined }),
            entry({ category: 'image', source: 'image' }),
        ])
        // All three are still visible in the request log itself.
        expect(logs.queryRequestLogs({})).toHaveLength(3)
        // Only the LLM one reaches the statistics.
        const { total } = logs.queryUsage({})
        expect(total.requests).toBe(1)
        expect(total.inputTokens).toBe(10)
    })
})

describe('large files', () => {
    const storedRow = (id: number, overrides: Record<string, unknown> = {}) => ({
        id, timestamp: Date.now(), category: 'llm', source: 'main', purpose: 'chat-response', chatId: `gen-${id}`, sessionChatId: 'chat-1',
        generationId: `gen-${id}`, model: 'gpt-test', provider: 'openai', url: 'https://api.example.com', method: 'POST', status: 200,
        success: true, aborted: false, route: 'proxy', streaming: true, durationMs: 1000, firstTokenMs: 100, inputTokens: 10, outputTokens: 5,
        cachedTokens: 0, reasoningTokens: 0, injectionManifest: null, requestHeaders: '{}', requestBody: `body-${id}`, responseBody: `reply-${id}`,
        responseType: 'text', errorMessage: null, truncated: false, sizeBytes: 20, clientId: null, ...overrides,
    })
    const seed = (dir: string, file: string, text: string) => {
        fs.mkdirSync(path.join(dir, 'request-logs'), { recursive: true })
        fs.writeFileSync(path.join(dir, 'request-logs', file), text)
    }

    it('reads existing files with CRLF, blank lines and rows longer than one read chunk', () => {
        const dir = path.join(tmpDir, 'legacy-lines')
        const long = '가'.repeat(700_000) // ~2 MB as UTF-8, spans several 1 MB chunks
        seed(dir, 'requests.jsonl', [storedRow(1), storedRow(2, { requestBody: long }), storedRow(3)].map(row => JSON.stringify(row)).join('\r\n\r\n') + '\r\n')
        const inst = createRequestLogs({ saveDir: dir })
        try {
            expect(inst.countRequestLogs({})).toBe(3)
            expect(inst.getRequestLog(2).requestBody).toBe(long)
            expect(inst.getRequestLog(3).responseBody).toBe('reply-3')
            const withBodies = inst.queryRequestLogs({ withBodies: true })
            expect(withBodies.map((row: { requestBody: string }) => row.requestBody)).toEqual(['body-3', long, 'body-1'])
            expect(inst.addRequestLogBatch([entry({ requestBody: 'after-legacy' })])).toBe(1)
            const bodies = inst.queryRequestLogs({ limit: 10, withBodies: true }).map((row: { requestBody: string }) => row.requestBody)
            expect(bodies).toContain('after-legacy')
            expect(bodies).toContain(long)
        } finally {
            inst.close()
        }
    })

    it('still reads a usage file that carries request bodies, then drops them from it', () => {
        const dir = path.join(tmpDir, 'legacy-usage')
        seed(dir, 'usage.jsonl', [storedRow(1, { inputTokens: 7 }), storedRow(2, { inputTokens: 8, success: false })].map(row => JSON.stringify(row) + '\n').join(''))
        const inst = createRequestLogs({ saveDir: dir })
        try {
            const usage = inst.queryUsage({})
            expect(usage.total).toMatchObject({ requests: 2, failed: 1, inputTokens: 15, outputTokens: 10 })
            expect(usage.byModel[0].model).toBe('gpt-test')
            const usageFile = path.join(dir, 'request-logs', 'usage.jsonl')
            const onDisk = fs.readFileSync(usageFile, 'utf8')
            expect(onDisk).not.toContain('requestBody')
            expect(onDisk).not.toContain('body-1')
            expect(fs.existsSync(`${usageFile}.bak`)).toBe(false)
        } finally {
            inst.close()
        }
        const reopened = createRequestLogs({ saveDir: dir })
        try {
            expect(reopened.queryUsage({}).total.inputTokens).toBe(15)
        } finally {
            reopened.close()
        }
    })

    it('writes usage rows without request or response bodies', () => {
        logs.addRequestLogBatch([entry({ requestHeaders: '{"x":"header-text"}', requestBody: 'secret-prompt', responseBody: 'secret-reply' })])
        const onDisk = fs.readFileSync(path.join(tmpDir, 'request-logs', 'usage.jsonl'), 'utf8')
        expect(onDisk).not.toContain('secret-prompt')
        expect(onDisk).not.toContain('secret-reply')
        expect(onDisk).not.toContain('header-text')
        expect(JSON.parse(onDisk.trim())).toMatchObject({ model: 'gpt-test', inputTokens: 100, outputTokens: 50, success: true })
    })

    it('serves the right bodies after rotation shifts the file and after a restart', () => {
        const dir = path.join(tmpDir, 'rot-bodies')
        const open = () => createRequestLogs({ saveDir: dir, maxTotalBytes: 10_000, minRows: 2, rotateEveryNRows: 1 })
        const inst = open()
        for (let i = 0; i < 10; i++) inst.addRequestLogBatch([entry({ requestBody: `${i}:`.padEnd(2000, 'X'), responseBody: `reply-${i}` })])
        const ids = inst.queryRequestLogs({ limit: 100 }).map((row: { id: number }) => row.id)
        expect(ids.length).toBeLessThan(10)
        for (const id of ids) {
            expect(inst.getRequestLog(id).requestBody.startsWith(`${id - 1}:`)).toBe(true)
            expect(inst.getRequestLog(id).responseBody).toBe(`reply-${id - 1}`)
        }
        inst.close()
        const reopened = open()
        try {
            const rows = reopened.queryRequestLogs({ limit: 100, withBodies: true })
            expect(rows.map((row: { id: number }) => row.id)).toEqual(ids)
            for (const row of rows) expect(row.responseBody).toBe(`reply-${row.id - 1}`)
        } finally {
            reopened.close()
        }
    })
})

// ─── HTTP routes ─────────────────────────────────────────────────────────────
// Exercises the same wiring server.cjs uses (registerRoutes + auth guard), so
// the query-string parsing and route ordering are covered end to end rather
// than only at the module boundary.
describe('routes', () => {
    let appServer: http.Server
    let base: string
    let routed: any
    let routeDir: string

    const AUTH_TOKEN = 'test-token'

    async function stubAuth(req: any, res: any) {
        if (req.headers['risu-auth'] === AUTH_TOKEN) return true
        res.status(400).send({ error: 'No auth header' })
        return false
    }

    // fetch rejects some OS-assigned ports client-side ("bad port") before any request is sent; node:http has no such list,
    // so the fixture tests HTTP status/body rather than browser port policy (same pattern as play-transfer-http.test.ts).
    const httpFetch = (url: string, init: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array } = {}) => new Promise<Response>((resolve, reject) => {
        const req = http.request(url, { method: init.method, headers: init.headers }, response => {
            const chunks: Buffer[] = []
            response.on('data', chunk => chunks.push(chunk))
            response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode })))
            response.on('error', reject)
        })
        req.on('error', reject); req.end(init.body)
    })

    function get(path: string) {
        return httpFetch(`${base}${path}`, { headers: { 'risu-auth': AUTH_TOKEN } })
    }

    beforeEach(async () => {
        routeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reqlogs-routes-'))
        routed = createRequestLogs({ saveDir: routeDir })
        const app = express()
        app.use(express.json({ limit: '100mb' }))
        routed.registerRoutes(app, { auth: stubAuth, activeSession: () => true })
        appServer = http.createServer(app)
        await new Promise<void>((resolve) => {
            appServer.listen(0, '127.0.0.1', () => resolve())
        })
        base = `http://127.0.0.1:${(appServer.address() as any).port}`
    })

    afterEach(async () => {
        await new Promise<void>((resolve) => appServer.close(() => resolve()))
        routed?.close()
        fs.rmSync(routeDir, { recursive: true, force: true })
    })

    async function post(body: unknown) {
        return httpFetch(`${base}/api/request-logs`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'risu-auth': AUTH_TOKEN },
            body: JSON.stringify(body),
        })
    }

    it('rejects unauthenticated reads', async () => {
        const res = await httpFetch(`${base}/api/request-logs`)
        expect(res.status).toBe(400)
    })

    it('accepts a single entry and reads it back', async () => {
        const res = await post(entry())
        expect(res.status).toBe(200)
        expect((await res.json()).written).toBe(1)

        const list = await (await get('/api/request-logs')).json()
        expect(list.total).toBe(1)
        expect(list.content[0].model).toBe('gpt-test')
        // List view omits bodies by default.
        expect(list.content[0].requestBody).toBeUndefined()

        const withBodies = await (await get('/api/request-logs?bodies=1')).json()
        expect(withBodies.content[0].requestBody).toBe('{"messages":[]}')
    })

    it('accepts a batch', async () => {
        const res = await post([entry(), entry({ model: 'second' })])
        expect((await res.json()).written).toBe(2)
        const list = await (await get('/api/request-logs')).json()
        expect(list.total).toBe(2)
    })

    it('applies category and source filters from the query string', async () => {
        await post([
            entry({ category: 'llm', source: 'main' }),
            entry({ category: 'tts', source: 'tts' }),
        ])
        const llm = await (await get('/api/request-logs?categories=llm')).json()
        expect(llm.total).toBe(1)
        expect(llm.content[0].category).toBe('llm')

        const tts = await (await get('/api/request-logs?sources=tts')).json()
        expect(tts.total).toBe(1)
    })

    it('looks a single message up by chat id', async () => {
        await post(entry({ chatId: 'gen-42' }))
        const found = await (await get('/api/request-logs?chat_id=gen-42&bodies=1&limit=1')).json()
        expect(found.content).toHaveLength(1)
        expect(found.content[0].responseBody).toBe('hello')
    })

    it('looks up all evidence rows by owning session chat id', async () => {
        await post([
            entry({ chatId: 'generation-1', sessionChatId: 'session-1' }),
            entry({ chatId: 'generation-2', sessionChatId: 'session-2' }),
        ])
        const found = await (await get(
            '/api/request-logs?session_chat_id=session-1&limit=500'
        )).json()
        expect(found.content).toHaveLength(1)
        expect(found.content[0].chatId).toBe('generation-1')
    })

    it('serves /usage and /stats without them being captured by the :id route', async () => {
        await post(entry({ inputTokens: 11, outputTokens: 5 }))

        const usage = await (await get('/api/request-logs/usage')).json()
        expect(usage.success).toBe(true)
        expect(usage.total.requests).toBe(1)
        expect(usage.total.inputTokens).toBe(11)
        expect(usage.dimensions.models).toContain('gpt-test')

        const stats = await (await get('/api/request-logs/stats')).json()
        expect(stats.requestCount).toBe(1)
        expect(stats.maxTotalBytes).toBeGreaterThan(0)
    })

    it('serves a single entry by id and 404s an unknown one', async () => {
        await post(entry())
        const list = await (await get('/api/request-logs')).json()
        const one = await (await get(`/api/request-logs/${list.content[0].id}`)).json()
        expect(one.content.requestBody).toBe('{"messages":[]}')

        expect((await get('/api/request-logs/999999')).status).toBe(404)
    })

    it('clears logs but keeps usage unless asked', async () => {
        await post(entry())
        await httpFetch(`${base}/api/request-logs`, { method: 'DELETE', headers: { 'risu-auth': AUTH_TOKEN } })
        expect((await (await get('/api/request-logs')).json()).total).toBe(0)
        expect((await (await get('/api/request-logs/usage')).json()).total.requests).toBe(1)

        await httpFetch(`${base}/api/request-logs?usage=1`, { method: 'DELETE', headers: { 'risu-auth': AUTH_TOKEN } })
        expect((await (await get('/api/request-logs/usage')).json()).total.requests).toBe(0)
    })
})
