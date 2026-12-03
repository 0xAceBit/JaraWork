/**
 * The gate's free check before paying: a parcel delivered BEFORE the order was claimed cannot be this order's delivery.
 * It only ever uses live tracking data, and it never blocks the normal check when anything is unclear.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Payer } from '../src/buyer/decide.ts'
import { PaidLog } from '../src/buyer/paidLog.ts'
import type { VerifyResult } from '../src/buyer/verifyValidator.ts'
import { createGate, GateResultStore, parseGateRequest } from '../src/gate/gate.ts'
import { createStubProbes } from '../src/service/probes.ts'
import { validateDeliveryProof } from '../src/service/validate.ts'
import type { TrackingInfo, TrackingService, TrackingState } from '../src/tracking/types.ts'

const KEY = `0x${'ab'.repeat(32)}`
const KEY_2 = `0x${'cd'.repeat(32)}`
const TX = 'f'.repeat(64)
const UPS = JSON.stringify({ type: 'tracking', value: '1Z999AA10123456784', carrier: 'UPS', note: '' })
const LINK = JSON.stringify({ type: 'url', value: 'https://example.com/proof', carrier: '', note: '' })
const CLAIMED = '2026-12-03T08:00:00.000Z'
const VERIFIED: VerifyResult = { ok: true, validator: { badge: 'B', tokenId: '1', owner: 'o', agentUri: 'u', metadataHash: 'h', wallet: 'w', endpoint: 'https://validator.example/mcp' } }

const tracked = (state: TrackingState, over: Partial<TrackingInfo> = {}): TrackingInfo => ({
  number: '1Z999AA10123456784', state, carrier: 'UPS', deliveredAt: null, lastEvent: null, events: [], live: true, source: '17TRACK', fetchedAt: '2026-12-03T10:00:00Z', ...over,
})

function setup(answer: () => Promise<TrackingInfo>) {
  const asked: string[] = []
  const paid: string[] = []
  const tracking: TrackingService = { live: true, track: (n) => { asked.push(n); return answer() } }
  const payer: Payer = {
    validate: async (proof, orderRef) => {
      paid.push(orderRef ?? '')
      const verdict = await validateDeliveryProof({ proof, orderRef }, createStubProbes())
      return { verdict: { ...verdict }, paymentMade: true, settlement: { transaction: TX, success: true }, refusedByBuyer: null }
    },
  }
  const gate = createGate({ badge: 'B', verify: () => Promise.resolve(VERIFIED), payerFor: () => payer, paidLog: new PaidLog(null), results: new GateResultStore(null), tracking })
  return { gate, asked, paid }
}

void describe('parseGateRequest and notBefore', () => {
  void it('accepts an ISO time, normalises it, and treats it as optional', () => {
    const ok = parseGateRequest({ orderKey: KEY, proof: UPS, notBefore: '2026-12-03T09:00:00+01:00' })
    assert.ok(ok.ok && ok.value.notBefore === '2026-12-03T08:00:00.000Z')
    const none = parseGateRequest({ orderKey: KEY, proof: UPS })
    assert.ok(none.ok && !('notBefore' in none.value))
  })

  void it('refuses anything that is not a date', () => {
    for (const bad of ['yesterday', 12, '', {}, 'x'.repeat(60), null]) assert.equal(parseGateRequest({ orderKey: KEY, proof: UPS, notBefore: bad }).ok, false, JSON.stringify(bad))
  })
})

void describe('a parcel delivered before the order was claimed', () => {
  void it('is flagged without paying anything, and says why', async () => {
    const { gate, paid } = setup(() => Promise.resolve(tracked('delivered', { deliveredAt: '2026-11-20T14:00:00Z' })))
    const r = await gate.check({ orderKey: KEY, proof: UPS, notBefore: CLAIMED })
    assert.equal(r.outcome, 'FLAG_FOR_REVIEW')
    assert.equal(r.code, 'DELIVERED_BEFORE_ORDER')
    assert.equal(r.paid, false)
    assert.equal(r.paymentTx, undefined)
    assert.equal(r.simulated, false)
    assert.match(r.reason, /before the order was claimed/)
    assert.match(r.evidenceHash ?? '', /^[0-9a-f]{64}$/)
    assert.deepEqual(paid, [], 'the validator was never paid')
  })

  void it('is remembered, so asking again neither pays nor looks it up again', async () => {
    const { gate, asked, paid } = setup(() => Promise.resolve(tracked('delivered', { deliveredAt: '2026-11-20T14:00:00Z' })))
    await gate.check({ orderKey: KEY, proof: UPS, notBefore: CLAIMED })
    const again = await gate.check({ orderKey: KEY, proof: UPS, notBefore: CLAIMED })
    assert.equal(again.code, 'DELIVERED_BEFORE_ORDER')
    assert.equal(again.cached, true)
    assert.equal(asked.length, 1)
    assert.deepEqual(paid, [])
  })

  void it('uses the exact times: a delivery just before is flagged, just after or at the same moment is not', async () => {
    const cases: [string, boolean][] = [['2026-12-03T07:59:59Z', true], ['2026-12-03T08:00:00Z', false], ['2026-12-03T08:00:01Z', false], ['2026-12-04T09:00:00Z', false]]
    for (const [at, flagged] of cases) {
      const { gate, paid } = setup(() => Promise.resolve(tracked('delivered', { deliveredAt: at })))
      const r = await gate.check({ orderKey: KEY, proof: UPS, notBefore: CLAIMED })
      assert.equal(r.code === 'DELIVERED_BEFORE_ORDER', flagged, at)
      assert.equal(paid.length, flagged ? 0 : 1, at)
    }
  })
})

void describe('when the free check must not decide anything', () => {
  void it('carries on and pays as normal for a delivery after the claim', async () => {
    const { gate, paid } = setup(() => Promise.resolve(tracked('delivered', { deliveredAt: '2026-12-04T09:00:00Z' })))
    const r = await gate.check({ orderKey: KEY, proof: UPS, notBefore: CLAIMED })
    assert.equal(r.paid, true)
    assert.notEqual(r.code, 'DELIVERED_BEFORE_ORDER')
    assert.equal(paid.length, 1)
  })

  void it('never uses demo data: a simulated "delivered before" date does not flag a real order', async () => {
    const { gate, paid } = setup(() => Promise.resolve(tracked('delivered', { deliveredAt: '2026-11-20T14:00:00Z', live: false, source: 'simulated' })))
    const r = await gate.check({ orderKey: KEY, proof: UPS, notBefore: CLAIMED })
    assert.notEqual(r.code, 'DELIVERED_BEFORE_ORDER')
    assert.equal(paid.length, 1)
  })

  void it('ignores a parcel that is not delivered, or has no delivery time', async () => {
    for (const info of [tracked('in_transit'), tracked('pending'), tracked('unavailable'), tracked('delivered', { deliveredAt: null })]) {
      const { gate, paid } = setup(() => Promise.resolve(info))
      assert.notEqual((await gate.check({ orderKey: KEY, proof: UPS, notBefore: CLAIMED })).code, 'DELIVERED_BEFORE_ORDER', info.state)
      assert.equal(paid.length, 1)
    }
  })

  void it('is not stopped by a tracking failure', async () => {
    const { gate, paid } = setup(() => Promise.reject(new Error('provider down')))
    assert.equal((await gate.check({ orderKey: KEY, proof: UPS, notBefore: CLAIMED })).paid, true)
    assert.equal(paid.length, 1)
  })

  void it('does not look anything up without a claim time or for a proof that is not a tracking number', async () => {
    const a = setup(() => Promise.resolve(tracked('delivered', { deliveredAt: '2026-11-20T14:00:00Z' })))
    await a.gate.check({ orderKey: KEY, proof: UPS })
    assert.deepEqual(a.asked, [])
    const b = setup(() => Promise.resolve(tracked('delivered', { deliveredAt: '2026-11-20T14:00:00Z' })))
    await b.gate.check({ orderKey: KEY_2, proof: LINK, notBefore: CLAIMED })
    assert.deepEqual(b.asked, [])
  })
})
