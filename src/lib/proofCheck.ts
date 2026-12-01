/**
 * How a recorded validator check is shown to an administrator. The record comes from the agent, which got it from
 * another service, so it is checked again here and shown as plain text only.
 */

export interface ProofCheckView {
  /** Short heading, e.g. "Needs a human look". */
  label: string
  /** One or two sentences for the administrator. */
  detail: string
  /** First characters of the evidence hash, if there is one. */
  evidence?: string
  tone: 'ok' | 'review' | 'neutral'
}

const LABELS: Record<string, { label: string; tone: ProofCheckView['tone'] }> = {
  RELEASE_NOW: { label: 'Looks consistent', tone: 'ok' },
  FLAG_FOR_REVIEW: { label: 'Needs a human look', tone: 'review' },
  DEFER_TO_TIMER: { label: 'Inconclusive, left to the timer', tone: 'neutral' },
}

function text(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  let out = ''
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    out += code < 0x20 || code === 0x7f ? ' ' : ch
    if (out.length >= max) break
  }
  return out.trim()
}

/** Turns an agent record into something to display, or null if it does not look like a real record. */
export function describeProofCheck(raw: unknown): ProofCheckView | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  const known = typeof r.outcome === 'string' ? LABELS[r.outcome] : undefined
  if (known === undefined) return null
  const reason = text(r.reason, 300)
  if (reason === '') return null
  const parts = [reason]
  if (r.simulated === true) parts.push('The carrier lookup was simulated, so this is not evidence of delivery.')
  parts.push('Advisory only: it has no effect on payment.')
  const hash = typeof r.evidenceHash === 'string' && /^[0-9a-f]{64}$/.test(r.evidenceHash) ? r.evidenceHash.slice(0, 12) : undefined
  return { label: known.label, detail: parts.join(' '), tone: known.tone, ...(hash ? { evidence: hash } : {}) }
}
