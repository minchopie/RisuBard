// RisuBard 2026-12-07 「대화 NAS 백업」 panel (src/lib/Setting/Pages/ChatNasBackup.svelte), mounted with its client module mocked.
import { test, expect, vi } from 'vitest'
import { mount, unmount, tick } from 'svelte'
const f = vi.hoisted(() => ({ list: vi.fn(), points: vi.fn(), upload: vi.fn(), receive: vi.fn(), revert: vi.fn(), remove: vi.fn(), removePoint: vi.fn(), confirm: vi.fn(), held: vi.fn(async () => [] as any[]), resume: vi.fn(), setAside: vi.fn() }))
vi.mock('./stores.svelte', async () => ({ isTouchDevice: (await import('svelte/store')).writable(false), DBState: { db: { characters: [{ chaId: 'A', name: '카드 A', chats: [] }, { chaId: 'L', name: '카드 C', chats: [] }] } } }))
vi.mock('./alert', () => ({ alertConfirm: (...args: any[]) => f.confirm(...args) }))
vi.mock('./transfer-sync/chatBackup', () => ({
    listChatBackups: () => f.list(), chatRestorePoints: () => f.points(), uploadChatBackup: () => f.upload(), receiveChatBackup: (...a: any[]) => f.receive(...a), revertChatBackup: (...a: any[]) => f.revert(...a),
    removeChatBackup: (...a: any[]) => f.remove(...a), removeChatRestorePoint: (...a: any[]) => f.removePoint(...a), chatBackupProgress: async () => null,
    chatBackupLabel: (e: any) => e.damaged ? `읽을 수 없는 백업 · ${e.name}` : `${e.device.kind} · 대화 ${e.chatCount}`, restorePointLabel: (p: any) => `받기 전 ${p.id}`,
    chatBackupUploadText: (e: any) => `올렸어요 · ${e.device.kind} · 대화 ${e.chatCount}`,
    chatBackupResultText: (o: any) => `결과 ${o.state}`, chatBackupProgressText: () => null,
    heldChatBackups: () => f.held(), resumeChatBackup: (...a: any[]) => f.resume(...a), setAsideChatBackup: (...a: any[]) => f.setAside(...a), heldLabel: (h: any) => `보류 ${h.transaction}`,
}))
import Panel from '../lib/Setting/Pages/ChatNasBackup.svelte'

const entry = { name: 'n1.risuchats', createdAt: 2, device: { kind: 'tablet', name: '' }, characterCount: 2, chatCount: 3, bytes: 10,
    characters: [{ chaId: 'A', name: '카드 A', chats: 2, messages: 3, match: { target: 'A', by: 'id', candidates: ['A'] } }, { chaId: 'B', name: '카드 B', chats: 1, messages: 1, match: { target: null, by: null, candidates: [] } },
        { chaId: 'C', name: '카드 C', chats: 1, messages: 2, match: { target: 'L', by: 'name', candidates: ['L'] } }] }
const settle = async () => { for (let i = 0; i < 8; i++) { await Promise.resolve(); await tick() } }
const buttons = (root: HTMLElement, text: string) => [...root.querySelectorAll('button')].filter(b => b.textContent?.trim() === text)

