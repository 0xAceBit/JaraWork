import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createStubProbes } from '../src/service/probes.ts'
import { validateDeliveryProof } from '../src/service/validate.ts'
import { createLookupBudget, freshFor, withCache } from '../src/tracking/cache.ts'
import { trackingCarrierLookup } from '../src/tracking/lookup.ts'
import { createSimulatedTracking } from '../src/tracking/simulated.ts'
import type { TrackingInfo, TrackingService, TrackingState } from '../src/tracking/types.ts'

const info = (state: TrackingState, over: Partial<TrackingInfo> = {}): TrackingInfo => ({
  number: 'X', state, carrier: null, deliveredAt: null, lastEvent: null, events: [], live: true, source: '17TRACK', fetchedAt: '2026-12-03T10:00:00.000Z', ...over,
})

function counting(answer: (n: string) => TrackingInfo) {
  const calls: string[] = []
  const service: TrackingService = { live: true, track: (n, h) => { calls.push(`${n}|${h ?? ''}`); return Promise.resolve(answer(n)) } }
  return { service, calls }
}

void describe('how long an answer stays fresh', () => {
  void it('keeps final answers long and re-checks uncertain ones soon', () => {
    assert.ok(freshFor('delivered') >= 24 * 3_600_000)
    assert.ok(freshFor('in_transit') <= 15 * 60_000)
    assert.ok(freshFor('pending') <= 60_000)
    assert.ok(freshFor('unavailable') <= 30_000)
  })
})

void describe('the cache', () => {
  void it('asks the provider once, then serves from memory until the answer is stale', async () => {
    let t = 0
    const { service, calls } = counting(() => info('in_transit'))
    const cached = withCache(service, { now: () => t })
    await cached.track('RR123456789CN', 'UPS')
    await cached.track('rr 123456789-cn', 'ups')
    assert.equal(calls.length, 1, 'same number and carrier, different spelling')
    t += 16 * 60_000
    await cached.track('RR123456789CN', 'UPS')
    assert.equal(calls.length, 2, 'stale after 15 minutes')
  })

  void it('re-checks "pending" after a minute, so a new parcel is not stuck', async () => {
    let t = 0
    const { service, calls } = counting(() => info('pending'))
    const cached = withCache(service, { now: () => t })
    await cached.track('RR123456789CN')
    t += 30_000
    await cached.track('RR123456789CN')
    assert.equal(calls.length, 1)
    t += 31_000
    await cached.track('RR123456789CN')
    assert.equal(calls.length, 2)
  })

  void it('shares one provider call between simultaneous askers', async () => {
    const { service, calls } = counting(() => info('delivered'))
    const cached = withCache(service)
    await Promise.all([cached.track('RR123456789CN'), cached.track('RR123456789CN'), cached.track('RR123456789CN')])
    assert.equal(calls.length, 1)
  })

  void it('keeps a different carrier hint separate, reports what it holds, and stays bounded', async () => {
    const { service, calls } = counting(() => info('delivered'))
    const cached = withCache(service, { maxEntries: 2 })
    await cached.track('AAAAAA1', 'UPS')
    await cached.track('AAAAAA1', 'FedEx')
    assert.equal(calls.length, 2)
    assert.equal(cached.has('AAAAAA1', 'UPS'), true)
    await cached.track('BBBBBB2')
    assert.equal(cached.has('AAAAAA1', 'UPS'), false, 'the oldest entry made room')
    assert.equal(cached.has('NEVERASKED'), false)
  })
})

