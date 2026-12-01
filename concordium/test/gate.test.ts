/**
 * The gate: one decision per delivery proof, paid once, never remembered when it should not be.
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { Payer } from '../src/buyer/decide.ts'
import { PaidLog } from '../src/buyer/paidLog.ts'
import type { VerifyResult } from '../src/buyer/verifyValidator.ts'
import { createGate, GateResultStore, orderRefFor, parseGateRequest, type Gate } from '../src/gate/gate.ts'
import { createStubProbes, type Probes } from '../src/service/probes.ts'
import { createRealProbes, type Fetcher } from '../src/service/realProbes.ts'
import { validateDeliveryProof } from '../src/service/validate.ts'

const KEY_A = `0x${'ab'.repeat(32)}`
const KEY_B = `0x${'cd'.repeat(32)}`
const TX = 'f'.repeat(64)
const env = (type: string, value: string, carrier = ''): string => JSON.stringify({ type, value, carrier, note: '' })
const UPS = env('tracking', '1Z999AA10123456784', 'UPS')
const VERIFIED: VerifyResult = { ok: true, validator: { badge: 'B', tokenId: '1', owner: 'o', agentUri: 'u', metadataHash: 'h', wallet: 'w', endpoint: 'https://validator.example/mcp' } }
const REFUSED: VerifyResult = { ok: false, code: 'HASH_MISMATCH', reason: 'card does not match', retryable: false, step: '4' }

/** A link probe that answers 200 without touching the network. */
const OK_IO: Fetcher = { resolve: () => Promise.resolve(['93.184.216.34']), request: () => Promise.resolve({ status: 200 }) }

function fixture(options: { verify?: () => Promise<VerifyResult>; probes?: Probes; resultsFile?: string | null; throwOnPay?: boolean } = {}): { gate: Gate; calls: string[]; verifies: { n: number }; busy: { max: number } } {
  const probes = options.probes ?? createStubProbes()
  const calls: string[] = []
  const verifies = { n: 0 }
  const busy = { now: 0, max: 0 }
  const payer: Payer = {
    validate: async (proof, orderRef) => {
      calls.push(orderRef ?? '')
      busy.now += 1
      busy.max = Math.max(busy.max, busy.now)
      await new Promise((resolve) => setTimeout(resolve, 5))
      busy.now -= 1
      if (options.throwOnPay === true) throw new Error('network down')
      const verdict = await validateDeliveryProof({ proof, orderRef }, probes)
      return { verdict: { ...verdict }, paymentMade: true, settlement: { transaction: TX, success: true }, refusedByBuyer: null }
    },
  }
  const gate = createGate({
    badge: 'B',
    verify: () => {
      verifies.n += 1
      return (options.verify ?? (() => Promise.resolve(VERIFIED)))()
    },
    payerFor: () => payer,
    paidLog: new PaidLog(null),
    results: new GateResultStore(options.resultsFile ?? null),
  })
  return { gate, calls, verifies, busy }
}

void describe('parseGateRequest', () => {
  void it('accepts a well-formed request and lower-cases the key', () => {
    const r = parseGateRequest({ orderKey: `0x${'AB'.repeat(32)}`, proof: UPS })
    assert.equal(r.ok, true)
    if (r.ok) assert.equal(r.value.orderKey, KEY_A)
  })

  void it('refuses everything else with a reason', () => {
    for (const body of [null, 5, 'x', [], {}, { orderKey: KEY_A }, { proof: UPS }, { orderKey: '0x12', proof: UPS }, { orderKey: `0x${'zz'.repeat(32)}`, proof: UPS }, { orderKey: KEY_A, proof: '' }, { orderKey: KEY_A, proof: '   ' }, { orderKey: KEY_A, proof: 'x'.repeat(1025) }, { orderKey: 5, proof: UPS }, { orderKey: KEY_A, proof: 5 }]) {
      const r = parseGateRequest(body)
      assert.equal(r.ok, false, JSON.stringify(body)?.slice(0, 60))
      if (!r.ok) assert.ok(r.reason.length > 0)
    }
  })

  void it('derives a short, stable reference from the key', () => {
    assert.equal(orderRefFor(KEY_A), `o-${'ab'.repeat(20)}`)
    assert.match(orderRefFor(KEY_A), /^[A-Za-z0-9._:-]{1,64}$/)
  })
})

