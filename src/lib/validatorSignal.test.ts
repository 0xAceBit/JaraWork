import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ago, describeSignal, type SignalState } from './validatorSignal.ts'

const NOW = 1_800_000_000_000
const ok = (over: Record<string, unknown> = {}): SignalState => ({
  kind: 'ok',
  status: {
    pollIntervalMs: 60_000,
    chain: { expectedChainId: 5042, verified: true },
    proofGate: { mode: 'shadow', active: true, recorded: 3, pending: 0 },
    watch: { lastScanAt: NOW - 20_000, delivered: 2, open: 1 },
    liveTracking: { enabled: true, served: 5, lastAt: NOW - 5000 },
    ...over,
  },
})

void describe('what the signal says', () => {
  void it('says nothing while the first answer has not arrived', () => {
    assert.equal(describeSignal({ kind: 'loading' }, NOW), null)
  })

  void it('shows the validator as active, with real numbers, when it is on and the agent has scanned lately', () => {
    const s = describeSignal(ok(), NOW)
    assert.equal(s?.tone, 'live')
    assert.equal(s?.label, 'Validator active')
    assert.match(s?.detail ?? '', /Watching 2 delivered orders/)
    assert.match(s?.detail ?? '', /3 checked/)
    assert.match(s?.detail ?? '', /live tracking on/)
    assert.match(s?.detail ?? '', /scanned 20 s ago/)
    assert.equal(s?.pulse, true)
    assert.match(s?.title ?? '', /never changes when or whether anyone is paid/)
  })

  void it('uses the singular for one order and leaves out live tracking when it is off', () => {
    const s = describeSignal(ok({ watch: { lastScanAt: NOW - 1000, delivered: 1, open: 0 }, liveTracking: { enabled: false, served: 0, lastAt: null } }), NOW)
    assert.match(s?.detail ?? '', /Watching 1 delivered order \u00b7/)
    assert.doesNotMatch(s?.detail ?? '', /live tracking/)
  })

  void it('says the agent is active but the validator is off, and does not pulse', () => {
    for (const gate of [{ mode: 'off', active: false, recorded: 0, pending: 0 }, { mode: 'shadow', active: false, recorded: 0, pending: 0 }]) {
      const s = describeSignal(ok({ proofGate: gate }), NOW)
      assert.equal(s?.tone, 'idle')
      assert.equal(s?.label, 'Agent active')
      assert.match(s?.detail ?? '', /validator off/)
      assert.equal(s?.pulse, false)
    }
  })
})

void describe('when it must not look reassuring', () => {
  void it('warns when the agent cannot be reached', () => {
    const s = describeSignal({ kind: 'error' }, NOW)
    assert.equal(s?.tone, 'warn')
    assert.match(s?.detail ?? '', /Orders are not affected/)
    assert.equal(s?.pulse, false)
  })

  void it('says the agent is paused when the chain is not verified, even if everything else looks fine', () => {
    for (const chain of [{ expectedChainId: 5042, verified: false }, {}, null, 'yes']) {
      const s = describeSignal(ok({ chain }), NOW)
      assert.equal(s?.label, 'Agent paused', JSON.stringify(chain))
      assert.equal(s?.pulse, false)
    }
  })

  void it('says the agent is starting when it has not scanned yet', () => {
    for (const watch of [{ lastScanAt: null, delivered: 0, open: 0 }, {}, null]) {
      const s = describeSignal(ok({ watch }), NOW)
      assert.equal(s?.label, 'Agent starting')
      assert.equal(s?.tone, 'idle')
    }
  })

  void it('warns when the last scan is old, with how old', () => {
    const s = describeSignal(ok({ watch: { lastScanAt: NOW - 10 * 60_000, delivered: 2, open: 0 } }), NOW)
    assert.equal(s?.tone, 'warn')
    assert.equal(s?.label, 'Agent not scanning')
    assert.match(s?.detail ?? '', /Last scan 10 min ago/)
    assert.equal(s?.pulse, false)
  })

  void it('allows for a slow agent: three polling periods, and at least three minutes, before it calls a scan stale', () => {
    assert.equal(describeSignal(ok({ watch: { lastScanAt: NOW - 170_000, delivered: 0, open: 0 } }), NOW)?.tone, 'live')
    assert.equal(describeSignal(ok({ pollIntervalMs: 120_000, watch: { lastScanAt: NOW - 350_000, delivered: 0, open: 0 } }), NOW)?.tone, 'live')
    assert.equal(describeSignal(ok({ pollIntervalMs: 120_000, watch: { lastScanAt: NOW - 370_000, delivered: 0, open: 0 } }), NOW)?.tone, 'warn')
  })
})

void describe('what it will not believe', () => {
  void it('copes with a status that is garbage or has the wrong types, without throwing or showing a green light', () => {
    for (const status of [null, undefined, 'ok', 42, [], {}, { chain: { verified: true }, watch: { lastScanAt: 'now' } }, { chain: { verified: true }, watch: { lastScanAt: -5 } }]) {
      const s = describeSignal({ kind: 'ok', status }, NOW)
      assert.ok(s !== null, JSON.stringify(status))
      assert.notEqual(s.tone, 'live', JSON.stringify(status))
      assert.equal(s.pulse, false)
    }
  })

  void it('caps absurd numbers and ignores negative or non-numeric counts', () => {
    const s = describeSignal(ok({ watch: { lastScanAt: NOW - 1000, delivered: 9e15, open: 0 }, proofGate: { mode: 'shadow', active: true, recorded: -4 } }), NOW)
    assert.match(s?.detail ?? '', /Watching 1000000 delivered orders/)
    assert.match(s?.detail ?? '', /0 checked/)
  })

  void it('is plain text only: no markup or emoji can come out of it', () => {
    const s = describeSignal(ok({ proofGate: { mode: '<script>', active: true, recorded: '<img onerror=x>' } }), NOW)
    const all = `${s?.label}${s?.detail}${s?.title}`
    assert.doesNotMatch(all, /<|>/)
    assert.doesNotMatch(all, /\p{Extended_Pictographic}/u)
  })
})

void describe('ago', () => {
  void it('reads naturally', () => {
    assert.equal(ago(0), 'just now')
    assert.equal(ago(9_000), 'just now')
    assert.equal(ago(10_000), '10 s ago')
    assert.equal(ago(59_000), '59 s ago')
    assert.equal(ago(60_000), '1 min ago')
    assert.equal(ago(3_599_000), '59 min ago')
    assert.equal(ago(2 * 3_600_000), '2 h ago')
    assert.equal(ago(-5000), 'just now')
  })
})

void describe('orders awaiting a result', () => {
  void it('says how many, in plain words, only when there are some', () => {
    const waiting = describeSignal(ok({ proofGate: { mode: 'shadow', active: true, recorded: 0, pending: 0, waiting: 2 } }), NOW)
    assert.match(waiting?.detail ?? '', /0 checked \u00b7 2 awaiting a result/)
    assert.match(waiting?.title ?? '', /not delivered/)
    for (const w of [0, undefined, -3, 'x', null]) {
      assert.doesNotMatch(describeSignal(ok({ proofGate: { mode: 'shadow', active: true, recorded: 1, waiting: w } }), NOW)?.detail ?? '', /awaiting/, String(w))
    }
  })
})
