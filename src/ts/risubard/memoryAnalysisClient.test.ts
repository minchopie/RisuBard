import { describe, expect, test, vi } from 'vitest'
import { get_encoding } from '@dqbd/tiktoken'
import {
    BARDWIKI_SHARED_SYSTEM,
    BARDWIKI_SHARED_TASK_SYSTEM,
    buildBoundedNarrativeInquiryFallback,
    buildMemoryAnalysisMessages,
    createStoredResponseMemoryAnalysis,
    projectRecentMemoryMessages,
    withoutHiddenComments,
    type MemoryAnalysisModelCall,
    type MemoryAnalysisModelResponse,
} from './memoryAnalysisClient'
import { SHARED_EVIDENCE_USER_PREFIX, sendWithStructuredOutputFallback } from '../process/request/structuredOutputFallback'
import {
    createMemoryAnalysisRunner,
    type MemoryAnalysisModelRequest,
} from './analysis/memoryAnalysis'
import { ModelPresetAdapterError } from '../preset/adapter'

// Requests carrying confirmedMessages use the shared-evidence layout: one
// fixed system message, then evidence, request instructions and request data
// inside the user message.
const requestPromptText = (call: MemoryAnalysisModelCall) =>
    call.formated.map((message) => message.content).join('\n')
/** Writer and canonical requests whose system message also carries their own task's static block. */
const usesTaskBlock = (call: MemoryAnalysisModelCall) =>
    call.formated[0].content.startsWith(`${BARDWIKI_SHARED_TASK_SYSTEM}\n\n`)
/** Everything a prefix cache can reuse: system plus the evidence block. */
const sharedPrefix = (call: MemoryAnalysisModelCall) => {
    const content = call.formated[1].content
    const end = content.indexOf('\n</confirmedMessages>\n')
    expect(call.formated[0].content === BARDWIKI_SHARED_SYSTEM || usesTaskBlock(call)).toBe(true)
    expect(content.startsWith('<confirmedMessages>\n[')).toBe(true)
    expect(end).toBeGreaterThan(0)
    return `${call.formated[0].content}\u0000${content.slice(0, end)}`
}
/** The evidence block alone: what writer and canonical calls of one turn still share. */
const sharedEvidence = (call: MemoryAnalysisModelCall) => sharedPrefix(call).split('\u0000')[1]
const requestDataJson = (call: MemoryAnalysisModelCall) => {
    const content = call.formated[1].content
    const match = /\n<request_data>\n([\s\S]*)\n<\/request_data>$/.exec(content)
    return JSON.parse(match ? match[1] : content)
}
/** The original request input: request data plus the shared evidence. */
const requestInputJson = (call: MemoryAnalysisModelCall) => {
    const content = call.formated[1].content
    const evidence = /^<confirmedMessages>\n([\s\S]*?)\n<\/confirmedMessages>\n/.exec(content)
    return evidence
        ? { ...requestDataJson(call), confirmedMessages: JSON.parse(evidence[1]) }
        : JSON.parse(content)
}