void describe('the daily allowance for brand-new numbers', () => {
  void it('lets known numbers through, counts each new number once, and stops at the limit', () => {
    const budget = createLookupBudget(2)
    assert.equal(budget.allow('AAAAAA1', false), true)
    assert.equal(budget.allow('AAAAAA1', false), true, 'the same number again does not count twice')
    assert.equal(budget.allow('BBBBBB2', false), true)
    assert.equal(budget.allow('CCCCCC3', false), false, 'a third new number is refused')
    assert.equal(budget.allow('CCCCCC3', true), true, 'but a number already held is free')
    assert.equal(budget.remaining(), 0)
  })

  void it('starts afresh the next UTC day', () => {
    let t = Date.parse('2026-12-03T23:59:00Z')
    const budget = createLookupBudget(1, () => t)
    assert.equal(budget.allow('AAAAAA1', false), true)
    assert.equal(budget.allow('BBBBBB2', false), false)
    t = Date.parse('2026-12-04T00:01:00Z')
    assert.equal(budget.allow('BBBBBB2', false), true)
  })
})

void describe('the simulated fallback', () => {
  void it('knows only the demo numbers, and says so on every answer', async () => {
    const sim = createSimulatedTracking()
    const known = await sim.track('1Z999AA10123456784')
    assert.equal(known.state, 'delivered')
    assert.equal(known.live, false)
    assert.equal(known.source, 'simulated')
    assert.match(known.note ?? '', /Demo data/)
    const unknown = await sim.track('RR123456789CN')
    assert.equal(unknown.state, 'unavailable')
    assert.match(unknown.note ?? '', /not switched on/)
    assert.equal(unknown.live, false)
  })
})

void describe('the validator reading a tracking service', () => {
  const lookupFor = (state: TrackingState, over: Partial<TrackingInfo> = {}, live = true) => trackingCarrierLookup({ live, track: () => Promise.resolve(info(state, over, )) })

  void it('maps every state to what the validator needs', async () => {
    const table: [TrackingState, string][] = [['delivered', 'delivered'], ['out_for_delivery', 'in_transit'], ['available_for_pickup', 'in_transit'], ['in_transit', 'in_transit'], ['info_received', 'in_transit'], ['delivery_failed', 'in_transit'], ['exception', 'in_transit'], ['expired', 'in_transit'], ['pending', 'pending'], ['needs_more_info', 'pending'], ['unavailable', 'unavailable']]
    for (const [state, expected] of table) assert.equal((await lookupFor(state).lookup('X', '')).status, expected, state)
  })

  void it('carries the delivery time, and is labelled simulated only when the service is', async () => {
    const live = lookupFor('delivered', { deliveredAt: '2026-12-02T14:03:00Z' })
    assert.equal(live.simulated, false)
    assert.deepEqual(await live.lookup('X', ''), { status: 'delivered', deliveredOn: '2026-12-02', deliveredAt: '2026-12-02T14:03:00Z' })
    assert.equal(lookupFor('delivered', {}, false).simulated, true)
  })

  void it('turns a LIVE delivered answer into a verdict that is not simulated', async () => {
    const proof = JSON.stringify({ type: 'tracking', value: '1Z999AA10123456784', carrier: 'UPS', note: '' })
    const probes = { ...createStubProbes(), carrier: lookupFor('delivered', { deliveredAt: '2026-12-02T14:03:00Z' }) }
    const verdict = await validateDeliveryProof({ proof }, probes)
    assert.equal(verdict.verdict, 'pass')
    assert.equal(verdict.simulated, false)
    assert.doesNotMatch(verdict.reason, /simulated/i)
  })

  void it('treats in transit, pending and unavailable as not confirmed, retryable, and therefore not charged', async () => {
    const proof = JSON.stringify({ type: 'tracking', value: '1Z999AA10123456784', carrier: 'UPS', note: '' })
    for (const state of ['in_transit', 'pending', 'unavailable'] as const) {
      const verdict = await validateDeliveryProof({ proof }, { ...createStubProbes(), carrier: lookupFor(state) })
      assert.equal(verdict.verdict, 'fail', state)
      assert.equal(verdict.code, 'NOT_CONFIRMED', state)
      assert.equal(verdict.retryable, true, state)
    }
  })
})
