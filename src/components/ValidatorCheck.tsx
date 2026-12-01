import { useEffect, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { describeProofCheck, type ProofCheckView } from '../lib/proofCheck'

/**
 * The recorded answer of the proof validator for one order, for the administrator. Advisory only: it never affects
 * payment. It shows nothing at all unless the agent has recorded a check, so with the feature off the screen is unchanged.
 */
export function ValidatorCheck({ orderKey }: { orderKey: string }) {
  const [view, setView] = useState<ProofCheckView | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    fetch(`/api/proof-check/${orderKey}`, { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: unknown) => setView(describeProofCheck(json)))
      .catch(() => setView(null))
    return () => controller.abort()
  }, [orderKey])

  if (view === null) return null
  const color = view.tone === 'review' ? '#b45309' : view.tone === 'ok' ? 'var(--success)' : 'var(--muted)'
  return (
    <div className="flex items-start gap-2" style={{ color: 'var(--muted)' }}>
      <ShieldCheck size={11} className="shrink-0 mt-0.5" style={{ color }} />
      <span className="break-words">
        Validator check (testnet): <strong style={{ color }}>{view.label}</strong>. {view.detail}
        {view.evidence ? <span className="mono"> Evidence {view.evidence}…</span> : null}
      </span>
    </div>
  )
}
