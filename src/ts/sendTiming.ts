// Send-path timing for finding where a slow send spends its time (button press -> main request leaves).
// OFF by default. Turn on/off without devtools (release Android WebView has no devtools) by sending the chat command
//   /sendtiming on      /sendtiming off      /sendtiming log   (shows the last 5 timelines)
// (the command is consumed locally and never sent to the model), or set localStorage['risubard.sendTiming'] = '1'.
// When on, each send records stage marks and counters (plugin getCharacter/setCharacter calls, Lua engine builds/runs),
// shows a short toast when the main request leaves, and keeps the last 30 timelines in localStorage['risubard.sendTiming.log'].
// Only stage names, milliseconds and counts are stored — never chat text, prompts or ids.
// Changes nothing that is saved, synced or sent: no chat/character/settings/request field is touched.
// Call sites use globalThis.__risubardSendTiming?.mark(...), so the instrumented code needs no import and the
// source-extraction tests that eval code blocks keep working.
import { alertNormal, notifyInfo } from './alert'

const FLAG_KEY = 'risubard.sendTiming'
const LOG_KEY = 'risubard.sendTiming.log'
const LOG_LIMIT = 30

function flagOn(): boolean {
    try {
        return globalThis.localStorage?.getItem(FLAG_KEY) === '1'
    }
    catch {
        return false
    }
}

type Timeline = { at: number, marks: [string, number][], counts: Record<string, { n: number, ms: number }> }
type Run = Timeline & { t0: number, done: boolean }
let run: Run | null = null

function now(): number {
    return run ? +(performance.now() - run.t0).toFixed(1) : 0
}

function readLog(): Timeline[] {
    try {
        const log = JSON.parse(localStorage.getItem(LOG_KEY) || '[]')
        return Array.isArray(log) ? log : []
    }
    catch {
        return []
    }
}

function summary(t: Timeline): string {
    const total = t.marks.length ? t.marks[t.marks.length - 1][1] : 0
    const gaps = t.marks.map(([label, at], i) => [label, +(at - (i ? t.marks[i - 1][1] : 0)).toFixed(1)] as [string, number])
    const top = [...gaps].sort((a, b) => b[1] - a[1]).slice(0, 4)
    const counts = Object.entries(t.counts).map(([k, v]) => `${k} ${v.n}x ${(v.ms / 1000).toFixed(2)}s`)
    return `${(total / 1000).toFixed(2)}s · 큰 구간: ${top.map(([l, ms]) => `${l} ${(ms / 1000).toFixed(2)}s`).join(', ')}${counts.length ? ' · ' + counts.join(', ') : ''}`
}

function finish(reason: string) {
    const r = run
    if (!r || r.done) return
    r.marks.push([reason, now()])
    r.done = true
    const timeline: Timeline = { at: r.at, marks: r.marks, counts: r.counts }
    console.log('[sendTiming]', r.marks.map(([l, t]) => `+${t} ${l}`).join('\n'), r.counts)
    try {
        localStorage.setItem(LOG_KEY, JSON.stringify([...readLog(), timeline].slice(-LOG_LIMIT)))
    }
    catch { /* diagnostics never affect the send */ }
    notifyInfo(`[전송 계측] ${reason} ${summary(timeline)}`)
}

export const sendTiming = {
    /** The send button was pressed: starts a new timeline when the flag is on (an unfinished previous one is dropped). */
    begin() {
        run = flagOn() ? { t0: performance.now(), at: Date.now(), marks: [], counts: {}, done: false } : null
    },
    mark(label: string) {
        if (!run || run.done) return
        run.marks.push([label, now()])
    },
    /** Two animation frames after now: roughly when the browser has painted. */
    afterPaint(label: string) {
        if (!run || run.done) return
        const r = run
        requestAnimationFrame(() => requestAnimationFrame(() => {
            if (run === r && !r.done) r.marks.push([label, now()])
        }))
    },
    count(name: string, ms: number) {
        if (!run || run.done) return
        const c = run.counts[name] ??= { n: 0, ms: 0 }
        c.n += 1
        c.ms += ms
    },
    /** The main chat request is about to leave the app. Ends the timeline. */
    requestSent() {
        finish('main request leaves')
    },
    /** Fallback end when the request path had no requestSent() call. */
    finish(reason = 'response returned') {
        finish(reason)
    },
    /** Handles "/sendtiming on|off|log". Returns true when the input was this command (then it must not be sent). */
    command(input: string): boolean {
        const m = /^\/sendtiming(?:\s+(on|off|log))?\s*$/i.exec(input.trim())
        if (!m) return false
        const arg = (m[1] ?? 'log').toLowerCase()
        try {
            if (arg === 'on') localStorage.setItem(FLAG_KEY, '1')
            if (arg === 'off') localStorage.removeItem(FLAG_KEY)
        }
        catch { /* storage unavailable: stays off */ }
        if (arg === 'log') {
            const log = readLog().slice(-5)
            alertNormal(log.length
                ? log.map((t) => `${new Date(t.at).toLocaleTimeString()} ${summary(t)}\n${t.marks.map(([l, ms]) => `  +${ms} ${l}`).join('\n')}`).join('\n\n')
                : '[전송 계측] 기록 없음')
        }
        else notifyInfo(`[전송 계측] ${flagOn() ? '켜짐' : '꺼짐'}`)
        return true
    },
}

declare global {
    // eslint-disable-next-line no-var
    var __risubardSendTiming: typeof sendTiming | undefined
}
globalThis.__risubardSendTiming = sendTiming
