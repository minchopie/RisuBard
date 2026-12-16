import { test, expect, vi } from 'vitest'
import { mount, unmount, tick } from 'svelte'
import { writable } from 'svelte/store'
const f = vi.hoisted(() => ({ profile: vi.fn(async () => ({ kind: 'pc' })), upload: vi.fn(async () => 'uploaded'), uploadChats: vi.fn(async () => 'uploaded'), scope: vi.fn(async (_scope: string): Promise<any> => ({})), download: vi.fn(async () => 'applied'), coordinator: null as any, status: vi.fn(async () => ({ enabled: true, role: 'authority', lastAppliedAt: Date.parse('2026-10-24T01:23:00Z'), sync: { outbox: { pending: [], published: 1 }, incoming: {} }, vault: { origin: 'generated' } })) }))
vi.mock('./stores.svelte', () => ({ selectedCharID: writable(0), DBState: { db: { characters: [{ name: '표본', chatPage: 0, chats: [{ id: 'chat-id', name: '기존 대화' }] }] } } }))
vi.mock('./globalApi.svelte', () => ({ downloadFile: vi.fn() }))
vi.mock('./alert', () => ({ alertConfirm: vi.fn() }))
vi.mock('./platform', () => ({ isNodeServer: true }))
vi.mock('./transferNas', () => ({ parseNasListing: vi.fn() }))
vi.mock('./transferNative', () => ({ nativeSend: writable(null), playSetAvailable: () => false, androidTransferAvailable: () => false, playNative: vi.fn(), sendNative: vi.fn() }))
vi.mock('./playTransfer', () => ({ transferBusy: writable(false), transferStatus: writable(''), transferQueue: writable([]), refreshTransfers: vi.fn(async () => {}), queueTransferFile: vi.fn(), exportTransfer: vi.fn(), receiveTransfer: vi.fn(), cancelTransfer: vi.fn(), requestRemoteTransfer: vi.fn(), uploadLegacyChat: vi.fn(),
    exportTransferChecked: vi.fn(), sentPackages: vi.fn(async () => []), removeSentPackage: vi.fn(), clearSentPackages: vi.fn(), noteSent: vi.fn(), sentSummary: () => '', suggestLight: () => false,
    playTransferProgress: vi.fn(async () => null), transferProgressView: (_p: unknown, _n: unknown, fallback = '') => ({ label: fallback || '처리 중', percent: null, detail: '', tone: 'running' }) }))
vi.mock('./nasSyncCoordinator', () => ({ coordinatorState: f.coordinator = writable({ lastOutcome: 'empty' }), syncCoordinator: () => ({ uploadNow: f.upload, uploadChatsNow: f.uploadChats, downloadNow: f.download, state: { pendingReview: 2, keptDeletions: 1 } }) }))
vi.mock('./nasSync', () => ({ syncStatus: f.status, setSyncScope: (scope: string) => f.scope(scope), syncNetwork: vi.fn(async () => null), reportSyncNetwork: vi.fn(async () => {}), reportSyncProfile: f.profile,
    syncConflicts: vi.fn(async () => [{ root: 'opaque-root', type: 'chat', title: '표본 · 기존 대화', sameMessages: true, differs: ['wiki'], state: 'diverged', variants: [{ heads: ['h1'], messages: 2, wikiFiles: 3, source: { self: true } }, { heads: ['h2'], messages: 2, wikiFiles: 4, source: {} }] }]),
    syncTrash: vi.fn(async () => []), syncOverview: vi.fn(async () => ({ localIssues: [{ name: '선택한 용사', reason: 'local-persona-edit' }], personas: [{ name: '새 페르소나' }], items: [{ type: 'chat', title: '표본 · 기존 대화', state: 'uploaded', nasAt: Date.parse('2026-10-22T16:05:00Z'), wikiFiles: 3, slots: 1, pages: 2 }, { type: 'module', title: '원격 모듈', state: 'recorded', nasAt: null }], chats: [{ character: '표본', name: '기존 대화', state: 'uploaded', wikiFiles: 3, slots: 1, pages: 2 }] })) }))
// 2026-12-07: the panel also shows 「대화 NAS 백업」 (ChatNasBackup.svelte); its client module is covered by chatBackup(Panel).test.ts.
vi.mock('./transfer-sync/chatBackup', () => ({ listChatBackups: vi.fn(async () => []), chatRestorePoints: vi.fn(async () => []), chatBackupProgress: vi.fn(async () => null), uploadChatBackup: vi.fn(), receiveChatBackup: vi.fn(), revertChatBackup: vi.fn(),
    removeChatBackup: vi.fn(), removeChatRestorePoint: vi.fn(), chatBackupLabel: () => '', chatBackupUploadText: () => '', restorePointLabel: () => '', chatBackupResultText: () => '', chatBackupProgressText: () => null,
    heldChatBackups: vi.fn(async () => []), resumeChatBackup: vi.fn(), setAsideChatBackup: vi.fn(), heldLabel: () => '' }))
