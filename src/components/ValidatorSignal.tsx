import { useEffect, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { describeSignal, type Signal, type SignalState, type SignalTone } from '../lib/validatorSignal'

const POLL_MS = 20_000
const TIMEOUT_MS = 8_000

const TONES: Record<SignalTone, { dot: string; bg: string; border: string }> = {
  live: { dot: 'var(--success)', bg: 'rgba(31,164,90,0.08)', border: 'rgba(31,164,90,0.30)' },
  idle: { dot: 'var(--subtle)', bg: 'rgba(122,102,80,0.07)', border: 'var(--border)' },
  warn: { dot: '#c77a0a', bg: 'rgba(224,160,32,0.12)', border: 'rgba(199,122,10,0.35)' },
}

/** The pill itself. It only shows what describeSignal decided. */
export function SignalPill({ signal }: { signal: Signal }) {
  const tone = TONES[signal.tone]
  return (
    <div className="max-w-2xl mx-auto px-4 pb-2">
      <div
        role="status"
        aria-live="off"
        title={signal.title}
        className="inline-flex max-w-full items-center gap-2 rounded-full border px-2.5 py-1 text-[11px]"
        style={{ background: tone.bg, borderColor: tone.border, color: 'var(--ink-2)' }}
      >
        <span className="relative flex h-2 w-2 shrink-0" aria-hidden="true">
          {signal.pulse && <span className="absolute inline-flex h-full w-full rounded-full opacity-60 motion-safe:animate-ping" style={{ background: tone.dot }} />}
          <span className="relative inline-flex h-2 w-2 rounded-full" style={{ background: tone.dot }} />
        </span>
        <ShieldCheck size={12} className="shrink-0" aria-hidden="true" />
        <span className="font-semibold shrink-0">{signal.label}</span>
        <span className="truncate" style={{ color: 'var(--subtle)' }}>{signal.detail}</span>
      </div>
    </div>
  )
}

/**
 * Asks the agent how it is doing every 20 seconds while the page is visible, and shows it. One missed answer is
 * not news, so it only says "unreachable" after two in a row.
 */
export function ValidatorSignal() {
  const [state, setState] = useState<SignalState>({ kind: 'loading' })
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    let cancelled = false
    let failures = 0
    let controller: AbortController | null = null

    async function load(): Promise<void> {
      if (document.visibilityState === 'hidden') return
      controller?.abort()
      const mine = new AbortController()
      controller = mine
      const timer = setTimeout(() => mine.abort(), TIMEOUT_MS)
      try {
        const res = await fetch('/api/agent/status', { signal: mine.signal, cache: 'no-store' })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const status: unknown = await res.json()
        if (cancelled) return
        failures = 0
        setState({ kind: 'ok', status })
        setNow(Date.now())
      } catch {
        if (cancelled) return
        failures += 1
        if (failures >= 2) {
          setState({ kind: 'error' })
          setNow(Date.now())
        }
      } finally {
        clearTimeout(timer)
      }
    }

    void load()
    const id = setInterval(() => void load(), POLL_MS)
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void load()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      clearInterval(id)
      controller?.abort()
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  const signal = describeSignal(state, now)
  return signal === null ? null : <SignalPill signal={signal} />
}