describe('stored response memory analysis', () => {
    test('builds the recent inquiry fallback from the end within its character budget', () => {
        expect(buildBoundedNarrativeInquiryFallback([
            { messageId: '1', role: 'assistant', content: 'a'.repeat(20) },
            { messageId: '2', role: 'user', content: '*waits*' },
        ], 16)).toBe(`${'a'.repeat(8)}\n*waits*`)
    })

    test('selects only the accepted prior turn after the next user message', async () => {
        const module = await import('./memoryAnalysisClient')
        const project = (
            module as unknown as {
                projectConfirmedMemoryTurn?: (
                    messages: unknown[]
                ) => unknown
            }
        ).projectConfirmedMemoryTurn

        expect(project?.([
            {
                role: 'user',
                data: 'Open the gate.',
                chatId: 'user-1',
            },
            {
                role: 'char',
                data: 'The gate opened.',
                chatId: 'assistant-1',
            },
            {
                role: 'user',
                data: 'What is beyond it?',
                chatId: 'user-2',
            },
        ])).toEqual({
            targetMessageId: 'assistant-1',
            messages: [
                {
                    messageId: 'user-1',
                    role: 'user',
                    content: 'Open the gate.',
                },
                {
                    messageId: 'assistant-1',
                    role: 'assistant',
                    content: 'The gate opened.',
                },
            ],
        })
    })

    test('selects the current assistant turn only when explicitly confirmed', async () => {
        const module = await import('./memoryAnalysisClient')
        const project = (
            module as unknown as {
                projectConfirmedMemoryTurn?: (
                    messages: unknown[],
                    targetMessageId?: string
                ) => unknown
            }
        ).projectConfirmedMemoryTurn
        const messages = [
            {
                role: 'user',
                data: 'Open the gate.',
                chatId: 'user-1',
            },
            {
                role: 'char',
                data: 'The gate opened.',
                chatId: 'assistant-1',
            },
        ]

        expect(project?.(messages)).toBeNull()
        expect(project?.(messages, 'assistant-1')).toMatchObject({
            targetMessageId: 'assistant-1',
            messages: [
                { messageId: 'user-1' },
                { messageId: 'assistant-1' },
            ],
        })
    })

    test('does not select an already confirmed or replaced response', async () => {
        const module = await import('./memoryAnalysisClient')
        const project = (
            module as unknown as {
                projectConfirmedMemoryTurn?: (
                    messages: unknown[],
                    targetMessageId?: string
                ) => unknown
            }
        ).projectConfirmedMemoryTurn

        expect(project?.([{
            role: 'user',
            data: 'Open the gate.',
            chatId: 'user-1',
        }])).toBeNull()
        expect(project?.([
            {
                role: 'user',
                data: 'Open the gate.',
                chatId: 'user-1',
            },
            {
                role: 'char',
                data: 'The gate opened.',
                chatId: 'assistant-1',
                risubardMemoryConfirmed: true,
            },
            {
                role: 'user',
                data: 'What is beyond it?',
                chatId: 'user-2',
            },
        ])).toBeNull()
    })

    test('lists queued turns in story order and leaves never-queued history alone', async () => {
        const { projectMemoryBacklog } = await import('./memoryAnalysisClient')
        const turn = (index: number, state: { confirmed?: boolean, pending?: { reason?: string } } = {}) => [
            { role: 'user', data: `ask ${index}`, chatId: `user-${index}` },
            { role: 'char', data: `reply ${index}`, chatId: `assistant-${index}`,
                ...(state.confirmed === undefined ? {} : { risubardMemoryConfirmed: state.confirmed }),
                ...(state.pending ? { risubardWikiPending: state.pending } : {}) },
        ]
        const messages = [
            ...turn(1),                                         // never queued: wiki was off
            ...turn(2, { confirmed: true }),
            ...turn(3, { pending: { reason: '공급자 응답 오류' } }), // failed: goes first
            ...turn(4, { pending: {} }),                        // waited behind turn 3
            ...turn(5, { confirmed: true }),                    // legacy order from before the cursor
            ...turn(6),                                         // the turn being confirmed now
            { role: 'user', data: 'ask 7', chatId: 'user-7' },
        ]

        const backlog = projectMemoryBacklog(messages, 'assistant-6', { limit: 4 })

        expect(backlog.map((item) => item.targetMessageId)).toEqual(['assistant-3', 'assistant-4', 'assistant-6'])
        expect(backlog[0].messages.map((message) => message.messageId)).toEqual(['user-3', 'assistant-3'])
        expect(projectMemoryBacklog(messages, 'assistant-6', { limit: 2 }).map((item) => item.targetMessageId))
            .toEqual(['assistant-3', 'assistant-4'])
        expect(projectMemoryBacklog(messages, undefined).map((item) => item.targetMessageId))
            .toEqual(['assistant-3', 'assistant-4'])
        expect(projectMemoryBacklog(messages, 'missing', { limit: 4 })).toEqual([])
    })

    test('reselects an already confirmed response only for an explicit force update', async () => {
        const module = await import('./memoryAnalysisClient')
        const project = (
            module as unknown as {
                projectConfirmedMemoryTurn?: (
                    messages: unknown[],
                    targetMessageId?: string,
                    options?: { includeConfirmed?: boolean }
                ) => unknown
            }
        ).projectConfirmedMemoryTurn
        const messages = [{
            role: 'user',
            data: '문을 연다.',
            chatId: 'user-1',
        }, {
            role: 'char',
            data: '문이 열렸다.',
            chatId: 'assistant-1',
            risubardMemoryConfirmed: true,
        }]

        expect(project?.(messages, 'assistant-1')).toBeNull()
        expect(project?.(messages, 'assistant-1', {
            includeConfirmed: true,
        })).toMatchObject({
            targetMessageId: 'assistant-1',
        })
    })

    test('invokes browser fetch with the Window-compatible global receiver', async () => {
        const fetchImpl = function (
            this: unknown,
            input: RequestInfo | URL
        ) {
            if (this !== globalThis) {
                throw new TypeError(
                    "'fetch' called on an object that does not implement interface Window."
                )
            }
            const url = String(input)
            if (url.endsWith('/view')) {
                return Promise.resolve(new Response(JSON.stringify({
                    mode: 'markdown', wikiPath: 'wiki', documents: [],
                    health: { danglingLinks: [], unlinkedDocumentIds: [] },
                })))
            }
            if (url.endsWith('/inquiry')) {
                return Promise.resolve(new Response(JSON.stringify({
                    mode: 'v2-current', graphRevision: 0, indexRevision: 0,
                    cacheStatus: 'current', sources: [], metrics: {
                        candidateCount: 0, inspectedNodeCount: 0,
                        inspectedEdgeCount: 0, selectedNodeCount: 0,
                        selectedTokens: 0, hopCount: 0,
                        auxiliaryModelCalls: 0,
                    },
                })))
            }
            if (url.endsWith('/wiki/save')) {
                return Promise.resolve(new Response(JSON.stringify({
                    document: null, revision: null,
                })))
            }
            return Promise.resolve(new Response('', { status: 404 }))
        } as typeof fetch
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel: vi.fn(async () => ({
                type: 'success' as const,
                result: JSON.stringify({
                    title: '변화 없음',
                    establishedEvents: [],
                    stateChanges: [],
                    characterKnowledge: [],
                    persistentFacts: [],
                    openContinuity: [],
                    canonicalUpdateCandidates: [],
                }),
            })),
            fetchImpl,
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })

        await expect(analysis.run({
            characterId: 'character',
            chatId: 'chat',
            messages: [{ messageId: 'm1', role: 'assistant', content: 'Quiet.' }],
        })).resolves.toEqual({})
    })

    test('reads the wiki catalog each turn and refetches only changed pages', async () => {
        const page = (id: string, contentHash: string) => ({
            id, type: 'character', status: 'active', title: id, aliases: [], relativePath: `characters/${id}.md`,
            sourceMessageIds: [], updated: '2026-10-26T00:00:00.000Z', links: [], contextMode: 'auto', contentHash,
        })
        let hashes = { alice: 'a1', bob: 'b1' }
        const bodyRequests: string[][] = []
        const fetchImpl = vi.fn(async (input, init) => {
            const url = String(input)
            if (url.endsWith('/catalog')) {
                return new Response(JSON.stringify({ mode: 'markdown', wikiPath: 'wiki',
                    health: { danglingLinks: [], unlinkedDocumentIds: [] },
                    documents: [page('alice', hashes.alice), page('bob', hashes.bob)] }))
            }
            if (url.endsWith('/wiki/documents')) {
                const ids = JSON.parse(String(init?.body)).documentIds as string[]
                bodyRequests.push(ids)
                return new Response(JSON.stringify({ documents: ids.map((id) => ({
                    ...page(id, hashes[id as 'alice' | 'bob']), content: `## ${id}`,
                })) }))
            }
            if (url.endsWith('/inquiry')) {
                return new Response(JSON.stringify({ mode: 'v2-current', graphRevision: 0, indexRevision: 0,
                    cacheStatus: 'current', sources: [], metrics: { candidateCount: 0, inspectedNodeCount: 0,
                        inspectedEdgeCount: 0, selectedNodeCount: 0, selectedTokens: 0, hopCount: 0, auxiliaryModelCalls: 0 } }))
            }
            return new Response(JSON.stringify({ id: 'event-1' }))
        }) as unknown as typeof fetch
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel: vi.fn(async () => ({ type: 'success' as const, result: JSON.stringify({
                schemaVersion: 1, title: '대화', establishedEvents: ['대화했다.'], stateChanges: [], characterKnowledge: [],
                persistentFacts: [], openContinuity: [], canonicalUpdateCandidates: [] }) })),
            fetchImpl, createAuth: async () => 'test-jwt', onError: vi.fn(),
        })
        const turn = (id: string) => analysis.confirm({ characterId: 'character', chatId: 'chat',
            messages: [{ messageId: id, role: 'assistant', content: '대화했다.' }] })

        await turn('assistant-1')
        await turn('assistant-2')
        hashes = { ...hashes, bob: 'b2' }
        await turn('assistant-3')

        expect(bodyRequests).toEqual([['alice', 'bob'], ['bob']])
    })

    test('sends native confirmation as a schema-bound memory draft', async () => {
        const calls: string[] = []
        const onError = vi.fn()
        let submittedSchema = ''
        const requestModel = vi.fn(
            async (request: MemoryAnalysisModelCall) => {
                if (request.schema) submittedSchema = request.schema
                return {
                    type: 'success' as const,
                    result: JSON.stringify({
                        schemaVersion: 1,
                        title: '작은 변화',
                        establishedEvents: [],
                        stateChanges: [],
                        characterKnowledge: [],
                        persistentFacts: ['지속되는 작은 변화가 있다.'],
                        openContinuity: [],
                        canonicalUpdateCandidates: [],
                    }),
                }
            }
        )
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: vi.fn(async (input) => {
                const url = String(input)
                calls.push(url)
                if (url.endsWith('/inquiry')) {
                    return new Response(JSON.stringify({
                        mode: 'bounded-v1-fallback',
                        graphRevision: 0,
                        indexRevision: 0,
                        cacheStatus: 'missing-or-stale',
                        sources: [],
                        entityCandidates: [],
                        metrics: {
                            candidateCount: 0,
                            inspectedNodeCount: 0,
                            inspectedEdgeCount: 0,
                            selectedNodeCount: 0,
                            selectedTokens: 0,
                            hopCount: 0,
                            auxiliaryModelCalls: 0,
                        },
                    }))
                }
                if (url.endsWith('/view')) {
                    return new Response(JSON.stringify({
                        mode: 'markdown',
                        wikiPath: 'C:\\wiki',
                        health: {
                            danglingLinks: [],
                            unlinkedDocumentIds: [],
                        },
                        documents: [],
                    }))
                }
                return new Response(JSON.stringify({
                    facts: [],
                    events: [],
                    appliedOperationIds: [],
                }))
            }),
            createAuth: async () => 'test-jwt',
            onError,
        })

        await expect(analysis.run({
            characterId: 'character',
            chatId: 'chat',
            messages: [{
                messageId: 'message-1',
                role: 'assistant',
                content: 'Nothing changed.',
            }],
        })).resolves.toMatchObject({
            canonicalReceipt: {
                sourceMessageIds: ['message-1'],
                eventIds: [],
                changes: [],
                warnings: [],
            },
        })
        // This mock has no catalog route, so the client falls back to the full view.
        expect(calls).toEqual([
            '/api/risubard/memory/catalog',
            '/api/risubard/memory/view',
            '/api/risubard/memory/inquiry',
            '/api/risubard/memory/wiki/save',
        ])
        expect(JSON.parse(submittedSchema)).toMatchObject({
            type: 'object',
            additionalProperties: false,
            required: expect.arrayContaining([
                'establishedEvents',
                'stateChanges',
                'characterKnowledge',
            ]),
        })
        expect(onError).not.toHaveBeenCalled()
    })

    test.each([
        { result: '분석 결과를 만들지 못했습니다.' },
        { result: JSON.stringify({ schemaVersion: 1, title: '변화 없음', establishedEvents: [], stateChanges: [], characterKnowledge: [], persistentFacts: [], openContinuity: [], canonicalUpdateCandidates: [] }), finishReason: 'length' },
        { result: '<think>unfinished reasoning', finishReason: 'stop' },
        { result: 'not JSON', repeat: true, expectedAttempts: 3 },
        { result: '', finishReason: 'SAFETY', expectedAttempts: 1 },
        { result: 'not JSON', noRetry: true, expectedAttempts: 1 },
        { result: 'not JSON', toolExecuted: true, expectedAttempts: 1 },
    ])('bounds structured-output recovery without replaying writes: %j', async (firstResponse) => {
        const requestModel = vi.fn(async (
            request: MemoryAnalysisModelCall
        ) => ({
            type: 'success' as const,
            noRetry: firstResponse.noRetry,
            toolExecuted: firstResponse.toolExecuted,
            finishReason: requestModel.mock.calls.length === 1 ? firstResponse.finishReason : 'stop',
            result: requestModel.mock.calls.length === 1 || firstResponse.repeat
                ? firstResponse.result
                : JSON.stringify({
                    schemaVersion: 1,
                    title: '변화 없음',
                    establishedEvents: [],
                    stateChanges: [],
                    characterKnowledge: [],
                    persistentFacts: [],
                    openContinuity: [],
                    canonicalUpdateCandidates: [],
                }),
        }))
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: vi.fn(async (input) => {
                const url = String(input)
                if (url.endsWith('/view')) {
                    return new Response(JSON.stringify({
                        mode: 'markdown',
                        wikiPath: 'C:\\wiki',
                        health: {
                            danglingLinks: [],
                            unlinkedDocumentIds: [],
                        },
                        documents: [],
                    }))
                }
                if (url.endsWith('/inquiry')) {
                    return new Response(JSON.stringify({
                        mode: 'bounded-v1-fallback',
                        graphRevision: 0,
                        indexRevision: 0,
                        cacheStatus: 'missing-or-stale',
                        sources: [],
                        entityCandidates: [],
                        metrics: {
                            candidateCount: 0,
                            inspectedNodeCount: 0,
                            inspectedEdgeCount: 0,
                            selectedNodeCount: 0,
                            selectedTokens: 0,
                            hopCount: 0,
                            auxiliaryModelCalls: 0,
                        },
                    }))
                }
                throw new Error(`Unexpected request: ${url}`)
            }),
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })

        const operation = analysis.run({
            characterId: 'character',
            chatId: 'chat',
            messages: [{
                messageId: 'message-1',
                role: 'assistant',
                content: '아무 변화도 없었다.',
            }],
        })
        if (firstResponse.expectedAttempts) await expect(operation).rejects.toThrow()
        else await expect(operation).resolves.toEqual({})
        expect(requestModel).toHaveBeenCalledTimes(firstResponse.expectedAttempts ?? 2)
        for (const [request] of requestModel.mock.calls) expect(request.extractJson).toBe('')
        if (requestModel.mock.calls.length > 1) {
            expect(requestPromptText(requestModel.mock.calls[1][0])).toContain('previous response')
            // Repair feedback follows the evidence, so the retry keeps the prefix.
            expect(usesTaskBlock(requestModel.mock.calls[0][0])).toBe(true)
            expect(sharedPrefix(requestModel.mock.calls[1][0]))
                .toBe(sharedPrefix(requestModel.mock.calls[0][0]))
        }
    })

    test('does not retry after a prompt-schema fallback returns invalid output', async () => {
        const requestModel = vi.fn(async (request: MemoryAnalysisModelCall) =>
            request.schema
                ? { type: 'fail' as const, result: 'HTTP 400' }
                : { type: 'success' as const, result: 'not JSON' }
        )
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: vi.fn(async (input) => {
                const url = String(input)
                if (url.endsWith('/view')) {
                    return new Response(JSON.stringify({
                        mode: 'markdown', wikiPath: 'wiki', documents: [],
                        health: { danglingLinks: [], unlinkedDocumentIds: [] },
                    }))
                }
                if (url.endsWith('/inquiry')) {
                    return new Response(JSON.stringify({
                        mode: 'v2-current', graphRevision: 0, indexRevision: 0,
                        cacheStatus: 'current', sources: [], metrics: {
                            candidateCount: 0, inspectedNodeCount: 0,
                            inspectedEdgeCount: 0, selectedNodeCount: 0,
                            selectedTokens: 0, hopCount: 0,
                            auxiliaryModelCalls: 0,
                        },
                    }))
                }
                throw new Error(`Unexpected request: ${url}`)
            }) as unknown as typeof fetch,
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })

        await expect(analysis.run({
            characterId: 'character', chatId: 'chat',
            messages: [{
                messageId: 'assistant-1', role: 'assistant',
                content: '아무 변화도 없었다.',
            }],
        })).rejects.toThrow('응답 형식')
        expect(requestModel).toHaveBeenCalledTimes(2)
        expect(requestModel.mock.calls[0][0].schema).toBeTruthy()
        expect(requestModel.mock.calls[1][0].schema).toBeUndefined()
    })

    test('falls back to prompt schema after corrected native output still fails validation', async () => {
        const validDraft = JSON.stringify({
            title: '변화 없음',
            establishedEvents: [],
            stateChanges: [],
            characterKnowledge: [],
            persistentFacts: [],
            openContinuity: [],
            canonicalUpdateCandidates: [],
        })
        const requestModel = vi.fn(async (request: MemoryAnalysisModelCall) => ({
            type: 'success' as const,
            result: request.schema ? '{"title":"incomplete"}' : validDraft,
        }))
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: vi.fn(async (input) => {
                const url = String(input)
                if (url.endsWith('/view')) {
                    return new Response(JSON.stringify({
                        mode: 'markdown', wikiPath: 'wiki', documents: [],
                        health: { danglingLinks: [], unlinkedDocumentIds: [] },
                    }))
                }
                if (url.endsWith('/inquiry')) {
                    return new Response(JSON.stringify({
                        mode: 'v2-current', graphRevision: 0, indexRevision: 0,
                        cacheStatus: 'current', sources: [], metrics: {
                            candidateCount: 0, inspectedNodeCount: 0,
                            inspectedEdgeCount: 0, selectedNodeCount: 0,
                            selectedTokens: 0, hopCount: 0,
                            auxiliaryModelCalls: 0,
                        },
                    }))
                }
                if (url.endsWith('/wiki/save')) {
                    return new Response(JSON.stringify({
                        document: null, revision: null,
                    }))
                }
                throw new Error(`Unexpected request: ${url}`)
            }) as unknown as typeof fetch,
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })

        await expect(analysis.run({
            characterId: 'character', chatId: 'chat',
            messages: [{
                messageId: 'assistant-1', role: 'assistant',
                content: '아무 변화도 없었다.',
            }],
        })).resolves.toEqual({})
        expect(requestModel).toHaveBeenCalledTimes(3)
        expect(requestModel.mock.calls.map(([request]) => Boolean(request.schema)))
            .toEqual([true, true, false])
        expect(requestPromptText(requestModel.mock.calls[2][0]))
            .toContain('canonicalUpdateCandidates')
        // The prompt-schema fallback keeps the native request's prefix.
        expect(requestModel.mock.calls.every(([request]) => usesTaskBlock(request))).toBe(true)
        expect(new Set(requestModel.mock.calls.map(([request]) =>
            sharedPrefix(request))).size).toBe(1)
    })

    test('projects the configured number of assistant turns with their user messages', () => {
        const messages = Array.from({ length: 14 }, (_, index) => ({
            role: index % 2 === 0 ? 'user' : 'char',
            data: `message-${index}`,
            chatId: `id-${index}`,
        }))

        expect(projectRecentMemoryMessages(messages, 2)).toEqual(
            Array.from({ length: 4 }, (_, index) => {
                const sourceIndex = index + 10
                return {
                    messageId: `id-${sourceIndex}`,
                    role: sourceIndex % 2 === 0 ? 'user' : 'assistant',
                    content: `message-${sourceIndex}`,
                }
            })
        )
    })

    test('projects configured windows beyond one hundred without truncating message text', () => {
        const messages = Array.from({ length: 151 }, (_, index) => ({
            role: 'char', chatId: `id-${index}`, data: `message-${index}`,
        }))
        messages[149].data = '원문 '.repeat(45_000)
        const projected = projectRecentMemoryMessages(messages, 150, 'id-149')
        expect(projected).toHaveLength(150)
        expect(projected.at(-1)?.content).toBe(messages[149].data)
        expect(projected.some((message) => message.messageId === 'id-150')).toBe(false)
    })

    test('projects the configured recent raw context only through the confirmed message', () => {
        const messages = [
            { role: 'user', data: 'old', chatId: 'user-0' },
            { role: 'char', data: 'old reply', chatId: 'assistant-0' },
            { role: 'user', data: 'current', chatId: 'user-1' },
            { role: 'char', data: 'confirmed', chatId: 'assistant-1' },
            { role: 'user', data: 'later', chatId: 'user-2' },
        ]

        expect(projectRecentMemoryMessages(
            messages,
            1,
            'assistant-1'
        )).toEqual([
            { messageId: 'user-1', role: 'user', content: 'current' },
            { messageId: 'assistant-1', role: 'assistant', content: 'confirmed' },
        ])
    })

    test('keeps the first message through the configured later turns', () => {
        const firstMessage = {
            messageId: 'first-message',
            role: 'assistant' as const,
            content: 'The tournament begins in one month.',
        }
        const messages = Array.from({ length: 6 }, (_, index) => ({
            role: index % 2 === 0 ? 'user' : 'char',
            data: `message-${index}`,
            chatId: `id-${index}`,
        }))

        expect(projectRecentMemoryMessages(
            messages,
            2,
            'id-3',
            firstMessage,
        )).toEqual([
            firstMessage,
            ...Array.from({ length: 4 }, (_, index) => ({
                messageId: `id-${index}`,
                role: index % 2 === 0 ? 'user' : 'assistant',
                content: `message-${index}`,
            })),
        ])
        expect(projectRecentMemoryMessages(
            messages,
            2,
            'id-5',
            firstMessage,
        )).toEqual(Array.from({ length: 4 }, (_, index) => {
            const sourceIndex = index + 2
            return {
                messageId: `id-${sourceIndex}`,
                role: sourceIndex % 2 === 0 ? 'user' : 'assistant',
                content: `message-${sourceIndex}`,
            }
        }))
    })

    test('counts assistant turns before removing analysis user messages', () => {
        const messages = Array.from({ length: 4 }, (_, index) => [
            { role: 'user', data: `user-${index}`, chatId: `u-${index}` },
            { role: 'char', data: `assistant-${index}`, chatId: `a-${index}` },
        ]).flat()

        expect(projectRecentMemoryMessages(
            messages, 2, undefined, undefined, false
        ).map((message) => message.messageId)).toEqual(['a-2', 'a-3'])
    })

    test('uses the first message as analysis evidence only while it remains in the recent window', async () => {
        const module = await import('./memoryAnalysisClient')
        const project = (
            module as unknown as {
                projectMemoryAnalysisEvidence?: (
                    confirmed: Array<{
                        messageId: string
                        role: 'user' | 'assistant'
                        content: string
                    }>,
                    recent: Array<{
                        messageId: string
                        role: 'user' | 'assistant'
                        content: string
                    }>,
                    firstMessage: {
                        messageId: string
                        role: 'assistant'
                        content: string
                    },
                ) => Array<{
                    messageId: string
                    role: 'user' | 'assistant'
                    content: string
                }>
            }
        ).projectMemoryAnalysisEvidence
        const firstMessage = {
            messageId: 'first-message',
            role: 'assistant' as const,
            content: 'The tournament begins in one month.',
        }
        const confirmed = [
            { messageId: 'user-1', role: 'user' as const, content: 'When?' },
            { messageId: 'assistant-1', role: 'assistant' as const, content: 'Soon.' },
        ]

        expect(project?.(confirmed, [firstMessage, ...confirmed], firstMessage))
            .toEqual([firstMessage, ...confirmed])
        expect(project?.(confirmed, confirmed, firstMessage)).toEqual(confirmed)
    })

    const mockEmptyMarkdownWikiFetch = () => vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/view')) {
            return new Response(JSON.stringify({
                mode: 'markdown', wikiPath: 'wiki', documents: [],
                health: { danglingLinks: [], unlinkedDocumentIds: [] },
            }))
        }
        if (url.endsWith('/inquiry')) {
            return new Response(JSON.stringify({
                mode: 'v2-current', graphRevision: 0, indexRevision: 0,
                cacheStatus: 'current', sources: [], metrics: {
                    candidateCount: 0, inspectedNodeCount: 0,
                    inspectedEdgeCount: 0, selectedNodeCount: 0,
                    selectedTokens: 0, hopCount: 0,
                    auxiliaryModelCalls: 0,
                },
            }))
        }
        if (url.endsWith('/wiki/save')) {
            return new Response(JSON.stringify({ document: null, revision: null }))
        }
        return new Response('', { status: 404 })
    }) as unknown as typeof fetch

    const emptyMemoryDraftResult = JSON.stringify({
        title: '변화 없음',
        establishedEvents: [],
        stateChanges: [],
        characterKnowledge: [],
        persistentFacts: [],
        openContinuity: [],
        canonicalUpdateCandidates: [],
    })

    test('uses the existing memory model slot and authenticated server storage', async () => {
        let submittedModelCall: MemoryAnalysisModelCall | undefined
        const requestModel = vi.fn(async (
            request: MemoryAnalysisModelCall
        ) => {
            submittedModelCall = request
            return {
                type: 'success' as const,
                result: emptyMemoryDraftResult,
            }
        })
        const fetchImpl = mockEmptyMarkdownWikiFetch()
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl,
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })

        await analysis.run({
            characterId: 'character',
            chatId: 'chat',
            messages: [{
                messageId: 'message-1',
                role: 'assistant',
                content: 'The door opened.',
            }],
        })

        expect(requestModel).toHaveBeenCalledWith(
            expect.objectContaining({
                formated: [
                    expect.objectContaining({ role: 'system' }),
                    expect.objectContaining({ role: 'user' }),
                ],
                useStreaming: false,
                noMultiGen: true,
                tools: [],
            }),
            'memory'
        )
        expect(submittedModelCall).not.toHaveProperty('blockPlugins')
        expect(JSON.parse(submittedModelCall?.schema ?? '{}')).toMatchObject({
            type: 'object',
            required: expect.arrayContaining(['establishedEvents', 'canonicalUpdateCandidates']),
        })
        for (const call of (fetchImpl as ReturnType<typeof vi.fn>).mock.calls) {
            expect(call[1]?.headers).toMatchObject({
                'risu-auth': 'test-jwt',
            })
        }
    })

    test('passes an exact one-turn reboot schema to the model provider', async () => {
        const modelCalls: MemoryAnalysisModelCall[] = []
        const requestModel = vi.fn(async (request: MemoryAnalysisModelCall) => {
            modelCalls.push(request)
            return {
                type: 'success' as const,
                result: JSON.stringify({
                    schemaVersion: 1,
                    turns: [{ title: '탈출', establishedEvents: [] }],
                    stateChanges: [],
                    characterKnowledge: [],
                    persistentFacts: [],
                    openContinuity: [],
                    canonicalUpdateCandidates: [],
                }),
            }
        })
        const fetchImpl = vi.fn(async (input, init) => {
            const url = String(input)
            if (url.endsWith('/view')) {
                return new Response(JSON.stringify({
                    mode: 'markdown', wikiPath: 'wiki', documents: [],
                    health: { danglingLinks: [], unlinkedDocumentIds: [] },
                }))
            }
            if (url.endsWith('/inquiry')) {
                return new Response(JSON.stringify({
                    mode: 'v2-current', graphRevision: 0, indexRevision: 0,
                    cacheStatus: 'current', sources: [], metrics: {
                        candidateCount: 0, inspectedNodeCount: 0,
                        inspectedEdgeCount: 0, selectedNodeCount: 0,
                        selectedTokens: 0, hopCount: 0,
                        auxiliaryModelCalls: 0,
                    },
                }))
            }
            if (url.endsWith('/wiki/reboot/begin')) {
                return new Response(JSON.stringify({ canonicalCount: 0 }))
            }
            if (url.endsWith('/wiki/reboot/record')) {
                return new Response(JSON.stringify(
                    JSON.parse(String(init?.body)).receipt
                ))
            }
            throw new Error(`Unexpected request: ${url}`)
        }) as unknown as typeof fetch
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl,
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })

        await analysis.confirm({
            characterId: 'character',
            chatId: 'reboot-job',
            messages: [{
                messageId: 'assistant-1',
                role: 'assistant',
                content: '창고를 나섰다.',
            }],
            rebootTurns: [{
                assistantMessageId: 'assistant-1',
                sourceMessageIds: ['assistant-1'],
            }],
        })

        expect(modelCalls).toHaveLength(1)
        const schema = JSON.parse(modelCalls[0].schema ?? '{}')
        expect(schema.properties.turns).toMatchObject({
            minItems: 1,
            maxItems: 1,
        })
        expect(schema.properties.turns.items.properties)
            .not.toHaveProperty('assistantMessageId')
    })

    test('falls back to the main model only when the memory binding is unset', async () => {
        const modes: string[] = []
        const requestModel = vi.fn(async (
            _request: MemoryAnalysisModelCall,
            mode: 'memory' | 'model'
        ): Promise<MemoryAnalysisModelResponse> => {
            modes.push(mode)
            if (mode === 'memory') {
                return {
                    type: 'fail',
                    result: 'The auxiliary model binding is unset.',
                    bindingFailure: 'sub-unset',
                }
            }
            return {
                type: 'success',
                result: emptyMemoryDraftResult,
            }
        })
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: mockEmptyMarkdownWikiFetch(),
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })

        await analysis.run({
            characterId: 'character',
            chatId: 'chat',
            messages: [{
                messageId: 'message-1',
                role: 'assistant',
                content: 'The first turn establishes a durable fact.',
            }],
        })

        expect(modes).toEqual(['memory', 'model'])
    })

    test('uses the main model directly when RisuBard is configured for it', async () => {
        const modes: string[] = []
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel: async (_request, mode) => {
                modes.push(mode)
                return {
                    type: 'success',
                    result: emptyMemoryDraftResult,
                }
            },
            getModelMode: () => 'model',
            fetchImpl: mockEmptyMarkdownWikiFetch(),
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })

        await analysis.run({
            characterId: 'character',
            chatId: 'chat',
            messages: [{
                messageId: 'message-1',
                role: 'assistant',
                content: 'A durable fact.',
            }],
        })

        expect(modes).toEqual(['model'])
    })

    test('does not retry provider failures and preserves their reason', async () => {
        const requestModel = vi.fn(async () => ({
            type: 'fail' as const,
            result: 'Provider rejected the request.',
        }))
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: mockEmptyMarkdownWikiFetch(),
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })

        await expect(analysis.run({
            characterId: 'character',
            chatId: 'chat',
            messages: [{
                messageId: 'message-1',
                role: 'assistant',
                content: 'The first turn.',
            }],
        })).rejects.toThrow('Provider rejected the request.')
        expect(requestModel).toHaveBeenCalledOnce()
        expect(requestModel).toHaveBeenCalledWith(
            expect.objectContaining({
                realChatId: 'chat',
                logSource: 'memory',
                logPurpose: 'bardwiki-analysis',
            }),
            expect.any(String),
        )
    })

    test('schedule snapshots input and reports failures without rejecting chat', async () => {
        let rejectModel!: (error: unknown) => void
        let submittedPrompt = ''
        const requestModel = vi.fn((
            request: MemoryAnalysisModelCall
        ): Promise<MemoryAnalysisModelResponse> => {
            submittedPrompt = request.formated[1].content
            return new Promise((_, reject) => {
                rejectModel = reject
            })
        })
        const onError = vi.fn()
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: mockEmptyMarkdownWikiFetch(),
            createAuth: async () => 'test-jwt',
            onError,
        })
        const input = {
            characterId: 'character',
            chatId: 'chat',
            messages: [{
                messageId: 'message-1',
                role: 'assistant' as const,
                content: 'Original',
            }],
        }

        expect(analysis.schedule(input)).toBeUndefined()
        input.messages[0].content = 'Mutated'
        await vi.waitFor(() => expect(requestModel).toHaveBeenCalled())
        rejectModel(new Error('provider failed'))
        await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce())
        expect(submittedPrompt).toContain('Original')
        expect(submittedPrompt).not.toContain('Mutated')
    })

    test('announces a completed background write to the matching memory view', async () => {
        const updates = vi.fn()
        window.addEventListener('risubard-memory-updated', updates)
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel: vi.fn(async (request) => ({
                type: 'success',
                result: request.schema?.includes('establishedEvents')
                    ? JSON.stringify({
                        schemaVersion: 1,
                        title: '첫 턴',
                        establishedEvents: ['첫 턴이 확정되었다.'],
                        stateChanges: [],
                        characterKnowledge: [],
                        persistentFacts: [],
                        openContinuity: [],
                        canonicalUpdateCandidates: [],
                    })
                    : 'NONE',
            })),
            fetchImpl: vi.fn(async (input) => {
                if (String(input).endsWith('/inquiry')) {
                    return new Response(JSON.stringify({
                        mode: 'bounded-v1-fallback',
                        graphRevision: 0,
                        indexRevision: 0,
                        cacheStatus: 'missing-or-stale',
                        sources: [],
                        entityCandidates: [],
                        metrics: {
                            candidateCount: 0,
                            inspectedNodeCount: 0,
                            inspectedEdgeCount: 0,
                            selectedNodeCount: 0,
                            selectedTokens: 0,
                            hopCount: 0,
                            auxiliaryModelCalls: 0,
                        },
                    }))
                }
                return new Response(JSON.stringify({ ok: true }))
            }),
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })

        analysis.schedule({
            characterId: 'character',
            chatId: 'chat',
            messages: [{
                messageId: 'message-1',
                role: 'assistant',
                content: 'The first turn.',
            }],
        })

        await vi.waitFor(() => expect(updates).toHaveBeenCalledOnce())
        expect((updates.mock.calls[0][0] as CustomEvent).detail).toEqual({
            characterId: 'character',
            chatId: 'chat',
        })
        window.removeEventListener('risubard-memory-updated', updates)
    })

    test('awaits an explicit confirmation and announces its completed write', async () => {
        const updates = vi.fn()
        window.addEventListener('risubard-memory-updated', updates)
        const requestModel = vi.fn(async (request: MemoryAnalysisModelCall) => ({
            type: 'success',
            result: request.schema?.includes('establishedEvents')
                ? JSON.stringify({
                    schemaVersion: 1,
                    title: '확정된 턴',
                    establishedEvents: ['턴이 확정되었다.'],
                    stateChanges: [],
                    characterKnowledge: [],
                    persistentFacts: [],
                    openContinuity: [],
                    canonicalUpdateCandidates: [],
                })
                : 'NONE',
        }))
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: vi.fn(async (input) => {
                if (String(input).endsWith('/inquiry')) {
                    return new Response(JSON.stringify({
                        mode: 'bounded-v1-fallback',
                        graphRevision: 0,
                        indexRevision: 0,
                        cacheStatus: 'missing-or-stale',
                        sources: [],
                        entityCandidates: [],
                        metrics: {
                            candidateCount: 0,
                            inspectedNodeCount: 0,
                            inspectedEdgeCount: 0,
                            selectedNodeCount: 0,
                            selectedTokens: 0,
                            hopCount: 0,
                            auxiliaryModelCalls: 0,
                        },
                    }))
                }
                return new Response(JSON.stringify({ ok: true }))
            }),
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })
        const confirm = (
            analysis as unknown as {
                confirm?: (input: {
                    characterId: string
                    chatId: string
                    messages: Array<{
                        messageId: string
                        role: 'assistant'
                        content: string
                    }>
                }, signal?: AbortSignal) => Promise<void>
            }
        ).confirm

        expect(confirm).toBeTypeOf('function')
        const controller = new AbortController()
        await confirm?.({
            characterId: 'character',
            chatId: 'chat',
            messages: [{
                messageId: 'message-1',
                role: 'assistant',
                content: 'The accepted turn.',
            }],
        }, controller.signal)
        expect((requestModel.mock.calls[0] as unknown[])[2])
            .toBeInstanceOf(AbortSignal)
        expect(updates).toHaveBeenCalledOnce()
        window.removeEventListener('risubard-memory-updated', updates)
    })

    test('releases an explicit confirmation when a pending wiki read is cancelled', async () => {
        let viewStarted!: () => void
        let viewSignal: AbortSignal | undefined
        const started = new Promise<void>((resolve) => {
            viewStarted = resolve
        })
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel: vi.fn(),
            fetchImpl: vi.fn(async (input, init) => {
                if (String(input).endsWith('/view')) {
                    viewSignal = init?.signal ?? undefined
                    viewStarted()
                    return new Promise<Response>(() => {})
                }
                throw new Error(`Unexpected request: ${String(input)}`)
            }),
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })
        const controller = new AbortController()
        const confirmation = analysis.confirm({
            characterId: 'character',
            chatId: 'chat',
            messages: [{
                messageId: 'message-1',
                role: 'assistant',
                content: 'The accepted turn.',
            }],
        }, controller.signal).then(
            () => 'resolved',
            (error: unknown) => error instanceof Error ? error.name : String(error)
        )

        await started
        controller.abort()

        await expect(Promise.race([
            confirmation,
            new Promise((resolve) => setTimeout(() => resolve('still-pending'), 50)),
        ])).resolves.toBe('AbortError')
        expect(viewSignal?.aborted).toBe(true)
    })

    test('does not start a confirmation with an already cancelled signal', async () => {
        const requestModel = vi.fn()
        const fetchImpl = vi.fn()
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: fetchImpl as unknown as typeof fetch,
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })
        const controller = new AbortController()
        controller.abort()

        await expect(analysis.confirm({
            characterId: 'character',
            chatId: 'chat',
            messages: [{
                messageId: 'message-1',
                role: 'assistant',
                content: 'The accepted turn.',
            }],
        }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
        await Promise.resolve()

        expect(fetchImpl).not.toHaveBeenCalled()
        expect(requestModel).not.toHaveBeenCalled()
    })

    test('keeps a slow wiki confirmation running until it is cancelled', async () => {
        vi.useFakeTimers()
        try {
            let viewStarted!: () => void
            const started = new Promise<void>((resolve) => {
                viewStarted = resolve
            })
            const analysis = createStoredResponseMemoryAnalysis({
                requestModel: vi.fn(),
                fetchImpl: vi.fn(async (input) => {
                    if (String(input).endsWith('/view')) {
                        viewStarted()
                        return new Promise<Response>(() => {})
                    }
                    throw new Error(`Unexpected request: ${String(input)}`)
                }),
                createAuth: async () => 'test-jwt',
                onError: vi.fn(),
            })
            const controller = new AbortController()
            const confirmation = analysis.confirm({
                characterId: 'character',
                chatId: 'chat',
                messages: [{
                    messageId: 'message-1',
                    role: 'assistant',
                    content: 'The accepted turn.',
                }],
            }, controller.signal).then(
                () => 'resolved',
                (error: unknown) => error instanceof Error
                    ? error.name
                    : String(error)
            )

            await started
            await vi.advanceTimersByTimeAsync(60 * 60_000)

            await expect(Promise.race([
                confirmation,
                Promise.resolve('still-pending'),
            ])).resolves.toBe('still-pending')
            controller.abort()
            await expect(confirmation).resolves.toBe('AbortError')
        }
        finally {
            vi.useRealTimers()
        }
    })

    test('cancels a pending wiki inquiry transport', async () => {
        let inquiryStarted!: () => void
        let inquirySignal: AbortSignal | undefined
        const started = new Promise<void>((resolve) => {
            inquiryStarted = resolve
        })
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel: vi.fn(),
            fetchImpl: vi.fn(async (input, init) => {
                const url = String(input)
                if (url.endsWith('/view')) {
                    return new Response(JSON.stringify({
                        mode: 'markdown',
                        wikiPath: 'wiki',
                        documents: [],
                        health: {
                            danglingLinks: [],
                            unlinkedDocumentIds: [],
                        },
                    }))
                }
                if (url.endsWith('/inquiry')) {
                    inquirySignal = init?.signal ?? undefined
                    inquiryStarted()
                    return new Promise<Response>(() => {})
                }
                throw new Error(`Unexpected request: ${url}`)
            }),
            createAuth: async () => 'test-jwt',
            getInquiryTimeoutMs: () => 50,
            onError: vi.fn(),
        })
        const controller = new AbortController()
        const confirmation = analysis.confirm({
            characterId: 'character',
            chatId: 'chat',
            messages: [{
                messageId: 'message-1',
                role: 'assistant',
                content: 'The accepted turn.',
            }],
        }, controller.signal).catch(() => undefined)

        await started
        controller.abort()
        await confirmation

        expect(inquirySignal?.aborted).toBe(true)
    })

    test('cancels a pending wiki event write transport', async () => {
        let saveStarted!: () => void
        let saveSignal: AbortSignal | undefined
        const started = new Promise<void>((resolve) => {
            saveStarted = resolve
        })
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel: vi.fn(async () => ({
                type: 'success' as const,
                result: JSON.stringify({
                    schemaVersion: 1,
                    title: '확정된 턴',
                    establishedEvents: ['턴이 확정되었다.'],
                    stateChanges: [],
                    characterKnowledge: [],
                    persistentFacts: [],
                    openContinuity: [],
                    canonicalUpdateCandidates: [],
                }),
            })),
            fetchImpl: vi.fn(async (input, init) => {
                const url = String(input)
                if (url.endsWith('/view')) {
                    return new Response(JSON.stringify({
                        mode: 'markdown',
                        wikiPath: 'wiki',
                        documents: [],
                        health: {
                            danglingLinks: [],
                            unlinkedDocumentIds: [],
                        },
                    }))
                }
                if (url.endsWith('/inquiry')) {
                    return new Response(JSON.stringify({
                        mode: 'v2-current',
                        graphRevision: 0,
                        indexRevision: 0,
                        cacheStatus: 'current',
                        sources: [],
                        entityCandidates: [],
                        metrics: {
                            candidateCount: 0,
                            inspectedNodeCount: 0,
                            inspectedEdgeCount: 0,
                            selectedNodeCount: 0,
                            selectedTokens: 0,
                            hopCount: 0,
                            auxiliaryModelCalls: 0,
                        },
                    }))
                }
                if (url.endsWith('/wiki/save')) {
                    saveSignal = init?.signal ?? undefined
                    saveStarted()
                    return new Promise<Response>(() => {})
                }
                throw new Error(`Unexpected request: ${url}`)
            }),
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })
        const controller = new AbortController()
        const confirmation = analysis.confirm({
            characterId: 'character',
            chatId: 'chat',
            messages: [{
                messageId: 'message-1',
                role: 'assistant',
                content: 'The accepted turn.',
            }],
        }, controller.signal).catch(() => undefined)

        await started
        controller.abort()
        await confirmation

        expect(saveSignal?.aborted).toBe(true)
    })

    test('cancels a pending canonical wiki write transport', async () => {
        let saveStarted!: () => void
        let saveSignal: AbortSignal | undefined
        const started = new Promise<void>((resolve) => {
            saveStarted = resolve
        })
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel: vi.fn(async (request: MemoryAnalysisModelCall) => ({
                type: 'success' as const,
                result: request.schema?.includes('establishedEvents')
                    ? JSON.stringify({
                        schemaVersion: 1,
                        title: '인물 등록',
                        establishedEvents: ['사만다가 생물학자로 확인되었다.'],
                        stateChanges: [],
                        characterKnowledge: [],
                        persistentFacts: [],
                        openContinuity: [],
                        canonicalUpdateCandidates: [{
                            type: 'character',
                            title: '사만다',
                            reason: '지속되는 역할',
                            action: 'create',
                            targetDocumentId: null,
                            confidence: 0.9,
                        }],
                    })
                    : JSON.stringify({
                        schemaVersion: 1,
                        documents: [{
                            candidateIndex: 0,
                            sections: [{
                                heading: '현재 상태',
                                operation: 'upsert',
                                content: '- 생물학자.',
                            }],
                        }],
                    }),
            })),
            fetchImpl: vi.fn(async (input, init) => {
                const url = String(input)
                if (url.endsWith('/view')) {
                    return new Response(JSON.stringify({
                        mode: 'markdown', wikiPath: 'wiki', documents: [],
                        health: { danglingLinks: [], unlinkedDocumentIds: [] },
                    }))
                }
                if (url.endsWith('/inquiry')) {
                    return new Response(JSON.stringify({
                        mode: 'v2-current', graphRevision: 0, indexRevision: 0,
                        cacheStatus: 'current', sources: [], metrics: {
                            candidateCount: 0, inspectedNodeCount: 0,
                            inspectedEdgeCount: 0, selectedNodeCount: 0,
                            selectedTokens: 0, hopCount: 0,
                            auxiliaryModelCalls: 0,
                        },
                    }))
                }
                if (url.endsWith('/document/save')) {
                    saveSignal = init?.signal ?? undefined
                    saveStarted()
                    return new Promise<Response>(() => {})
                }
                return new Response(JSON.stringify({ id: 'event-1' }))
            }) as unknown as typeof fetch,
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })
        const controller = new AbortController()
        const confirmation = analysis.confirm({
            characterId: 'character', chatId: 'chat',
            messages: [{
                messageId: 'assistant-1', role: 'assistant',
                content: '사만다는 생물학자다.',
            }],
        }, controller.signal).catch(() => undefined)

        await started
        controller.abort()
        await confirmation

        expect(saveSignal?.aborted).toBe(true)
    })

    test('sends required evidence whole and reports a too-small analysis limit on the receipt', async () => {
        const onError = vi.fn()
        const requestModel = vi.fn(async (request: MemoryAnalysisModelCall) => ({
            type: 'success' as const,
            result: request.schema?.includes('establishedEvents')
                ? JSON.stringify({
                    schemaVersion: 1,
                    title: '대규모 정본 후보',
                    establishedEvents: ['여러 지속 정보가 확정되었다.'],
                    stateChanges: [], characterKnowledge: [],
                    persistentFacts: [], openContinuity: [],
                    canonicalUpdateCandidates: Array.from(
                        { length: 8 },
                        (_, index) => ({
                            type: 'character', title: `인물 ${index}`,
                            reason: '가'.repeat(500), action: 'create',
                            targetDocumentId: null, confidence: 0.9,
                        })
                    ),
                })
                : JSON.stringify({ schemaVersion: 1, documents: [] }),
        }))
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: vi.fn(async (input) => {
                const url = String(input)
                if (url.endsWith('/view')) {
                    return new Response(JSON.stringify({
                        mode: 'markdown', wikiPath: 'wiki', documents: [],
                        health: { danglingLinks: [], unlinkedDocumentIds: [] },
                    }))
                }
                if (url.endsWith('/inquiry')) {
                    return new Response(JSON.stringify({
                        mode: 'v2-current', graphRevision: 0, indexRevision: 0,
                        cacheStatus: 'current', sources: [],
                        metrics: {
                            candidateCount: 0, inspectedNodeCount: 0,
                            inspectedEdgeCount: 0, selectedNodeCount: 0,
                            selectedTokens: 0, hopCount: 0,
                            auxiliaryModelCalls: 0,
                        },
                    }))
                }
                return new Response(JSON.stringify({ ok: true }))
            }) as unknown as typeof fetch,
            createAuth: async () => 'test-jwt',
            onError,
        })

        // The client raises any limit to its 3,072 floor; this turn alone is larger.
        const evidence = '여러 인물의 지속 정보가 확정되었다. '.repeat(300)
        const receipt = await analysis.confirm({
            characterId: 'character', chatId: 'chat',
            messages: [{
                messageId: 'assistant-1', role: 'assistant',
                content: evidence,
            }],
            analysisTokenLimit: 2_048,
        })

        expect(requestInputJson(requestModel.mock.calls[0][0]).confirmedMessages[0].content)
            .toBe(evidence)
        expect(receipt?.notes?.some((note) => note.startsWith('분석 상한 초과:'))).toBe(true)
    })

    test('drops whole lore entries before touching evidence and notes it on the receipt', async () => {
        const requestModel = vi.fn(async (_request: MemoryAnalysisModelCall) => ({
            type: 'success' as const,
            result: JSON.stringify({
                schemaVersion: 1, title: '도착', establishedEvents: ['사만다가 도착했다.'],
                stateChanges: [], characterKnowledge: [], persistentFacts: [], openContinuity: [],
                canonicalUpdateCandidates: [],
            }),
        }))
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: vi.fn(async (input) => {
                const url = String(input)
                if (url.endsWith('/view')) {
                    return new Response(JSON.stringify({
                        mode: 'markdown', wikiPath: 'wiki', documents: [],
                        health: { danglingLinks: [], unlinkedDocumentIds: [] },
                    }))
                }
                if (url.endsWith('/inquiry')) {
                    return new Response(JSON.stringify({
                        mode: 'v2-current', graphRevision: 0, indexRevision: 0,
                        cacheStatus: 'current', sources: [], metrics: {
                            candidateCount: 0, inspectedNodeCount: 0, inspectedEdgeCount: 0,
                            selectedNodeCount: 0, selectedTokens: 0, hopCount: 0, auxiliaryModelCalls: 0,
                        },
                    }))
                }
                return new Response(JSON.stringify({ id: 'event-1', title: '도착', retrievalMetadata: {} }))
            }) as unknown as typeof fetch,
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })
        const evidence = '사만다가 북쪽 성문에 도착했다.'
        const loreReference = Array.from({ length: 10 }, (_, index) => ({
            title: `설정 ${index}`, content: `설정 문서 ${index}. `.repeat(60),
        }))

        const receipt = await analysis.confirm({
            characterId: 'character', chatId: 'chat',
            messages: [{ messageId: 'assistant-1', role: 'assistant', content: evidence }],
            analysisTokenLimit: 3_072,
            loreReference,
        })

        const input = requestInputJson(requestModel.mock.calls[0][0])
        expect(input.confirmedMessages[0].content).toBe(evidence)
        const kept = input.settingReference ?? []
        expect(kept.length).toBeLessThan(loreReference.length)
        expect(kept).toEqual(loreReference.slice(0, kept.length))
        expect(receipt?.notes?.[0]).toBe(
            `분석 입력 조정: 분석 토큰 상한에 맞추려고 로어 참고 ${loreReference.length - kept.length}개를 뺐습니다.`)
    })

    test('sends wiki preset user and character blocks after the analysis input in preset order', async () => {
        const requestModel = vi.fn(async (_request: MemoryAnalysisModelCall) => ({
            type: 'success' as const,
            result: JSON.stringify({
                schemaVersion: 1, title: '도착', establishedEvents: ['사만다가 도착했다.'],
                stateChanges: [], characterKnowledge: [], persistentFacts: [], openContinuity: [],
                canonicalUpdateCandidates: [],
            }),
        }))
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: vi.fn(async (input) => {
                const url = String(input)
                if (url.endsWith('/view')) {
                    return new Response(JSON.stringify({
                        mode: 'markdown', wikiPath: 'wiki', documents: [],
                        health: { danglingLinks: [], unlinkedDocumentIds: [] },
                    }))
                }
                if (url.endsWith('/inquiry')) {
                    return new Response(JSON.stringify({
                        mode: 'v2-current', graphRevision: 0, indexRevision: 0,
                        cacheStatus: 'current', sources: [], metrics: {
                            candidateCount: 0, inspectedNodeCount: 0, inspectedEdgeCount: 0,
                            selectedNodeCount: 0, selectedTokens: 0, hopCount: 0, auxiliaryModelCalls: 0,
                        },
                    }))
                }
                return new Response(JSON.stringify({ id: 'event-1', title: '도착', retrievalMetadata: {} }))
            }) as unknown as typeof fetch,
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })
        const checklist = { role: 'assistant' as const, content: '장면 점검을 마쳤습니다.' }
        const stopper = { role: 'user' as const, content: 'OOC: 이제 JSON만 출력하세요.' }

        await analysis.confirm({
            characterId: 'character', chatId: 'chat',
            messages: [{ messageId: 'assistant-1', role: 'assistant', content: '사만다가 도착했다.' }],
            wikiPromptGuide: {
                analysis: '## Guide\nTrack arrivals.',
                canonicalRewrite: '## Guide\nTrack arrivals.',
                analysisMessages: [checklist, stopper],
                canonicalRewriteMessages: [checklist, stopper],
            },
        })

        const formated = requestModel.mock.calls[0][0].formated
        expect(formated.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user'])
        expect(requestInputJson(requestModel.mock.calls[0][0]).confirmedMessages[0].content).toBe('사만다가 도착했다.')
        expect(formated.slice(2)).toEqual([checklist, stopper])
        expect(formated[0].content).not.toContain('장면 점검을 마쳤습니다.')
    })

    test.each([
        { analysisTokenLimit: 12_000, longEvidence: false },
        { analysisTokenLimit: 12_000, longEvidence: true },
        { analysisTokenLimit: 65_536, longEvidence: true },
        // Dynamic growth past the model output cap, with a timed-out inquiry.
        { analysisTokenLimit: 65_536, longEvidence: true, outputLimit: 16_384, slowInquiry: true },
    ])('fits evidence with $analysisTokenLimit tokens (long: $longEvidence)', async ({ analysisTokenLimit, longEvidence, outputLimit, slowInquiry }: {
        analysisTokenLimit: number, longEvidence: boolean, outputLimit?: number, slowInquiry?: boolean
    }) => {
        const outputTokens = Math.min(analysisTokenLimit, outputLimit ?? Infinity)
        const modelCalls: MemoryAnalysisModelCall[] = []
        const savedTitles: string[] = []
        const requestModel = vi.fn(async (request: MemoryAnalysisModelCall) => {
            modelCalls.push(request)
            if (request.schema?.includes('establishedEvents')) {
                return {
                    type: 'success' as const,
                    result: JSON.stringify({
                        schemaVersion: 1, title: '두 인물',
                        establishedEvents: ['두 인물 정보가 확정되었다.'],
                        stateChanges: [], characterKnowledge: [],
                        persistentFacts: [], openContinuity: [],
                        canonicalUpdateCandidates: ['사만다', '아만다'].map(
                            (title) => ({
                                type: 'character', title,
                                reason: '향후 서사에 지속되는 직책 정보',
                                action: 'create', targetDocumentId: null,
                                confidence: 0.9,
                            })
                        ),
                    }),
                }
            }
            return {
                type: 'success' as const,
                result: JSON.stringify({
                    schemaVersion: 1,
                    documents: requestDataJson(request).targets.map(
                        ({ candidateIndex, target }) => ({
                            candidateIndex,
                            sections: [{
                                heading: '현재 상태', operation: 'upsert',
                                content: `- ${target.title}의 지속 정보.`,
                            }],
                        })
                    ),
                }),
            }
        })
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: vi.fn(async (input, init) => {
                const url = String(input)
                if (url.endsWith('/view')) {
                    return new Response(JSON.stringify({
                        mode: 'markdown', wikiPath: 'wiki', documents: [],
                        health: { danglingLinks: [], unlinkedDocumentIds: [] },
                    }))
                }
                if (url.endsWith('/inquiry')) {
                    if (slowInquiry) {
                        throw new DOMException('RisuBard narrative inquiry timed out after 120000 ms', 'AbortError')
                    }
                    return new Response(JSON.stringify({
                        mode: 'v2-current', graphRevision: 0, indexRevision: 0,
                        cacheStatus: 'current', sources: [], metrics: {
                            candidateCount: 0, inspectedNodeCount: 0,
                            inspectedEdgeCount: 0, selectedNodeCount: 0,
                            selectedTokens: 0, hopCount: 0,
                            auxiliaryModelCalls: 0,
                        },
                    }))
                }
                if (url.endsWith('/document/save')) {
                    const body = JSON.parse(String(init?.body))
                    savedTitles.push(body.title)
                    return new Response(JSON.stringify({
                        id: `character.${body.title}`, type: 'character',
                        status: 'active', title: body.title,
                        relativePath: `characters/${body.title}.md`,
                        sourceMessageIds: ['assistant-1'],
                        updated: '2026-08-13T00:00:00.000Z',
                        content: body.markdown, links: [], contextMode: 'auto',
                        contentHash: `hash-${body.title}`,
                        reviewStatus: 'reviewed',
                    }))
                }
                return new Response(JSON.stringify({ id: 'event-1' }))
            }) as unknown as typeof fetch,
            createAuth: async () => 'test-jwt',
            ...(outputLimit ? { getAnalysisOutputTokenLimit: () => outputLimit } : {}),
            onError: vi.fn(),
        })

        await analysis.confirm({
            characterId: 'character', chatId: 'chat',
            messages: [{
                messageId: 'assistant-1', role: 'assistant',
                content: (longEvidence ? '확정된 사건 원문이다. '.repeat(7_000) : '')
                    + '사만다는 생물학자이고 아만다는 감사관이다.',
            }],
            analysisTokenLimit,
        })

        // Long evidence can split the rewrite into one request per target.
        expect(modelCalls).toHaveLength(longEvidence ? 3 : 2)
        expect(modelCalls[1].schema).toContain('candidateIndex')
        expect(modelCalls[1].schema).toContain('sections')
        expect(modelCalls[1].schema).not.toContain('markdown')
        for (const call of modelCalls.filter((item) =>
            item.logPurpose === 'bardwiki-canonical-update'
        )) {
            const targetCount = requestDataJson(call).targets.length
            const schema = JSON.parse(call.schema ?? '{}')
            expect(schema.properties.documents).toMatchObject({
                minItems: targetCount,
                maxItems: targetCount,
            })
            expect(schema.properties.documents.items.properties
                .candidateIndex.maximum).toBe(targetCount - 1)
        }
        expect(modelCalls[0].logPurpose).toBe('bardwiki-analysis')
        expect(modelCalls[1].logPurpose).toBe('bardwiki-canonical-update')
        expect(modelCalls[0].maxTokens).toBe(outputTokens)
        expect(modelCalls[1].maxTokens).toBe(outputTokens)
        const evidence = (longEvidence ? '확정된 사건 원문이다. '.repeat(7_000) : '')
            + '사만다는 생물학자이고 아만다는 감사관이다.'
        const tokenizer = get_encoding('cl100k_base')
        try {
            for (const call of modelCalls) {
                // Confirmed evidence is never shortened; only an oversized turn may exceed the limit.
                expect(requestInputJson(call).confirmedMessages[0].content).toBe(evidence)
                if (!longEvidence) {
                    expect(tokenizer.encode(call.formated.map((message) => message.content).join('\n')).length)
                        .toBeLessThanOrEqual(analysisTokenLimit)
                }
                if (call.logPurpose === 'bardwiki-canonical-update') {
                    expect(call.maxTokens).toBe(outputTokens)
                }
            }
        }
        finally { tokenizer.free() }
        expect(modelCalls[1].formated[1].content).toContain('confirmedMessages')
        expect(savedTitles).toEqual(['사만다', '아만다'])
        // Writer and canonical calls of one turn send the same evidence after
        // their own task's system message; only the trailing instructions and data differ.
        // Evidence is never shortened here, so this holds for long turns too.
        expect(new Set(modelCalls.map(sharedEvidence)).size).toBe(1)
        if (modelCalls.every(usesTaskBlock)) {
            expect(modelCalls[0].formated[0].content).not.toBe(modelCalls[1].formated[0].content)
        }
        expect(modelCalls[0].formated[1].content)
            .not.toBe(modelCalls[1].formated[1].content)
    })

    test('keeps the classic layout for requests without confirmedMessages', () => {
        expect(buildMemoryAnalysisMessages('instructions', '{"messages":[]}'))
            .toEqual([
                { role: 'system', content: 'instructions' },
                { role: 'user', content: '{"messages":[]}' },
            ])
        expect(buildMemoryAnalysisMessages('instructions', 'plain text'))
            .toEqual([
                { role: 'system', content: 'instructions' },
                { role: 'user', content: 'plain text' },
            ])
    })

    test('moves confirmedMessages ahead of per-request text without losing data', () => {
        const confirmedMessages = [
            { messageId: 'm1', role: 'user', content: '문을 연다.' },
            { messageId: 'm2', role: 'assistant', content: '문이 열렸다.' },
        ]
        const input = JSON.stringify({
            existingNotes: [{ id: 'n1' }], confirmedMessages, completeCanonicalDocuments: [],
        })
        const [system, user] = buildMemoryAnalysisMessages('TASK RULES', input)
        expect(system).toEqual({ role: 'system', content: BARDWIKI_SHARED_SYSTEM })
        // The structured-output fallback recognises this layout by its opening.
        expect(user.content.startsWith(SHARED_EVIDENCE_USER_PREFIX)).toBe(true)
        expect(user.role).toBe('user')
        expect(user.content).toBe([
            '<confirmedMessages>', JSON.stringify(confirmedMessages), '</confirmedMessages>', '',
            '<request_instructions>', 'TASK RULES', '</request_instructions>', '',
            '<request_data>',
            JSON.stringify({ existingNotes: [{ id: 'n1' }], completeCanonicalDocuments: [] }),
            '</request_data>',
        ].join('\n'))
        const other = buildMemoryAnalysisMessages('OTHER RULES', JSON.stringify({
            targets: [], confirmedMessages,
        }))
        expect(other[0]).toEqual(system)
        const evidenceEnd = user.content.indexOf('<request_instructions>')
        expect(other[1].content.slice(0, evidenceEnd))
            .toBe(user.content.slice(0, evidenceEnd))
    })

    const requestInputOf = (call: MemoryAnalysisModelCall) => {
        const evidence = /^<confirmedMessages>\n([\s\S]*?)\n<\/confirmedMessages>\n/.exec(call.formated[1].content)!
        return { ...requestDataJson(call), confirmedMessages: JSON.parse(evidence[1]) }
    }
    const requestInstructions = (call: MemoryAnalysisModelCall) =>
        /\n<request_instructions>\n([\s\S]*?)\n<\/request_instructions>\n/.exec(call.formated[1].content)![1]
    function taskBlockAnalysis(candidates: string[]) {
        const modelCalls: MemoryAnalysisModelCall[] = []
        const requestModel = vi.fn(async (request: MemoryAnalysisModelCall) => {
            modelCalls.push(request)
            if (request.logPurpose === 'bardwiki-analysis') {
                return {
                    type: 'success' as const,
                    result: JSON.stringify({
                        schemaVersion: 1, title: '도착', establishedEvents: ['두 사람이 도착했다.'],
                        stateChanges: [], characterKnowledge: [], persistentFacts: [], openContinuity: [],
                        canonicalUpdateCandidates: candidates.map((title) => ({
                            type: 'character', title, reason: '지속 정보', action: 'create',
                            targetDocumentId: null, confidence: 0.9,
                        })),
                    }),
                }
            }
            return {
                type: 'success' as const,
                result: JSON.stringify({
                    schemaVersion: 1,
                    documents: requestDataJson(request).targets.map(
                        ({ candidateIndex, target }: { candidateIndex: number, target: { title: string } }) => ({
                            candidateIndex,
                            sections: [{ heading: '현재 상태', operation: 'upsert', content: `- ${target.title}의 정보.` }],
                        })
                    ),
                }),
            }
        })
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: vi.fn(async (input, init) => {
                const url = String(input)
                if (url.endsWith('/view')) {
                    return new Response(JSON.stringify({
                        mode: 'markdown', wikiPath: 'wiki', documents: [],
                        health: { danglingLinks: [], unlinkedDocumentIds: [] },
                    }))
                }
                if (url.endsWith('/inquiry')) {
                    return new Response(JSON.stringify({
                        mode: 'v2-current', graphRevision: 0, indexRevision: 0,
                        cacheStatus: 'current', sources: [], metrics: {
                            candidateCount: 0, inspectedNodeCount: 0, inspectedEdgeCount: 0,
                            selectedNodeCount: 0, selectedTokens: 0, hopCount: 0, auxiliaryModelCalls: 0,
                        },
                    }))
                }
                if (url.endsWith('/document/save')) {
                    const body = JSON.parse(String(init?.body))
                    return new Response(JSON.stringify({
                        id: `character.${body.title}`, type: 'character', status: 'active', title: body.title,
                        relativePath: `characters/${body.title}.md`, sourceMessageIds: ['assistant-1'],
                        updated: '2026-11-11T00:00:00.000Z', content: body.markdown, links: [],
                        contextMode: 'auto', contentHash: `hash-${body.title}`, reviewStatus: 'reviewed',
                    }))
                }
                return new Response(JSON.stringify({ id: 'event-1', title: '도착', retrievalMetadata: {} }))
            }) as unknown as typeof fetch,
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })
        const confirm = (turn: number, analysisTokenLimit = 65_536, story = '') => analysis.confirm({
            characterId: 'character', chatId: 'chat', analysisTokenLimit,
            messages: [{ messageId: `assistant-${turn}`, role: 'assistant', content: `${turn}번째 턴: 사만다와 아만다가 도착했다.${story}` }],
        })
        return { modelCalls, confirm }
    }
    test('keeps the system message byte-identical across turns and sends only per-request text after the evidence', async () => {
        const { modelCalls, confirm } = taskBlockAnalysis(['사만다', '아만다'])
        await confirm(1)
        const firstTurn = modelCalls.length
        await confirm(2)
        expect(firstTurn).toBe(2)
        expect(modelCalls.map((call) => call.logPurpose)).toEqual([
            'bardwiki-analysis', 'bardwiki-canonical-update', 'bardwiki-analysis', 'bardwiki-canonical-update',
        ])
        // Each task keeps one system message across turns: writer calls 0 and 2,
        // canonical calls 1 and 3. Neither carries the other task's text anywhere.
        const systems = modelCalls.map((call) => call.formated[0].content)
        expect(modelCalls.every(usesTaskBlock)).toBe(true)
        expect(systems[2]).toBe(systems[0])
        expect(systems[3]).toBe(systems[1])
        expect(systems[1]).not.toBe(systems[0])
        expect(systems[0]).toContain('Return exactly one JSON object matching the provided schema.')
        expect(systems[1]).toContain('Return only changed H3 sections for every requested canonical narrative wiki document.')
        expect(requestPromptText(modelCalls[0])).not.toContain('Return only changed H3 sections')
        expect(requestPromptText(modelCalls[1])).not.toContain('Return exactly one JSON object matching the provided schema.')
        expect(modelCalls.some((call) => requestPromptText(call).includes('bardwiki_task'))).toBe(false)
        // Writer and canonical calls of one turn share only the fixed header.
        expect(sharedPrefix(modelCalls[1])).not.toBe(sharedPrefix(modelCalls[0]))
        expect(sharedPrefix(modelCalls[2])).not.toBe(sharedPrefix(modelCalls[0]))
        for (const [index, call] of modelCalls.entries()) {
            const instructions = requestInstructions(call)
            expect(instructions).not.toContain('Task: ')
            expect(instructions).not.toContain('Return only changed H3 sections')
            expect(instructions).not.toContain('Return exactly one JSON object matching the provided schema.')
            expect(requestInputOf(call).confirmedMessages).toEqual([{
                messageId: `assistant-${index < 2 ? 1 : 2}`, role: 'assistant',
                content: `${index < 2 ? 1 : 2}번째 턴: 사만다와 아만다가 도착했다.`,
            }])
        }
    })

    test('sends the previous layout unchanged when the task block would not fit the token limit', async () => {
        const tokenizer = get_encoding('cl100k_base')
        const tokens = (call: MemoryAnalysisModelCall) =>
            tokenizer.encode(call.formated.map((message) => message.content).join('\n')).length
        try {
            // A longer story keeps this request above the smallest allowed limit (3,072).
            const story = ' 성문 앞에는 비가 내렸고 두 사람은 젖은 망토를 털었다.'.repeat(40)
            const roomy = taskBlockAnalysis([])
            await roomy.confirm(1, 65_536, story)
            expect(roomy.modelCalls).toHaveLength(1)
            expect(usesTaskBlock(roomy.modelCalls[0])).toBe(true)
            const needed = tokens(roomy.modelCalls[0])
            expect(needed).toBeGreaterThan(3_072 + 64)
            // The task layout is a few header tokens larger than the previous one, so
            // some limits fit the previous layout and not this one. The largest such
            // limit sends the previous layout with the same data.
            let limit = needed
            let plain: MemoryAnalysisModelCall | undefined
            while (!plain && limit > needed - 64) {
                limit -= 1
                const tight = taskBlockAnalysis([])
                await tight.confirm(1, limit, story)
                if (!usesTaskBlock(tight.modelCalls[0])) plain = tight.modelCalls[0]
            }
            expect(plain).toBeDefined()
            expect(plain!.formated[0].content).toBe(BARDWIKI_SHARED_SYSTEM)
            expect(requestInstructions(plain!)).toContain('Return exactly one JSON object matching the provided schema.')
            // The same data is sent: the larger layout never costs request data.
            expect(requestInputOf(plain!)).toEqual(requestInputOf(roomy.modelCalls[0]))
            expect(tokens(plain!)).toBeLessThanOrEqual(limit)
            const exact = taskBlockAnalysis([])
            await exact.confirm(1, needed + 64, story)
            expect(usesTaskBlock(exact.modelCalls[0])).toBe(true)
            expect(tokens(exact.modelCalls[0])).toBeLessThanOrEqual(needed + 64)
        }
        finally { tokenizer.free() }
    })

    test('applies the task block only to shared-evidence requests and keeps the tail schema fallback', async () => {
        expect(buildMemoryAnalysisMessages('instructions', '{"messages":[]}', 'BLOCK'))
            .toEqual(buildMemoryAnalysisMessages('instructions', '{"messages":[]}'))
        const confirmedMessages = [{ messageId: 'm1', role: 'assistant', content: '문이 열렸다.' }]
        const input = JSON.stringify({ existingNotes: [], confirmedMessages })
        const messages = buildMemoryAnalysisMessages('Per-request instructions.', input, 'BLOCK')
        expect(messages[0]).toEqual({ role: 'system', content: `${BARDWIKI_SHARED_TASK_SYSTEM}\n\nBLOCK` })
        expect(messages[1]).toEqual(buildMemoryAnalysisMessages('Per-request instructions.', input)[1])
        const send = vi.fn()
            .mockRejectedValueOnce(new ModelPresetAdapterError('invalid-request', 'Invalid generation_config.response_schema'))
            .mockResolvedValueOnce('ok')
        await expect(sendWithStructuredOutputFallback({
            messages, responseSchema: { type: 'object', properties: { value: { type: 'string' } } },
        }, send)).resolves.toBe('ok')
        const retried = send.mock.calls[1][0].messages
        expect(retried[0]).toEqual(messages[0])
        expect(retried[1].content.startsWith(`${messages[1].content}\n\nReturn exactly one JSON value`)).toBe(true)
        expect(messages[1].content.endsWith('</request_data>')).toBe(true)
    })
    // Cards such as MGE append a hidden record to every response and strip it from the
    // main request with an editprocess regex; BardWiki evidence leaves it out the same way.
    const hiddenStory = '문이 열렸다.\n사만다와 아만다가 도착했다.'
    const hiddenRecord = `\n<!--MGE_STATE v2\nlore: 사만다\ndata: ${'QUJDRA=='.repeat(400)}\nMGE_STATE-->`
    const firstMessageEvidence = {
        messageId: 'first-message:chat:-1', role: 'assistant' as const, content: '첫 인사.\n<!--카드 첫 메시지 주석-->',
    }
    function hiddenRecordAnalysis(candidates: string[]) {
        const modelCalls: MemoryAnalysisModelCall[] = []
        const fetchCalls: Array<{ url: string, body: string }> = []
        const requestModel = vi.fn(async (request: MemoryAnalysisModelCall) => {
            modelCalls.push(request)
            if (JSON.parse(request.schema ?? '{}').properties?.turns) {
                return {
                    type: 'success' as const,
                    result: JSON.stringify({
                        schemaVersion: 1, turns: [{ title: '도착', establishedEvents: [] }], stateChanges: [],
                        characterKnowledge: [], persistentFacts: [], openContinuity: [], canonicalUpdateCandidates: [],
                    }),
                }
            }
            if (request.logPurpose === 'bardwiki-analysis') {
                return {
                    type: 'success' as const,
                    result: JSON.stringify({
                        schemaVersion: 1, title: '도착', establishedEvents: ['두 사람이 도착했다.'],
                        stateChanges: [], characterKnowledge: [], persistentFacts: [], openContinuity: [],
                        canonicalUpdateCandidates: candidates.map((title) => ({
                            type: 'character', title, reason: '지속 정보', action: 'create',
                            targetDocumentId: null, confidence: 0.9,
                        })),
                    }),
                }
            }
            return {
                type: 'success' as const,
                result: JSON.stringify({
                    schemaVersion: 1,
                    documents: requestDataJson(request).targets.map(
                        ({ candidateIndex, target }: { candidateIndex: number, target: { title: string } }) => ({
                            candidateIndex,
                            sections: [{ heading: '현재 상태', operation: 'upsert', content: `- ${target.title}의 정보.` }],
                        })
                    ),
                }),
            }
        })
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: vi.fn(async (input, init) => {
                const url = String(input)
                fetchCalls.push({ url, body: String(init?.body ?? '') })
                if (url.endsWith('/view')) {
                    return new Response(JSON.stringify({
                        mode: 'markdown', wikiPath: 'wiki', documents: [],
                        health: { danglingLinks: [], unlinkedDocumentIds: [] },
                    }))
                }
                if (url.endsWith('/inquiry')) {
                    return new Response(JSON.stringify({
                        mode: 'v2-current', graphRevision: 0, indexRevision: 0,
                        cacheStatus: 'current', sources: [], metrics: {
                            candidateCount: 0, inspectedNodeCount: 0, inspectedEdgeCount: 0,
                            selectedNodeCount: 0, selectedTokens: 0, hopCount: 0, auxiliaryModelCalls: 0,
                        },
                    }))
                }
                if (url.endsWith('/wiki/reboot/begin')) {
                    return new Response(JSON.stringify({ canonicalCount: 0 }))
                }
                if (url.endsWith('/wiki/reboot/record')) {
                    return new Response(JSON.stringify(JSON.parse(String(init?.body)).receipt))
                }
                if (url.endsWith('/document/save')) {
                    const body = JSON.parse(String(init?.body))
                    return new Response(JSON.stringify({
                        id: `character.${body.title}`, type: 'character', status: 'active', title: body.title,
                        relativePath: `characters/${body.title}.md`, sourceMessageIds: ['a1'],
                        updated: '2026-11-11T00:00:00.000Z', content: body.markdown, links: [],
                        contextMode: 'auto', contentHash: `hash-${body.title}`, reviewStatus: 'reviewed',
                    }))
                }
                return new Response(JSON.stringify({ id: 'event-1', title: '도착', retrievalMetadata: {} }))
            }) as unknown as typeof fetch,
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })
        return { modelCalls, fetchCalls, analysis }
    }

    test('leaves hidden HTML-comment records out of evidence and keeps everything else', () => {
        const plain = { messageId: 'a0', role: 'assistant' as const, content: '숨김 없는 응답.' }
        const user = { messageId: 'u1', role: 'user' as const, content: '문을 연다.' }
        const messages = [
            firstMessageEvidence,
            plain,
            user,
            { messageId: 'a1', role: 'assistant' as const, content: hiddenStory + hiddenRecord },
            { messageId: 'a2', role: 'assistant' as const, content: '앞\r\n<!--MGE_ART x-->\n뒤<!-- 끝나지 않은 기록\n...' },
        ]
        const projected = withoutHiddenComments(messages)
        expect(projected.map(({ messageId, role }) => [messageId, role]))
            .toEqual(messages.map(({ messageId, role }) => [messageId, role]))
        // The first message was already processed by editprocess; text without a comment is the same object.
        expect(projected[0]).toBe(firstMessageEvidence)
        expect(projected[1]).toBe(plain)
        expect(projected[2]).toBe(user)
        expect(projected[3].content).toBe(hiddenStory)
        expect(projected[4].content).toBe('앞\n뒤')
        expect(messages[3].content).toBe(hiddenStory + hiddenRecord)
        expect(withoutHiddenComments(projected)).toEqual(projected)
    })

    test('sends every BardWiki request of a turn the same evidence without hidden records', async () => {
        const { modelCalls, fetchCalls, analysis } = hiddenRecordAnalysis(['사만다'])
        const user = { messageId: 'u1', role: 'user' as const, content: '문을 연다.' }
        const assistant = { messageId: 'a1', role: 'assistant' as const, content: hiddenStory + hiddenRecord }
        const earlier = { messageId: 'a0', role: 'assistant' as const, content: `이전 응답.${hiddenRecord}` }
        const input = {
            characterId: 'character', chatId: 'chat', analysisTokenLimit: 65_536,
            messages: [firstMessageEvidence, user, assistant],
            contextMessages: [firstMessageEvidence, earlier, user, assistant],
        }
        const before = JSON.stringify(input)
        await analysis.confirm(input)
        // The caller's messages, which mirror the stored chat, are not changed.
        expect(JSON.stringify(input)).toBe(before)
        expect(modelCalls.map((call) => call.logPurpose)).toEqual(['bardwiki-analysis', 'bardwiki-canonical-update'])
        for (const call of modelCalls) {
            expect(requestPromptText(call)).not.toContain('MGE_STATE')
            expect(requestInputOf(call).confirmedMessages).toEqual([
                firstMessageEvidence, user, { ...assistant, content: hiddenStory },
            ])
        }
        expect(sharedEvidence(modelCalls[1])).toBe(sharedEvidence(modelCalls[0]))
        // The wiki lookup query is built from the context messages.
        const queries = fetchCalls.filter(({ url }) => url.endsWith('/inquiry'))
            .map(({ body }) => JSON.parse(body).currentInput)
        expect(queries.length).toBeGreaterThan(0)
        for (const query of queries) {
            expect(query.endsWith(hiddenStory)).toBe(true)
            expect(query).toContain('이전 응답.\n문을 연다.')
        }
        expect(fetchCalls.some(({ body }) => body.includes('MGE_STATE'))).toBe(false)
    })

    test('sends reboot batches without hidden records', async () => {
        const { modelCalls, fetchCalls, analysis } = hiddenRecordAnalysis([])
        await analysis.confirm({
            characterId: 'character', chatId: 'reboot-job',
            messages: [
                { messageId: 'u1', role: 'user', content: '문을 연다.' },
                { messageId: 'a1', role: 'assistant', content: hiddenStory + hiddenRecord },
            ],
            rebootTurns: [{ assistantMessageId: 'a1', sourceMessageIds: ['u1', 'a1'] }],
        })
        expect(modelCalls).toHaveLength(1)
        expect(requestPromptText(modelCalls[0])).not.toContain('MGE_STATE')
        expect(requestPromptText(modelCalls[0])).toContain(JSON.stringify(hiddenStory).slice(1, -1))
        expect(fetchCalls.some(({ body }) => body.includes('MGE_STATE'))).toBe(false)
    })

    async function runPerTaskTurn(turn: number, options: { historicalReanalysis?: boolean } = {}) {
        const requests: MemoryAnalysisModelRequest[] = []
        let writerCalls = 0
        let canonicalCalls = 0
        const runner = createMemoryAnalysisRunner({
            markdownWikiService: {
                inquire: vi.fn(async () => ({ graphRevision: 0, sources: [] })),
                loadDocuments: vi.fn(async () => []),
                saveConfirmedTurn: vi.fn(async () => undefined),
                saveCanonicalDocument: vi.fn(async (input) => input),
            } as never,
            onError: vi.fn(),
            analyze: async (request) => {
                requests.push(request)
                if (request.format === 'memory-draft') {
                    // The first answer fails validation: a writer repair retry follows.
                    writerCalls += 1
                    if (writerCalls === 1) return 'not JSON'
                    return JSON.stringify({
                        schemaVersion: 1, title: `Turn ${turn}`, establishedEvents: ['Ann and Ben arrived.'],
                        stateChanges: [], characterKnowledge: [], persistentFacts: [], openContinuity: [],
                        canonicalUpdateCandidates: ['Ann', 'Ben'].map((title) => ({
                            type: 'character', title, reason: 'Arrived.', action: 'create',
                            targetDocumentId: null, confidence: 0.99,
                        })),
                    })
                }
                // The two-target batch and its repair retry fail: a markdown fallback
                // and a one-target batch follow.
                canonicalCalls += 1
                if (canonicalCalls <= 2) return 'not JSON'
                if (request.format === 'markdown') return '### Overview\n\n- Arrived.'
                return JSON.stringify({
                    schemaVersion: 1,
                    documents: JSON.parse(request.input).targets.map((_: unknown, candidateIndex: number) => ({
                        candidateIndex, sections: [{ heading: 'Overview', operation: 'upsert', content: '- Arrived.' }],
                    })),
                })
            },
        })
        await runner.run({
            characterId: 'character', chatId: 'chat', wikiWritingLanguage: 'en',
            messages: [
                { messageId: `user-${turn}`, role: 'user', content: `Turn ${turn}: we reach the gate.` },
                { messageId: `assistant-${turn}`, role: 'assistant', content: `Turn ${turn}: Ann and Ben arrived at the gate.` },
            ],
            wikiPromptGuide: { analysis: '## Tracking\n\nTrack arrivals.', canonicalRewrite: '## Cards\n\nKeep cards short.' },
            ...options,
        })
        // The bytes each request is sent with: the previous single-text layout and the task layout.
        return requests.map((request) => ({
            writer: request.format === 'memory-draft',
            writerRetry: request.sharedInstructions!.instructions.includes('This is a corrected retry.'),
            previous: { formated: buildMemoryAnalysisMessages(request.system, request.input) } as MemoryAnalysisModelCall,
            current: { formated: buildMemoryAnalysisMessages(
                request.sharedInstructions!.instructions, request.input, request.sharedInstructions!.block,
            ) } as MemoryAnalysisModelCall,
        }))
    }

    test('gives each task one system message across turns and keeps the previous request size', async () => {
        const turns = [await runPerTaskTurn(1), await runPerTaskTurn(2)]
        expect(turns[0].map((call) => call.writer)).toEqual([true, true, false, false, false, false])
        const all = turns.flat()
        const systems = (writer: boolean) => new Set(all
            .filter((call) => call.writer === writer)
            .map((call) => call.current.formated[0].content))
        // (a) one system message per task across turns, different between tasks.
        expect(systems(true).size).toBe(1)
        expect(systems(false).size).toBe(1)
        const [writerSystem] = systems(true)
        const [canonicalSystem] = systems(false)
        expect(writerSystem).not.toBe(canonicalSystem)
        expect(all.every((call) => usesTaskBlock(call.current))).toBe(true)
        // (b) within a turn, calls of the same task share system and evidence; the two
        // tasks share only the fixed header.
        for (const turn of turns) {
            for (const writer of [true, false]) {
                expect(new Set(turn.filter((call) => call.writer === writer)
                    .map((call) => sharedPrefix(call.current))).size).toBe(1)
            }
        }
        let common = 0
        while (writerSystem[common] === canonicalSystem[common]) common += 1
        expect(writerSystem.slice(0, common)).toBe(`${BARDWIKI_SHARED_TASK_SYSTEM}\n\n`)
        // (c) conditional pieces travel after the evidence and never change the system.
        const historical = await runPerTaskTurn(3, { historicalReanalysis: true })
        expect(historical.some((call) => requestPromptText(call.current).includes('This is a historical'))).toBe(true)
        for (const call of historical) {
            expect(call.current.formated[0].content).toBe(call.writer ? writerSystem : canonicalSystem)
        }
        // (e) each request is at most a fixed header (and a writer retry note) larger than before.
        const tokenizer = get_encoding('o200k_base')
        try {
            const tokens = (call: MemoryAnalysisModelCall) =>
                tokenizer.encode(call.formated.map((message) => message.content).join('\n')).length
            for (const call of [...all, ...historical]) {
                expect(call.previous.formated[0].content).toBe(BARDWIKI_SHARED_SYSTEM)
                expect(tokens(call.current) - tokens(call.previous)).toBeLessThanOrEqual(call.writerRetry ? 50 : 20)
            }
        }
        finally { tokenizer.free() }
    })

    // The .102 wiki preset tail (assistant self-check + user cue) rides after the shared-evidence user message.
    const presetTail = {
        checklist: { role: 'assistant' as const, content: '장면 점검을 마쳤습니다.' },
        stopper: { role: 'user' as const, content: 'OOC: 이제 JSON만 출력하세요.' },
    }
    const writerDraft = JSON.stringify({
        schemaVersion: 1, title: '도착', establishedEvents: ['사만다가 도착했다.'],
        stateChanges: [], characterKnowledge: [], persistentFacts: [], openContinuity: [],
        canonicalUpdateCandidates: [],
    })
    function tailAnalysis(requestModel: Parameters<typeof createStoredResponseMemoryAnalysis>[0]['requestModel']) {
        return createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: vi.fn(async (input) => {
                const url = String(input)
                if (url.endsWith('/view')) {
                    return new Response(JSON.stringify({
                        mode: 'markdown', wikiPath: 'wiki', documents: [],
                        health: { danglingLinks: [], unlinkedDocumentIds: [] },
                    }))
                }
                if (url.endsWith('/inquiry')) {
                    return new Response(JSON.stringify({
                        mode: 'v2-current', graphRevision: 0, indexRevision: 0,
                        cacheStatus: 'current', sources: [], metrics: {
                            candidateCount: 0, inspectedNodeCount: 0, inspectedEdgeCount: 0,
                            selectedNodeCount: 0, selectedTokens: 0, hopCount: 0, auxiliaryModelCalls: 0,
                        },
                    }))
                }
                return new Response(JSON.stringify({ id: 'event-1', title: '도착', retrievalMetadata: {} }))
            }) as unknown as typeof fetch,
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })
    }
    const tailConfirm = (
        analysis: ReturnType<typeof createStoredResponseMemoryAnalysis>,
        analysisMessages: Array<{ role: 'user' | 'assistant', content: string }>,
        analysisTokenLimit?: number,
    ) => analysis.confirm({
        characterId: 'character', chatId: 'chat',
        ...(analysisTokenLimit ? { analysisTokenLimit } : {}),
        messages: [{ messageId: 'assistant-1', role: 'assistant', content: '사만다가 도착했다.' }],
        wikiPromptGuide: {
            analysis: '## Guide\nTrack arrivals.', canonicalRewrite: '## Guide\nTrack arrivals.',
            analysisMessages, canonicalRewriteMessages: analysisMessages,
        },
    })

    test('keeps the preset tail after the shared evidence through a repair retry and the prompt-schema fallback', async () => {
        const checklist = { ...presetTail.checklist }
        const stopper = { ...presetTail.stopper }
        const requestModel = vi.fn(async (_request: MemoryAnalysisModelCall) => {
            const attempt = requestModel.mock.calls.length
            // 1: invalid JSON (a writer repair follows); 2: the provider refuses the native schema; 3: prompt-schema fallback.
            if (attempt === 1) return { type: 'success' as const, result: 'not JSON' }
            if (attempt === 2) return { type: 'fail' as const, result: 'HTTP 400' }
            return { type: 'success' as const, result: writerDraft }
        })
        await tailConfirm(tailAnalysis(requestModel), [checklist, stopper])
        const calls = requestModel.mock.calls.map(([request]) => request)
        expect(calls).toHaveLength(3)
        expect(calls[1].schema).toBeDefined()
        expect(requestInstructions(calls[1])).toContain('previous response')
        expect(calls[2].schema).toBeUndefined()
        expect(requestInstructions(calls[2])).toContain('Return exactly one JSON value')
        for (const call of calls) {
            // Order, roles and content of the tail survive every layout, once, after the user message.
            expect(call.formated.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user'])
            expect(call.formated.slice(2)).toEqual([checklist, stopper])
            expect(call.formated[2]).not.toBe(checklist)
            expect(requestPromptText(call).split(checklist.content)).toHaveLength(2)
            expect(requestPromptText(call).split(stopper.content)).toHaveLength(2)
            // Prefix and data are the same bytes as the first request.
            expect(usesTaskBlock(call)).toBe(true)
            expect(sharedPrefix(call)).toBe(sharedPrefix(calls[0]))
            expect(requestInputOf(call).confirmedMessages[0].content).toBe('사만다가 도착했다.')
            expect(requestDataJson(call)).toEqual(requestDataJson(calls[0]))
        }
        // The caller's messages are not mutated.
        expect([checklist, stopper]).toEqual([presetTail.checklist, presetTail.stopper])
    })

    test('counts a long preset tail in the input budget and still sends it whole after the untouched evidence', async () => {
        const longTail = { role: 'user' as const, content: '장면 점검 항목: 누가 어디에서 무엇을 했는지 확인했습니다. '.repeat(200) }
        expect(longTail.content.length).toBeLessThanOrEqual(8_000) // 34 chars × 200: a valid guide message (parseWikiPromptGuide caps each at 8,000 chars)
        const run = async (analysisMessages: Array<{ role: 'user' | 'assistant', content: string }>) => {
            const requestModel = vi.fn(async (_request: MemoryAnalysisModelCall) => ({ type: 'success' as const, result: writerDraft }))
            // 3,072 is the client's floor for the limit: this one-line turn fits it, the tail does not.
            const receipt = await tailConfirm(tailAnalysis(requestModel), analysisMessages, 3_072)
            expect(requestModel).toHaveBeenCalledTimes(1)
            return { call: requestModel.mock.calls[0][0], receipt }
        }
        const plain = await run([])
        const tailed = await run([longTail])
        const overLimit = (notes?: readonly string[]) => notes?.find((note) => note.startsWith('분석 상한 초과:'))
        expect(overLimit(plain.receipt?.notes)).toBeUndefined()
        const note = overLimit(tailed.receipt?.notes)
        expect(note).toBeDefined()
        // Evidence is never shortened and the tail is sent whole, in its place.
        expect(tailed.call.formated.slice(2)).toEqual([longTail])
        expect(sharedEvidence(tailed.call)).toBe(sharedEvidence(plain.call))
        expect(requestInputOf(tailed.call).confirmedMessages).toEqual(requestInputOf(plain.call).confirmedMessages)
        const tokenizer = get_encoding('cl100k_base')
        try {
            // The excess is measured on the request the tail belongs to, so it is at least the tail itself.
            const reported = Number(/약 ([\d,]+)토큰/.exec(note!)![1].replace(/,/g, ''))
            expect(reported).toBeGreaterThanOrEqual(tokenizer.encode(longTail.content).length)
            expect(tokenizer.encode(tailed.call.formated.map((message) => message.content).join('\n')).length).toBeGreaterThan(3_072)
        }
        finally { tokenizer.free() }
    })
    test.each([
        'HTTP 400',
        '요청 에러:Provider returned error (Google): {"error":{"code":400}}',
    ])('retries a canonical native-schema failure "%s" with a prompt schema', async (failure) => {
        const modelCalls: MemoryAnalysisModelCall[] = []
        const requestModel = vi.fn(async (request: MemoryAnalysisModelCall) => {
            modelCalls.push(request)
            if (request.logPurpose === 'bardwiki-analysis') {
                return {
                    type: 'success' as const,
                    result: JSON.stringify({
                        schemaVersion: 1,
                        turns: [{
                            title: '인물 등록',
                            establishedEvents: ['사만다가 생물학자로 확인되었다.'],
                        }],
                        stateChanges: [],
                        characterKnowledge: [],
                        persistentFacts: [],
                        openContinuity: [],
                        canonicalUpdateCandidates: [{
                            type: 'character',
                            title: '사만다',
                            reason: '지속되는 역할',
                            action: 'create',
                            targetDocumentId: null,
                            confidence: 0.9,
                        }],
                    }),
                }
            }
            if (request.schema) {
                return { type: 'fail' as const, result: failure }
            }
            return {
                type: 'success' as const,
                result: JSON.stringify({
                    schemaVersion: 1,
                    documents: [{
                        candidateIndex: 0,
                        sections: [{
                            heading: '현재 상태',
                            operation: 'upsert',
                            content: '- 생물학자.',
                        }],
                    }],
                }),
            }
        })
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: vi.fn(async (input, init) => {
                const url = String(input)
                if (url.endsWith('/view')) {
                    return new Response(JSON.stringify({
                        mode: 'markdown', wikiPath: 'wiki', documents: [],
                        health: { danglingLinks: [], unlinkedDocumentIds: [] },
                    }))
                }
                if (url.endsWith('/inquiry')) {
                    return new Response(JSON.stringify({
                        mode: 'v2-current', graphRevision: 0, indexRevision: 0,
                        cacheStatus: 'current', sources: [], metrics: {
                            candidateCount: 0, inspectedNodeCount: 0,
                            inspectedEdgeCount: 0, selectedNodeCount: 0,
                            selectedTokens: 0, hopCount: 0,
                            auxiliaryModelCalls: 0,
                        },
                    }))
                }
                if (url.endsWith('/wiki/reboot/begin')) {
                    return new Response(JSON.stringify({ canonicalCount: 0 }))
                }
                if (url.endsWith('/wiki/reboot/record')) {
                    return new Response(JSON.stringify(
                        JSON.parse(String(init?.body)).receipt
                    ))
                }
                if (url.endsWith('/document/save')) {
                    const body = JSON.parse(String(init?.body))
                    return new Response(JSON.stringify({
                        id: 'character.samantha', type: 'character',
                        status: 'active', title: body.title,
                        relativePath: 'characters/samantha.md',
                        sourceMessageIds: ['assistant-1'],
                        updated: '2026-09-02T00:00:00.000Z',
                        content: body.markdown, links: [], contextMode: 'auto',
                        contentHash: 'hash-samantha', reviewStatus: 'reviewed',
                    }))
                }
                return new Response(JSON.stringify({ id: 'event-1' }))
            }) as unknown as typeof fetch,
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })

        await expect(analysis.confirm({
            characterId: 'character', chatId: 'chat',
            messages: [{
                messageId: 'assistant-1', role: 'assistant',
                content: '사만다는 생물학자다.',
            }],
            rebootTurns: [{
                assistantMessageId: 'assistant-1',
                sourceMessageIds: ['assistant-1'],
            }],
        })).resolves.toMatchObject({
            changes: [{ documentId: 'character.samantha', action: 'create' }],
        })

        expect(modelCalls).toHaveLength(3)
        expect(modelCalls[1].schema).toContain('candidateIndex')
        expect(modelCalls[2].schema).toBeUndefined()
        expect(requestPromptText(modelCalls[2]))
            .toContain('Return exactly one JSON value matching this JSON Schema.')
        expect(requestPromptText(modelCalls[2])).toContain('"documents"')
    })

    test('allows background wiki inquiry to outlive the synchronous chat deadline', async () => {
        const requestModel = vi.fn(async (request) => ({
            type: 'success' as const,
            result: request.schema?.includes('establishedEvents')
                ? JSON.stringify({
                    schemaVersion: 1,
                    title: '느린 조회 뒤 확정된 턴',
                    establishedEvents: ['느린 위키 조회 뒤에도 사건이 확정되었다.'],
                    stateChanges: [],
                    characterKnowledge: [],
                    persistentFacts: [],
                    openContinuity: [],
                    canonicalUpdateCandidates: [],
                })
                : 'NONE',
        }))
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: vi.fn(async (input) => {
                if (String(input).endsWith('/inquiry')) {
                    await new Promise((resolve) => setTimeout(resolve, 200))
                    return new Response(JSON.stringify({
                        mode: 'v2-current',
                        graphRevision: 0,
                        indexRevision: 0,
                        cacheStatus: 'current',
                        sources: [],
                        entityCandidates: [],
                        metrics: {
                            candidateCount: 0,
                            inspectedNodeCount: 0,
                            inspectedEdgeCount: 0,
                            selectedNodeCount: 0,
                            selectedTokens: 0,
                            hopCount: 0,
                            auxiliaryModelCalls: 0,
                        },
                    }))
                }
                return new Response(JSON.stringify({ ok: true }))
            }),
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })

        await expect(analysis.confirm({
            characterId: 'character',
            chatId: 'chat',
            messages: [{
                messageId: 'message-1',
                role: 'assistant',
                content: 'The accepted turn.',
            }],
        })).resolves.toMatchObject({
            sourceMessageIds: ['message-1'],
            changes: [],
        })
        expect(requestModel).toHaveBeenCalledOnce()
    })

    test('does not call the model when no stable message IDs are available', () => {
        const requestModel = vi.fn()
        const analysis = createStoredResponseMemoryAnalysis({
            requestModel,
            fetchImpl: vi.fn(),
            createAuth: async () => 'test-jwt',
            onError: vi.fn(),
        })

        analysis.schedule({
            characterId: 'character',
            chatId: 'chat',
            messages: projectRecentMemoryMessages([
                { role: 'char', data: 'No ID' },
            ]),
        })

        expect(requestModel).not.toHaveBeenCalled()
    })
})