import Panel from '../lib/Setting/Pages/TransferPanel.svelte'
import { requestRemoteTransfer, receiveTransfer } from './playTransfer'
import { parseNasListing } from './transferNas'
import { downloadFile } from './globalApi.svelte'
test('shows only usable missing paths and the full count, then removes the list after a successful retry', async () => {
    const status = await f.status()
    const asset = 'assets/' + 'a'.repeat(64) + '.png'
    const inlay = 'inlay/12345678-abcd-4321-8abc-9876543210ab'
    f.status.mockResolvedValueOnce({ ...status, sync: { ...status.sync, profile: { kind: 'pc' } }, missingMedia: {
        count: 3, files: [{ path: asset, owners: [{ name: '합성 모듈' }] }, { path: inlay },
            { path: 'assets/synthetic-setting-value.png' }],
    } } as typeof status)
    const target = document.createElement('div'); document.body.append(target)
    const instance = mount(Panel, { target })
    const settle = async () => { for (let i = 0; i < 20; i++) { await Promise.resolve(); await tick() } }
    try {
        await settle()
        const diagnostic = [...target.querySelectorAll('details')].find(el => el.querySelector('summary')?.textContent === '빠진 그림: 파일 3개')
        expect(diagnostic).toBeDefined()
        expect([...diagnostic!.querySelectorAll('li')].map(el => el.textContent)).toEqual([asset, inlay])
        expect(diagnostic!.textContent).toContain('아래 파일을 쓰는 모듈·캐릭터 등을 그림이 들어 있는 원본 파일에서 다시 가져오세요.')
        expect(diagnostic!.textContent).toContain('전체 파일 중 2개의 이름을 표시해요.')
        expect(diagnostic!.textContent).not.toContain('합성 모듈')
        expect(diagnostic!.textContent).not.toContain('synthetic-setting-value')
        ;[...target.querySelectorAll('button')].find(e => e.textContent === 'NAS에 업로드')!.click()
        await settle()
        expect(target.textContent).not.toContain('빠진 그림')
    } finally { await unmount(instance); target.remove(); f.profile.mockClear(); f.upload.mockClear() }
})

test('direction buttons call separate actions repeatedly, list dates in Korea time and keep existing names, Wiki and collapsed details', async () => {
    const target = document.createElement('div'); document.body.append(target)
    const instance = mount(Panel, { target })
    try {
        for (let i = 0; i < 15; i++) { await Promise.resolve(); await tick() }
        expect(target.querySelector('legend')?.textContent).toBe('내 기기 자동 동기화')
        expect((await import('./nasSync')).syncNetwork).not.toHaveBeenCalled()
        expect(target.textContent).toContain('앱 서버가 시작될 때 한 번만 동기화해요. 실패해도 자동으로 다시 시도하지 않아요.')
        // One-glance headline, this device reported as the PC app, and the choice list collapsed under one card.
        expect(f.profile).toHaveBeenCalledWith({ kind: 'pc' })
        expect(target.querySelector('.sync-headline')?.textContent).toContain('확인이 필요한 항목 1건')
        expect(target.textContent).toContain('기기 간 차이 1건')
        expect([...target.querySelectorAll('summary')].some(s => s.textContent === '하나씩 골라서 맞추기')).toBe(true)
        expect(target.textContent).toContain('이 기기 마지막 적용 완료: 2026. 10. 24. 10:23')
        expect(target.textContent).toContain('페르소나 편집 화면에서'); expect(target.textContent).toContain('선택한 용사'); expect(target.textContent).toContain('새 페르소나'); expect(target.textContent).toContain('표본 · 기존 대화')
        expect(target.textContent).toContain('Wiki·기억 3파일'); expect(target.textContent).toContain('대화 본문은 같아요')
        expect(target.textContent).toContain('다른 기기의 적용 여부는 아직 확인되지 않았어요')
        const id = [...target.querySelectorAll('code')].find(e => e.textContent === 'opaque-root')!;
        expect(id.closest('details')?.open).toBe(false)
        const manual = [...target.querySelectorAll('details')].find(e => e.querySelector('summary')?.textContent?.includes('직접 옮기기'))!;
        expect(manual.open).toBe(false)
        for (const label of ['NAS에 업로드', '이 기기에 다운로드', 'NAS에 업로드', '이 기기에 다운로드']) {
            const button = [...target.querySelectorAll('button')].find(e => e.textContent === label)!;
            expect(button.disabled).toBe(false); button.click()
            for (let j = 0; j < 15; j++) { await Promise.resolve(); await tick() }
        }
        expect(target.textContent).toContain('다운로드: 이 기기에 적용 완료')
        expect(f.upload).toHaveBeenCalledTimes(2); expect(f.download).toHaveBeenCalledTimes(2)
        f.download.mockResolvedValueOnce('applied-pending')
        ;[...target.querySelectorAll('button')].find(e => e.textContent === '이 기기에 다운로드')!.click()
        for (let j = 0; j < 15; j++) { await Promise.resolve(); await tick() }
        expect(target.textContent).toContain('다운로드: 일부 적용 완료 · 차이 확인 2건 · 삭제 보류 1건')

        expect(target.textContent).toContain('2026. 10. 23. 01:05'); expect(target.textContent).toContain('원격 모듈'); expect(target.textContent).toContain('날짜 기록 없음')
        const timeline = target.querySelector<HTMLDetailsElement>('details.sync-timeline')!
        expect(timeline.open).toBe(false); expect(timeline.querySelector('summary')?.textContent).toBe('NAS 최신판 기록 · 최근 2개 시각 · 마지막 2026. 10. 23. 01:05')
        expect([...timeline.querySelectorAll(':scope > .remote-file > strong')].map(e => e.textContent)).toEqual(['2026. 10. 23. 01:05', '날짜 기록 없음'])
        f.coordinator.set({ running: true, direction: 'upload' }); await tick()
        expect([...target.querySelectorAll('button')].filter(e => ['업로드 중…', '이 기기에 다운로드'].includes(e.textContent ?? '')).every(e => e.disabled)).toBe(true)
        f.coordinator.set({ running: false, paused: true }); await tick()
        expect([...target.querySelectorAll('button')].filter(e => ['NAS에 업로드', '이 기기에 다운로드'].includes(e.textContent ?? '')).every(e => e.disabled)).toBe(true)
        expect(target.querySelector('[role="dialog"]')).toBeNull()
    } finally { await unmount(instance); target.remove() }
})

