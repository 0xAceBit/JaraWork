import { useCallback, useEffect, useRef, useState } from 'react'
import { Radio } from 'lucide-react'
import { parseTrackingView, STATE_TEXT, type Tone, type TrackingView } from '../lib/trackingView'

const TONES: Record<Tone, { background: string; color: string }> = {
  good: { background: '#dff5e7', color: '#12703a' },
  info: { background: '#fdebd2', color: '#9a4a05' },
  bad: { background: '#fbe0e0', color: '#a12222' },
  muted: { background: '#eee8df', color: '#6b5a45' },
}

function when(iso: string | null): string {
  if (iso === null) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/** What a result looks like. Everything is plain text; nothing from the provider is ever treated as markup or a link. */
export function TrackingResult({ view }: { view: TrackingView }) {
  const { label, tone } = STATE_TEXT[view.state]
  const who = [view.carrier ?? '', view.deliveredAt !== null ? `delivered ${when(view.deliveredAt)}` : ''].filter(Boolean).join(', ')
  const last = view.lastEvent
  return (
    <div className="flex flex-col gap-0.5" data-testid="tracking-result">
      <div className="flex items-center gap-1.5 flex-wrap">
        <span className="font-bold px-2 py-0.5 rounded-full" style={TONES[tone]}>{label}</span>
        <span style={{ color: 'var(--muted)' }}>{view.live ? `Live data, ${view.source}` : 'Demo data, not a live lookup'}</span>
      </div>
      {who && <div className="font-semibold" style={{ color: 'var(--ink-2)' }}>{who}</div>}
      {last && <div style={{ color: 'var(--muted)' }}>{[last.text, last.place ?? '', when(last.at)].filter(Boolean).join(' - ')}</div>}
      {view.note && <div style={{ color: 'var(--muted)' }}>{view.note}</div>}
    </div>
  )
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'loading'; slow: boolean }
  | { kind: 'done'; view: TrackingView }
  | { kind: 'error'; message: string }

/** A button that fetches the live status of this order's shipment, only when pressed, so the free tracking allowance is not spent on every page view. */
export function LiveTracking({ orderKey }: { orderKey: string }) {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])

  const check = useCallback(async () => {
    controller.current?.abort()
    const mine = new AbortController()
    controller.current = mine
    setPhase({ kind: 'loading', slow: false })
    const slow = setTimeout(() => setPhase((p) => (p.kind === 'loading' ? { kind: 'loading', slow: true } : p)), 6000)
    try {
      const res = await fetch(`/api/order-tracking/${orderKey}`, { signal: mine.signal })
      const body: unknown = await res.json().catch(() => null)
      const view = res.ok ? parseTrackingView(body) : null
      if (view !== null) { setPhase({ kind: 'done', view }); return }
      if (res.status === 429) setPhase({ kind: 'error', message: 'Too many lookups. Please try again in a minute.' })
      else if (res.status === 404) setPhase({ kind: 'error', message: 'Live tracking is not available for this order.' })
      else setPhase({ kind: 'error', message: 'Live status is not available right now. The carrier site link still works.' })
    } catch (e) {
      if (!mine.signal.aborted) setPhase({ kind: 'error', message: 'Live status is not available right now. The carrier site link still works.' })
    } finally {
      clearTimeout(slow)
    }
  }, [orderKey])

  return (
    <div className="flex flex-col gap-1 mt-0.5" aria-live="polite">
      {phase.kind === 'done' && <TrackingResult view={phase.view} />}
      {phase.kind === 'error' && <div style={{ color: 'var(--muted)' }}>{phase.message}</div>}
      {phase.kind === 'loading' && <div style={{ color: 'var(--muted)' }}>{phase.slow ? 'Still checking with the carrier. This can take a few seconds...' : 'Checking with the carrier...'}</div>}
      {phase.kind !== 'loading' && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); void check() }}
          className="self-start inline-flex items-center gap-1 underline"
          style={{ color: 'var(--accent)' }}
        >
          <Radio size={11} />
          {phase.kind === 'idle' ? 'Live status' : phase.kind === 'done' && phase.view.state === 'pending' ? 'Check again' : phase.kind === 'done' ? 'Refresh' : 'Try again'}
        </button>
      )}
    </div>
  )
}
