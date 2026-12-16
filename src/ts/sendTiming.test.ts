import { afterEach, describe, expect, it, vi } from 'vitest'

const notifyInfo = vi.fn()
const alertNormal = vi.fn()
vi.mock('./alert', () => ({ notifyInfo, alertNormal }))

async function load(flag: string | null) {
    vi.resetModules()
    localStorage.clear()
    if (flag !== null) localStorage.setItem('risubard.sendTiming', flag)
    return (await import('./sendTiming')).sendTiming
}

afterEach(() => {
    notifyInfo.mockReset()
    alertNormal.mockReset()
    localStorage.clear()
})

describe('sendTiming', () => {
    it('does nothing while the flag is off (default)', async () => {
        const t = await load(null)
        t.begin(); t.mark('a'); t.count('x', 5); t.requestSent(); t.finish()
        expect(notifyInfo).not.toHaveBeenCalled()
        expect(localStorage.getItem('risubard.sendTiming.log')).toBeNull()
    })

    it('registers the global used by the call sites', async () => {
        const t = await load(null)
        expect(globalThis.__risubardSendTiming).toBe(t)
    })

    it('records marks and counts once, stores numbers and labels only, and toasts', async () => {
        const t = await load('1')
        t.begin()
        t.mark('stage a')
        t.count('plugin getCharacter', 12)
        t.count('plugin getCharacter', 8)
        t.requestSent()
        t.mark('after end is ignored')
        t.finish('second end is ignored')
        expect(notifyInfo).toHaveBeenCalledTimes(1)
        const log = JSON.parse(localStorage.getItem('risubard.sendTiming.log')!)
        expect(log).toHaveLength(1)
        expect(log[0].marks.map((m: [string, number]) => m[0])).toEqual(['stage a', 'main request leaves'])
        expect(log[0].counts['plugin getCharacter']).toEqual({ n: 2, ms: 20 })
    })

    it('keeps at most 30 timelines', async () => {
        const t = await load('1')
        for (let i = 0; i < 35; i++) { t.begin(); t.requestSent() }
        expect(JSON.parse(localStorage.getItem('risubard.sendTiming.log')!)).toHaveLength(30)
    })

    it('ignores marks before begin()', async () => {
        const t = await load('1')
        t.mark('x'); t.requestSent()
        expect(notifyInfo).not.toHaveBeenCalled()
    })

    it('/sendtiming on|off|log toggles the flag without a reload and is consumed', async () => {
        const t = await load(null)
        expect(t.command('hello')).toBe(false)
        expect(t.command('/sendtimingx on')).toBe(false)
        expect(t.command(' /sendtiming on ')).toBe(true)
        expect(localStorage.getItem('risubard.sendTiming')).toBe('1')
        t.begin(); t.mark('a'); t.requestSent()
        expect(JSON.parse(localStorage.getItem('risubard.sendTiming.log')!)).toHaveLength(1)
        expect(t.command('/sendtiming log')).toBe(true)
        expect(alertNormal).toHaveBeenCalledTimes(1)
        expect(t.command('/SENDTIMING off')).toBe(true)
        expect(localStorage.getItem('risubard.sendTiming')).toBeNull()
        t.begin(); t.mark('b'); t.requestSent()
        expect(JSON.parse(localStorage.getItem('risubard.sendTiming.log')!)).toHaveLength(1)
    })
})