test('lists NAS backups with a choice per backup character (ver8: same character / suggested same name / 받지 않음), uploads with one button, receives into the chosen characters after asking, removes and reverts only after asking', async () => {
    f.list.mockResolvedValue([entry, { name: 'bad.risuchats', createdAt: 1, damaged: true }])
    f.points.mockResolvedValue([{ id: 'p1', kind: 'receive', createdAt: 3, state: 'applied', replaced: 1, added: 0, source: null, chats: [] }, { id: 'p0', kind: 'receive', createdAt: 1, state: 'reverted', replaced: 1, added: 0, source: null, chats: [] }])
    const target = document.createElement('div'); document.body.append(target)
    const app = mount(Panel, { target })
    try {
        await settle()
        expect(target.querySelector('legend')?.textContent).toBe('대화 NAS 백업')
        expect(f.list).not.toHaveBeenCalled()
        expect(target.textContent).toContain('받기 전 백업 (이 기기) · 2개')
        buttons(target, '목록 새로 고침')[0].click(); await settle()
        expect(f.list).toHaveBeenCalledTimes(1)
        expect(target.textContent).toContain('tablet · 대화 3')
        expect(target.textContent).toContain('읽을 수 없는 백업 · bad.risuchats')
        const picks = [...target.querySelectorAll('[data-backup-character]')] as HTMLElement[]
        const selects = picks.map(p => p.querySelector('select')!) as HTMLSelectElement[]
        expect(selects.map(s => s.value)).toEqual(['A', '', 'L']) // same chaId / no suggestion (받지 않음) / the only character of that name
        expect([...selects[1].options].map(o => [o.value, o.textContent?.trim()])).toEqual([['', '받지 않음'], ['A', '카드 A'], ['L', '카드 C']])
        expect(picks.map(p => p.querySelector('.hint')?.textContent)).toEqual(['같은 캐릭터', '이 기기에 같은 캐릭터가 없어요. 받을 캐릭터를 고르면 그 캐릭터의 대화로 받아요', '같은 이름의 캐릭터를 골라 뒀어요(카드를 따로 가져와 id가 달라요)'])
        expect((target.querySelector('[data-chat-backup="n1.risuchats"] details') as HTMLDetailsElement).open).toBe(true) // shown when a character is not the same one
        expect(buttons(target, '이 기기로 받기')).toHaveLength(1) // a damaged backup can only be removed
        expect(buttons(target, '되돌리기')).toHaveLength(1) // only an applied restore point that replaced chats

        f.upload.mockResolvedValue({ ...entry, name: 'n2.risuchats' })
        buttons(target, '대화 NAS에 올리기')[0].click(); await settle()
        expect(f.upload).toHaveBeenCalledTimes(1); expect(target.textContent).toContain('올렸어요 · tablet · 대화 3')

        f.confirm.mockResolvedValueOnce(false)
        buttons(target, '이 기기로 받기')[0].click(); await settle()
        expect(f.receive).not.toHaveBeenCalled()
        f.confirm.mockResolvedValue(true); f.receive.mockResolvedValue({ state: 'applied' })
        buttons(target, '이 기기로 받기')[0].click(); await settle()
        expect(f.receive).toHaveBeenLastCalledWith('n1.risuchats', { A: 'A', B: null, C: 'L' }) // the defaults on screen
        expect(target.textContent).toContain('결과 applied')
        expect(f.confirm.mock.calls.at(-1)![0]).toContain('받기 전 백업')
        expect(f.confirm.mock.calls.at(-1)![0]).toContain('다른 캐릭터로 받기: 카드 C → 카드 C'); expect(f.confirm.mock.calls.at(-1)![0]).toContain('받지 않음: 카드 B')

        const pick = async (index: number, value: string) => { selects[index].value = value; selects[index].dispatchEvent(new Event('change', { bubbles: true })); await settle() }
        await pick(0, ''); await pick(2, '')
        buttons(target, '이 기기로 받기')[0].click(); await settle()
        expect(f.receive).toHaveBeenCalledTimes(1); expect(target.textContent).toContain('받을 캐릭터를 하나 이상')
        await pick(1, 'A')
        expect(picks[1].querySelector('.hint')?.textContent).toBe('고른 캐릭터의 대화로 받아요')
        buttons(target, '이 기기로 받기')[0].click(); await settle()
        expect(f.receive).toHaveBeenLastCalledWith('n1.risuchats', { A: null, B: 'A', C: null }) // B's chats into this device's 카드 A

        f.confirm.mockResolvedValueOnce(false)
        buttons(target, 'NAS에서 지우기')[0].click(); await settle()
        expect(f.remove).not.toHaveBeenCalled()
        f.remove.mockResolvedValue({}); buttons(target, 'NAS에서 지우기')[0].click(); await settle()
        expect(f.remove).toHaveBeenCalledWith('n1.risuchats')

        f.revert.mockResolvedValue({ state: 'applied' }); buttons(target, '되돌리기')[0].click(); await settle()
        expect(f.revert).toHaveBeenCalledWith('p1')
        f.removePoint.mockResolvedValue({}); buttons(target, '지우기')[0].click(); await settle()
        expect(f.removePoint).toHaveBeenCalledWith('p1')
    } finally { await unmount(app); target.remove() }
})

