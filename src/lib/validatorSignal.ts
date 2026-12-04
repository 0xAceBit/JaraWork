/**
 * The "the agent is watching your orders" signal shown to every visitor.
 *
 * It is built from the agent's own status and says only what that status supports. It claims nothing the agent
 * has not reported: if the agent cannot be reached, is on the wrong chain, or has not scanned lately, the signal
 * says so instead of showing a reassuring green light.
 */
export type SignalState = { kind: 'loading' } | { kind: 'error' } | { kind: 'ok'; status: unknown }
export type SignalTone = 'live' | 'idle' | 'warn'

export interface Signal {
  tone: SignalTone
  /** The short headline. */
  label: string
  /** One line of facts after the headline. */
  detail: string
  /** The longer explanation, shown as a tooltip. */
  title: string
  /** True only when the agent is demonstrably working (a fresh scan and the validator on). */
  pulse: boolean
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
const count = (v: unknown): number => Math.min(Math.floor(num(v) ?? 0), 1_000_000)
const obj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** "just now", "42 s ago", "3 min ago", "2 h ago". */
export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 10) return 'just now'
  if (s < 60) return `${s} s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min ago`
  return `${Math.floor(m / 60)} h ago`
}

export function describeSignal(state: SignalState, nowMs: number): Signal | null {
  if (state.kind === 'loading') return null
  if (state.kind === 'error') {
    return {
      tone: 'warn',
      label: 'Agent unreachable',
      detail: 'It will retry shortly. Orders are not affected.',
      title: 'The page could not reach the JaraWork agent just now. Orders and funds are held on the chain and are not affected.',
      pulse: false,
    }
  }

  const status = obj(state.status)
  const chain = obj(status.chain)
  const watch = obj(status.watch)
  const gate = obj(status.proofGate)
  const tracking = obj(status.liveTracking)
  const pollMs = Math.min(Math.max(num(status.pollIntervalMs) ?? 60_000, 10_000), 600_000)
  const staleAfter = Math.max(3 * pollMs, 180_000)
  const lastScan = num(watch.lastScanAt)

  if (chain.verified !== true) {
    return {
      tone: 'warn',
      label: 'Agent paused',
      detail: 'It cannot confirm it is on the right chain.',
      title: 'The agent checks that it is reading the right chain before it acts on any order. Until that check passes it does nothing.',
      pulse: false,
    }
  }
  if (lastScan === null || lastScan === 0) {
    return { tone: 'idle', label: 'Agent starting', detail: 'It has not scanned the orders yet.', title: 'The agent has just started and has not completed its first scan of the orders.', pulse: false }
  }
  if (nowMs - lastScan > staleAfter) {
    return {
      tone: 'warn',
      label: 'Agent not scanning',
      detail: `Last scan ${ago(nowMs - lastScan)}.`,
      title: 'The agent normally scans the orders every minute. It has not reported a scan for a while.',
      pulse: false,
    }
  }

  const waiting = `Watching ${plural(count(watch.delivered), 'delivered order', 'delivered orders')}`
  const scanned = `scanned ${ago(nowMs - lastScan)}`
  if (gate.active === true && gate.mode === 'shadow') {
    const awaiting = count(gate.waiting)
    const detail = [
      waiting,
      `${count(gate.recorded)} checked`,
      awaiting > 0 ? `${awaiting} awaiting a result` : null,
      tracking.enabled === true ? 'live tracking on' : null,
      scanned,
    ].filter((p) => p !== null).join(' \u00b7 ')
    return {
      tone: 'live',
      label: 'Validator active',
      detail,
      title:
        `The agent scans the orders about every ${Math.round(pollMs / 1000)} seconds, asks the proof validator about each delivered order and records the answer. ` +
        'Advisory only: it never changes when or whether anyone is paid. "Awaiting a result" means the validator could not give a final answer yet, for example because the parcel is not delivered, and the agent asks again later at no cost. Counts are since the agent last restarted.',
      pulse: true,
    }
  }
  return {
    tone: 'idle',
    label: 'Agent active',
    detail: [waiting, 'validator off', scanned].join(' \u00b7 '),
    title: 'The agent is scanning the orders and handling automatic release and refund. The proof validator is switched off.',
    pulse: false,
  }
}