test('NAS app receive requests durable application without a browser download or a second import action', async () => {
    vi.mocked(requestRemoteTransfer).mockImplementation(async (_kind, operation) => operation === 'list' ? { xml: 'fixture', url: 'https://fixture.invalid/' } : {})
    vi.mocked(parseNasListing).mockReturnValue([{ name: 'fixture.risuplay', bytes: 123 }] as any)
    const target = document.createElement('div'); document.body.append(target)
    const instance = mount(Panel, { target })
    const settle = async () => { for (let i = 0; i < 20; i++) { await Promise.resolve(); await tick() } }
    const click = async (label: string) => { const button = [...target.querySelectorAll('button')].find(e => e.textContent === label); expect(button, `${label}: ${[...target.querySelectorAll('button')].map(e => e.textContent).join(' / ')}`).toBeDefined(); button!.click(); await settle() }
    try {
        await settle()
        await click('NAS 연결 설정')
        await click('저장된 파일 목록'); await click('앱으로 받기')
        expect(requestRemoteTransfer).toHaveBeenCalledWith('nas', 'download', { name: 'fixture.risuplay', bytes: 123, applyRequested: true })
        expect(target.textContent).toContain('다운로드 폴더에는 저장하지 않아요')
        expect(downloadFile).not.toHaveBeenCalled(); expect(receiveTransfer).not.toHaveBeenCalled()
    } finally { await unmount(instance); target.remove() }
})

// 0.9.103-ver4: the send package list opens on demand, and deleting one or all asks first.
test('send packages: listed when opened; one or all are deleted only after the confirmation', async () => {
    const { sentPackages, removeSentPackage, clearSentPackages } = await import('./playTransfer')
    const { alertConfirm } = await import('./alert')
    ;(sentPackages as any).mockResolvedValue([{ id: 'p1', name: '표본.risuplay', state: 'ready', hasFile: true, diskBytes: 424_000_000, createdAt: 1 }])
    ;(clearSentPackages as any).mockResolvedValue({ removed: 1, bytes: 424_000_000 })
    const target = document.createElement('div'); document.body.append(target)
    const instance = mount(Panel, { target })
    const settle = async () => { for (let i = 0; i < 20; i++) { await Promise.resolve(); await tick() } }
    try {
        await settle()
        const list = target.querySelector('details.sent-packages') as HTMLDetailsElement
        expect(list).not.toBeNull(); expect(sentPackages).not.toHaveBeenCalled()
        list.open = true; list.dispatchEvent(new Event('toggle')); await settle()
        expect(list.textContent).toContain('표본.risuplay'); expect(list.querySelector('summary')?.textContent).toContain('1개 · 424 MB')
        const button = (text: string) => [...list.querySelectorAll('button')].find(e => e.textContent === text)!
        ;(alertConfirm as any).mockResolvedValueOnce(false)
        button('지우기').click(); await settle()
        expect(removeSentPackage).not.toHaveBeenCalled()
        ;(alertConfirm as any).mockResolvedValueOnce(true)
        button('지우기').click(); await settle()
        expect(removeSentPackage).toHaveBeenCalledWith('p1')
        ;(alertConfirm as any).mockResolvedValueOnce(true)
        button('모두 지우기').click(); await settle()
        expect(clearSentPackages).toHaveBeenCalledTimes(1); expect(clearSentPackages).toHaveBeenCalledWith(['p1']) // exactly the ones the question listed (list read again first)
    } finally { await unmount(instance); target.remove() }
})