test('Codex R2: a held receive is shown with 「이어서 마무리」 and 「마무리하지 않고 정리」 (asks first)', async () => {
    f.list.mockResolvedValue([]); f.points.mockResolvedValue([])
    f.held.mockResolvedValue([{ transaction: 'tx-held', phase: 'committed', heldAt: 1, kind: 'receive', source: null, chats: [{ characterId: 'A', chatId: 'c1', name: 'c1', action: 'replace' }] }])
    const target = document.createElement('div'); document.body.append(target)
    const app = mount(Panel, { target })
    try {
        await settle()
        expect(target.querySelector('[role=alert]')?.textContent).toContain('마무리하지 못한 받기 1개')
        expect(target.textContent).toContain('보류 tx-held')
        f.resume.mockResolvedValue({ state: 'applied' })
        buttons(target, '이어서 마무리')[0].click(); await settle()
        expect(f.resume).toHaveBeenCalledWith('tx-held'); expect(target.textContent).toContain('이어서 마무리했어요.')
        f.confirm.mockResolvedValueOnce(false)
        buttons(target, '마무리하지 않고 정리')[0].click(); await settle()
        expect(f.setAside).not.toHaveBeenCalled()
        f.confirm.mockResolvedValueOnce(true); f.setAside.mockResolvedValue({ state: 'abandoned' })
        buttons(target, '마무리하지 않고 정리')[0].click(); await settle()
        expect(f.setAside).toHaveBeenCalledWith('tx-held')
    } finally { await unmount(app); target.remove() }
})

test('Codex R8: a held receive stopped before saving says the sync goes on; one stopped after saving says the sync waits', async () => {
    f.list.mockResolvedValue([]); f.points.mockResolvedValue([])
    f.held.mockResolvedValue([{ transaction: 'tx-prepared', phase: 'prepared', heldAt: 1, kind: 'receive', source: null, chats: [] }])
    const target = document.createElement('div'); document.body.append(target)
    const app = mount(Panel, { target })
    try {
        await settle()
        const box = target.querySelector('[role=alert]')?.textContent ?? ''
        expect(box).toContain('저장하기 전에 멈춘 받기예요'); expect(box).not.toContain('미뤄요')
    } finally { await unmount(app); target.remove() }
})

test('ver9: the panel says an upload keeps only the newest backup of this device', async () => {
    f.list.mockResolvedValue([]); f.points.mockResolvedValue([])
    const target = document.createElement('div'); document.body.append(target)
    const app = mount(Panel, { target })
    try { await settle(); expect(target.textContent).toContain('올리면 이 기기의 예전 백업은 지워지고 최신 하나만 남아요') }
    finally { await unmount(app); target.remove() }
})

test('ver9 (Codex R3): the upload line stays when reading the list again fails afterwards', async () => {
    f.list.mockResolvedValue([]); f.points.mockResolvedValue([])
    const target = document.createElement('div'); document.body.append(target)
    const app = mount(Panel, { target })
    try {
        await settle()
        f.upload.mockResolvedValue({ ...entry, name: 'n3.risuchats' }); f.list.mockRejectedValueOnce(new Error('NAS 목록 오류'))
        buttons(target, '대화 NAS에 올리기')[0].click(); await settle()
        expect(target.textContent).toContain('올렸어요 · tablet · 대화 3'); expect(target.textContent).toContain('목록을 새로 고치지 못했어요')
    } finally { await unmount(app); target.remove() }
})
