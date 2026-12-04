/**
 * Run with: bun test src/components/ValidatorSignal.test.tsx
 * Renders the real pill and looks at the HTML a visitor's browser would receive.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { describeSignal, type SignalState } from '../lib/validatorSignal'
import { SignalPill, ValidatorSignal } from './ValidatorSignal'

const NOW = 1_800_000_000_000
const status = (over: Record<string, unknown> = {}): SignalState => ({
  kind: 'ok',
  status: {
    pollIntervalMs: 60_000,
    chain: { expectedChainId: 5042, verified: true },
    proofGate: { mode: 'shadow', active: true, recorded: 3, pending: 0 },
    watch: { lastScanAt: NOW - 20_000, delivered: 2, open: 0 },
    liveTracking: { enabled: true, served: 1, lastAt: NOW },
    ...over,
  },
})
const html = (state: SignalState): string => {
  const signal = describeSignal(state, NOW)
  return signal === null ? '' : renderToStaticMarkup(<SignalPill signal={signal} />)
}

void describe('the validator signal pill', () => {
  void it('shows an active validator with a pulsing dot, the real counts, and an explanation on hover', () => {
    const out = html(status())
    assert.match(out, /Validator active/)
    assert.match(out, /Watching 2 delivered orders/)
    assert.match(out, /3 checked/)
    assert.match(out, /animate-ping/)
    assert.match(out, /title="[^"]*never changes when or whether anyone is paid/)
    assert.match(out, /role="status"/)
    assert.match(out, /aria-live="off"/)
  })

  void it('does not pulse unless the validator is demonstrably working', () => {
    assert.doesNotMatch(html(status({ proofGate: { mode: 'off', active: false, recorded: 0, pending: 0 } })), /animate-ping/)
    assert.doesNotMatch(html({ kind: 'error' }), /animate-ping/)
    assert.doesNotMatch(html(status({ chain: { verified: false } })), /animate-ping/)
    assert.doesNotMatch(html(status({ watch: { lastScanAt: NOW - 3_600_000, delivered: 0, open: 0 } })), /animate-ping/)
  })

  void it('says so plainly when the agent is off, paused, stale or unreachable', () => {
    assert.match(html(status({ proofGate: { mode: 'off', active: false, recorded: 0, pending: 0 } })), /Agent active/)
    assert.match(html(status({ chain: { verified: false } })), /Agent paused/)
    assert.match(html(status({ watch: { lastScanAt: NOW - 3_600_000, delivered: 0, open: 0 } })), /Agent not scanning/)
    assert.match(html({ kind: 'error' }), /Agent unreachable/)
  })

  void it('renders nothing before the first answer, and nothing from a server render of the live component', () => {
    assert.equal(html({ kind: 'loading' }), '')
    assert.equal(renderToStaticMarkup(<ValidatorSignal />), '')
  })

  void it('escapes anything odd that reaches it, and uses an icon rather than an emoji', () => {
    const out = html(status({ proofGate: { mode: 'shadow', active: true, recorded: '<img src=x onerror=alert(1)>' } }))
    assert.ok(!out.includes('<img'), 'no markup from the status')
    assert.doesNotMatch(out, /\p{Extended_Pictographic}/u)
    assert.match(out, /<svg/)
  })
})