test('2026-11-27: 「채팅만 NAS에 업로드」 runs only the chats-only upload; a refused scope change says why and the list shows the scope that is really set; a chats-scope device has no extra button', async () => {
    f.coordinator.set({ lastOutcome: 'empty' }) // not paused (an earlier test paused it)
    const target = document.createElement('div'); document.body.append(target)
    const instance = mount(Panel, { target })
    const settle = async () => { for (let i = 0; i < 20; i++) { await Promise.resolve(); await tick() } }
    try {
        await settle()
        f.upload.mockClear(); f.uploadChats.mockClear()
        ;[...target.querySelectorAll('button')].find(e => e.textContent === '채팅만 NAS에 업로드')!.click()
        await settle()
        expect(f.uploadChats).toHaveBeenCalledTimes(1); expect(f.upload).not.toHaveBeenCalled()
        expect(target.textContent).toContain('채팅만 업로드: NAS 업로드 완료')
        // The server refuses the switch (an apply is still pending): the reason is shown and the list goes back to 전체.
        f.scope.mockRejectedValueOnce(new Error('진행 중인 동기화 적용이 끝난 뒤 설정해 주세요.'))
        const select = [...target.querySelectorAll('select')].find(s => [...s.options].some(o => o.value === 'chats'))!
        select.value = 'chats'; select.dispatchEvent(new Event('change', { bubbles: true }))
        await settle()
        expect(f.scope).toHaveBeenCalledWith('chats')
        expect(select.value).toBe('all')
        expect(target.textContent).toContain('동기화 범위를 바꾸지 못했어요')
        expect(target.textContent).toContain('진행 중인 동기화 적용이 끝난 뒤 설정해 주세요.')
        // The switch itself succeeded but the refresh after it failed: the list and the message say it changed.
        const status = await f.status()
        f.scope.mockResolvedValueOnce({ ...status, syncScope: 'chats' }); f.status.mockRejectedValueOnce(new Error('상태 읽기 실패'))
        select.value = 'chats'; select.dispatchEvent(new Event('change', { bubbles: true }))
        await settle()
        expect(select.value).toBe('chats')
        expect(target.textContent).toContain('동기화 범위: 채팅만으로 바꿨어요.')
    } finally { await unmount(instance); target.remove(); f.profile.mockClear() }
    const status = await f.status()
    f.status.mockResolvedValue({ ...status, syncScope: 'chats' } as typeof status)
    const other = document.createElement('div'); document.body.append(other)
    const second = mount(Panel, { target: other })
    try {
        for (let i = 0; i < 20; i++) { await Promise.resolve(); await tick() }
        expect([...other.querySelectorAll('button')].some(e => e.textContent === 'NAS에 업로드')).toBe(true)
        expect([...other.querySelectorAll('button')].some(e => e.textContent === '채팅만 NAS에 업로드')).toBe(false)
    } finally { await unmount(second); other.remove(); f.status.mockResolvedValue(status); f.profile.mockClear() }
})

test('2026-12-07: the backup screen panel shows 「대화 NAS 백업」 after the automatic sync, with its one upload button', async () => {
    const target = document.createElement('div'); document.body.append(target)
    const instance = mount(Panel, { target })
    try {
        for (let i = 0; i < 15; i++) { await Promise.resolve(); await tick() }
        const legends = [...target.querySelectorAll('legend')].map(l => l.textContent)
        expect(legends.indexOf('대화 NAS 백업')).toBeGreaterThan(legends.indexOf('내 기기 자동 동기화'))
        expect([...target.querySelectorAll('button')].filter(e => e.textContent?.trim() === '대화 NAS에 올리기')).toHaveLength(1)
        const { listChatBackups } = await import('./transfer-sync/chatBackup')
        expect(listChatBackups).not.toHaveBeenCalled()
        expect(target.textContent).not.toContain('NAS에 대화 백업이 아직 없어요.')
        const refresh = [...target.querySelectorAll('button')].find(e => e.textContent?.trim() === '목록 새로 고침')!
        refresh.click()
        for (let i = 0; i < 15; i++) { await Promise.resolve(); await tick() }
        expect(listChatBackups).toHaveBeenCalledTimes(1)
        expect(target.textContent).toContain('NAS에 대화 백업이 아직 없어요.')
    } finally { await unmount(instance); target.remove(); f.profile.mockClear() }
})