void describe('the gate decides, pays once and remembers only paid answers', () => {
  void it('a real tracking number from the stub carrier is paid for and deferred, because simulated evidence cannot release', async () => {
    const f = fixture()
    const r = await f.gate.check({ orderKey: KEY_A, proof: UPS })
    assert.equal(r.outcome, 'DEFER_TO_TIMER')
    assert.equal(r.code, 'SIMULATED_EVIDENCE')
    assert.equal(r.kind, 'tracking')
    assert.equal(r.simulated, true)
    assert.equal(r.paid, true)
    assert.equal(r.paymentTx, TX)
    assert.match(r.evidenceHash ?? '', /^[0-9a-f]{64}$/)
    assert.equal(f.calls.length, 1)
  })

  void it('a bad check digit is flagged, and free text is flagged', async () => {
    const f = fixture()
    const bad = await f.gate.check({ orderKey: KEY_A, proof: env('tracking', 'RR123456784US', 'Other') })
    assert.equal(bad.outcome, 'FLAG_FOR_REVIEW')
    assert.equal(bad.code, 'INVALID_FORMAT')
    const text = await f.gate.check({ orderKey: KEY_B, proof: env('text', 'left it with the neighbour') })
    assert.equal(text.outcome, 'FLAG_FOR_REVIEW')
    assert.equal(text.code, 'NOT_VERIFIABLE')
    assert.equal(text.kind, 'text')
  })

  void it('a link that responds is paid for and deferred, because availability is not delivery', async () => {
    const f = fixture({ probes: createRealProbes(OK_IO) })
    const r = await f.gate.check({ orderKey: KEY_A, proof: env('url', 'https://example.com/proof') })
    assert.equal(r.outcome, 'DEFER_TO_TIMER')
    assert.equal(r.code, 'AVAILABILITY_ONLY')
    assert.equal(r.simulated, false)
  })

  void it('asking again about the same order is answered from memory and never pays twice', async () => {
    const f = fixture()
    const first = await f.gate.check({ orderKey: KEY_A, proof: UPS })
    const again = await f.gate.check({ orderKey: KEY_A, proof: UPS })
    assert.equal(f.calls.length, 1, 'only one paid call')
    assert.equal(again.cached, true)
    assert.equal(again.paid, false, 'the repeat caused no payment')
    assert.equal(again.evidenceHash, first.evidenceHash)
    assert.equal(again.paymentTx, first.paymentTx, 'it still points at the payment that bought the answer')
  })

  void it('a different proof for the same order is a new question', async () => {
    const f = fixture()
    await f.gate.check({ orderKey: KEY_A, proof: UPS })
    await f.gate.check({ orderKey: KEY_A, proof: env('tracking', 'RR123456785US', 'Other') })
    assert.equal(f.calls.length, 2)
  })

  void it('an unverifiable validator means no payment, and nothing is remembered so a later ask can succeed', async () => {
    let healthy = false
    const f = fixture({ verify: () => Promise.resolve(healthy ? VERIFIED : REFUSED) })
    const first = await f.gate.check({ orderKey: KEY_A, proof: UPS })
    assert.equal(first.outcome, 'DEFER_TO_TIMER')
    assert.match(first.code, /^VALIDATOR_/)
    assert.equal(first.paid, false)
    assert.equal(f.calls.length, 0, 'the payer was never asked')
    healthy = true
    const second = await f.gate.check({ orderKey: KEY_A, proof: UPS })
    assert.equal(second.paid, true, 'the retry went through')
    assert.equal(f.verifies.n, 2, 'it verified again instead of reusing the refusal')
  })

  void it('a payment failure is reported and not remembered', async () => {
    const f = fixture({ throwOnPay: true })
    const r = await f.gate.check({ orderKey: KEY_A, proof: UPS })
    assert.equal(r.outcome, 'DEFER_TO_TIMER')
    assert.equal(r.code, 'CALL_FAILED')
    assert.equal(r.paid, false)
    await f.gate.check({ orderKey: KEY_A, proof: UPS })
    assert.equal(f.calls.length, 2, 'it was allowed to try again')
  })

  void it('an unexpected error becomes a safe answer, never an exception', async () => {
    const f = fixture({ verify: () => Promise.reject(new Error('boom with a secret inside')) })
    const r = await f.gate.check({ orderKey: KEY_A, proof: UPS })
    assert.equal(r.code, 'GATE_ERROR')
    assert.equal(r.outcome, 'DEFER_TO_TIMER')
    assert.ok(!JSON.stringify(r).includes('secret inside'), 'the error text is not passed on')
  })

  void it('runs checks strictly one at a time, so two payments never collide', async () => {
    const f = fixture()
    await Promise.all([KEY_A, KEY_B, `0x${'ef'.repeat(32)}`].map((orderKey) => f.gate.check({ orderKey, proof: UPS })))
    assert.equal(f.calls.length, 3)
    assert.equal(f.busy.max, 1, 'never more than one payment in flight')
  })

  void it('remembers paid answers across a restart when given a file', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'gate-')), 'results.jsonl')
    const before = fixture({ resultsFile: file })
    await before.gate.check({ orderKey: KEY_A, proof: UPS })
    const after = fixture({ resultsFile: file })
    const r = await after.gate.check({ orderKey: KEY_A, proof: UPS })
    assert.equal(r.cached, true)
    assert.equal(after.calls.length, 0, 'a restart does not pay again')
  })
})
