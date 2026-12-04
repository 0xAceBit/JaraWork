/**
 * Run with: node --test server/proofGate.test.ts
 * The proof gate client runs inside the live agent's release loop, so the properties that matter are: it never
 * throws, it never believes the gate blindly, it never asks twice, and it cannot be made to hammer anything.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createProofGate, sanitizeGateAnswer, type ProofGate } from './proofGate.ts'

const KEY = `0x${'ab'.repeat(32)}`
const KEY2 = `0x${'cd'.repeat(32)}`
const PROOF = JSON.stringify({ type: 'tracking', value: '1Z999AA10123456784', carrier: 'UPS', note: '' })
const SECRET = 'shh-'.repeat(10)

const bodyText = (init: RequestInit | undefined): string => (typeof init?.body === 'string' ? init.body : '')
const answer = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  orderKey: KEY, outcome: 'DEFER_TO_TIMER', code: 'SIMULATED_EVIDENCE', reason: 'Simulated evidence cannot release funds.', kind: 'tracking',
  simulated: true, evidenceHash: 'a'.repeat(64), paid: true, paymentTx: 'b'.repeat(64), checkedAt: '2026-11-30T12:00:00.000Z', ...over,
})
const reply = (status: number, body: unknown = {}): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5))

interface Harness { gate: ProofGate; calls: { url: string; init: RequestInit }[]; clock: { t: number }; logs: string[] }
function harness(handler: (n: number) => Response | Promise<Response>, over: Partial<Parameters<typeof createProofGate>[0]> = {}): Harness {
  const calls: { url: string; init: RequestInit }[] = []
  const clock = { t: 1_000_000 }
  const logs: string[] = []
  const gate = createProofGate({
    mode: 'shadow', url: 'https://gate.example', secret: SECRET, now: () => clock.t, log: (m) => logs.push(m), backoffMs: [10_000, 20_000],
    fetchFn: (url, init) => {
      calls.push({ url: typeof url === 'string' ? url : url instanceof URL ? url.href : url.url, init: init ?? {} })
      return Promise.resolve(handler(calls.length))
    },
    ...over,
  })
  return { gate, calls, clock, logs }
}

void describe('when it must do nothing', () => {
  void it('does nothing in the default mode, and without an address or a secret', async () => {
    for (const over of [{ mode: 'off' as const }, { url: '' }, { secret: '' }]) {
      const h = harness(() => reply(200, answer()), over)
      h.gate.schedule(KEY, PROOF)
      await settle()
      assert.equal(h.calls.length, 0, JSON.stringify(over))
      assert.equal(h.gate.snapshot().active, false)
    }
  })

  void it('ignores a malformed order key or proof', async () => {
    const h = harness(() => reply(200, answer()))
    for (const [k, p] of [['nope', PROOF], [KEY, ''], [KEY, '   '], [KEY, 'x'.repeat(1025)], [`0x${'zz'.repeat(32)}`, PROOF]] as const) h.gate.schedule(k, p)
    h.gate.schedule(KEY, 5 as unknown as string)
    await settle()
    assert.equal(h.calls.length, 0)
  })
})

void describe('asking once and keeping the answer', () => {
  void it('sends the secret and the proof to the gate, and stores the answer', async () => {
    const h = harness(() => reply(200, answer()))
    h.gate.schedule(KEY, PROOF)
    await settle()
    assert.equal(h.calls.length, 1)
    assert.equal(h.calls[0]?.url, 'https://gate.example/gate/check')
    const headers = h.calls[0]?.init.headers as Record<string, string>
    assert.equal(headers.authorization, `Bearer ${SECRET}`)
    assert.deepEqual(JSON.parse(bodyText(h.calls[0]?.init)), { orderKey: KEY, proof: PROOF })
    const record = h.gate.get(KEY)
    assert.equal(record?.outcome, 'DEFER_TO_TIMER')
    assert.equal(record?.paid, true)
    assert.equal(h.gate.snapshot().recorded, 1)
  })

  void it('never asks twice about the same order, even when scheduled over and over', async () => {
    const h = harness(() => reply(200, answer()))
    for (let i = 0; i < 5; i += 1) h.gate.schedule(KEY, PROOF)
    await settle()
    for (let i = 0; i < 5; i += 1) h.gate.schedule(KEY, PROOF)
    await settle()
    assert.equal(h.calls.length, 1)
  })

  void it('looks the order up case-insensitively', async () => {
    const h = harness(() => reply(200, answer()))
    h.gate.schedule(KEY.toUpperCase().replace('0X', '0x'), PROOF)
    await settle()
    assert.ok(h.gate.get(KEY) !== undefined)
  })

  void it('keeps an answer the gate served from its own memory, and evicts the oldest past the cap', async () => {
    const h = harness(() => reply(200, answer({ paid: false, cached: true })), { maxRecords: 2 })
    h.gate.schedule(KEY, PROOF)
    await settle()
    assert.ok(h.gate.get(KEY) !== undefined, 'a cached answer is final')
    h.gate.schedule(KEY2, PROOF)
    h.gate.schedule(`0x${'ef'.repeat(32)}`, PROOF)
    await settle()
    assert.equal(h.gate.snapshot().recorded, 2)
    assert.equal(h.gate.get(KEY), undefined, 'the oldest was evicted')
  })
})

void describe('it does not believe the gate blindly', () => {
  void it('shortens and cleans text, and drops fields that are not what they claim to be', async () => {
    const h = harness(() => reply(200, answer({ reason: `<script>alert(1)</script>\u0000\u0007${'x'.repeat(5000)}`, kind: 'banana', evidenceHash: 'not-a-hash', paymentTx: 'zz', simulated: 'yes' })))
    h.gate.schedule(KEY, PROOF)
    await settle()
    const r = h.gate.get(KEY)
    assert.ok(r !== undefined)
    assert.ok((r?.reason.length ?? 0) <= 300)
    // eslint-disable-next-line no-control-regex
    assert.ok(!/[\u0000-\u001f\u007f]/.test(r?.reason ?? ''))
    assert.equal(r?.kind, undefined)
    assert.equal(r?.evidenceHash, undefined)
    assert.equal(r?.paymentTx, undefined)
    assert.equal(r?.simulated, undefined)
  })

  void it('rejects an answer with an unknown outcome or a malformed code, and tries again later', async () => {
    for (const bad of [answer({ outcome: 'RELEASE_EVERYTHING' }), answer({ code: 'lower case' }), answer({ code: 5 }), answer({ reason: 5 }), 'a string', null, []]) {
      const h = harness(() => reply(200, bad))
      h.gate.schedule(KEY, PROOF)
      await settle()
      assert.equal(h.gate.get(KEY), undefined)
      assert.equal(h.gate.snapshot().recorded, 0)
    }
  })

  void it('sanitizeGateAnswer returns null for anything that is not an object', () => {
    for (const x of [null, undefined, 5, 'x', true]) assert.equal(sanitizeGateAnswer(x, KEY, 1), null)
  })
})

void describe('failures and patience', () => {
  void it('does not keep an answer that was not paid for (an outage, a refusal), and tries again after a wait', async () => {
    let n = 0
    const h = harness(() => (++n === 1 ? reply(200, answer({ paid: false, code: 'VALIDATOR_HASH_MISMATCH', outcome: 'DEFER_TO_TIMER' })) : reply(200, answer())))
    h.gate.schedule(KEY, PROOF)
    await settle()
    assert.equal(h.gate.get(KEY), undefined, 'a refusal is not a final answer')
    h.gate.schedule(KEY, PROOF)
    await settle()
    assert.equal(h.calls.length, 1, 'too soon to ask again')
    h.clock.t += 10_001
    h.gate.schedule(KEY, PROOF)
    await settle()
    assert.equal(h.calls.length, 2)
    assert.ok(h.gate.get(KEY) !== undefined)
  })

  void it('gives up after a fixed number of attempts, each after a longer wait', async () => {
    const h = harness(() => reply(503))
    h.gate.schedule(KEY, PROOF)
    await settle()
    for (const wait of [10_001, 20_001, 20_001, 20_001, 999_999]) {
      h.clock.t += wait
      h.gate.schedule(KEY, PROOF)
      await settle()
    }
    assert.equal(h.calls.length, 3, 'one try plus two retries, then never again')
  })

  void it('stops asking for an hour if the gate refuses the secret, and never logs the secret', async () => {
    const h = harness(() => reply(401, { error: 'unauthorized' }))
    h.gate.schedule(KEY, PROOF)
    await settle()
    h.gate.schedule(KEY2, PROOF)
    await settle()
    assert.equal(h.calls.length, 1, 'a different order does not cause another doomed request')
    h.clock.t += 3_600_001
    h.gate.schedule(KEY2, PROOF)
    await settle()
    assert.equal(h.calls.length, 2, 'it tries again after the pause')
    assert.ok(!h.logs.join('\n').includes(SECRET), 'the secret is never logged')
    assert.ok(h.logs.some((m) => m.includes('PROOF_GATE_SECRET')), 'the log says what to check')
  })

  void it('waits ten minutes after being rate limited', async () => {
    const h = harness(() => reply(429))
    h.gate.schedule(KEY, PROOF)
    await settle()
    h.clock.t += 9 * 60_000
    h.gate.schedule(KEY, PROOF)
    await settle()
    assert.equal(h.calls.length, 1)
    h.clock.t += 2 * 60_000
    h.gate.schedule(KEY, PROOF)
    await settle()
    assert.equal(h.calls.length, 2)
  })

  void it('times out a gate that never answers, without throwing', async () => {
    const h = harness(() => new Promise<Response>(() => undefined), {
      timeoutMs: 20,
      fetchFn: (_url, init) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))),
    })
    h.gate.schedule(KEY, PROOF)
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(h.gate.snapshot().pending, 0)
    assert.ok(h.logs.some((m) => m.includes('timed out')))
  })
})

void describe('it can never disturb the release loop', () => {
  void it('does not throw when the network call throws, rejects, or returns garbage', async () => {
    const throwing = createProofGate({ mode: 'shadow', url: 'https://g.example', secret: SECRET, fetchFn: () => { throw new Error('sync boom') } })
    const rejecting = createProofGate({ mode: 'shadow', url: 'https://g.example', secret: SECRET, fetchFn: () => Promise.reject(new Error('async boom')) })
    const garbage = createProofGate({ mode: 'shadow', url: 'https://g.example', secret: SECRET, fetchFn: () => Promise.resolve(new Response('<html>not json</html>', { status: 200 })) })
    for (const gate of [throwing, rejecting, garbage]) {
      assert.doesNotThrow(() => gate.schedule(KEY, PROOF))
      await settle()
      assert.equal(gate.get(KEY), undefined)
    }
  })

  void it('does not throw or crash even if the logger itself throws', async () => {
    const h = harness(() => reply(503), { log: () => { throw new Error('logger broke') } })
    assert.doesNotThrow(() => h.gate.schedule(KEY, PROOF))
    await settle()
    assert.equal(h.gate.snapshot().pending, 0, 'the order is not left stuck as pending')
  })

  void it('runs only one request at a time per order', async () => {
    let release: (r: Response) => void = () => undefined
    const h = harness(() => new Promise<Response>((resolve) => { release = resolve }))
    h.gate.schedule(KEY, PROOF)
    h.gate.schedule(KEY, PROOF)
    h.gate.schedule(KEY, PROOF)
    await settle()
    assert.equal(h.calls.length, 1)
    assert.equal(h.gate.snapshot().pending, 1)
    release(reply(200, answer()))
    await settle()
    assert.equal(h.gate.snapshot().pending, 0)
  })
})

void describe('the claim time, and a finding made without paying', () => {
  const sent = (h: Harness): Record<string, unknown> => JSON.parse(bodyText(h.calls[0]?.init)) as Record<string, unknown>

  void it('passes the claim time on as a clean ISO time, and leaves it out when it is missing or not a date', async () => {
    const withTime = harness(() => reply(200, answer()))
    withTime.gate.schedule(KEY, PROOF, '2026-12-03T09:00:00+01:00')
    await settle()
    assert.equal(sent(withTime).notBefore, '2026-12-03T08:00:00.000Z')

    for (const bad of [undefined, 'yesterday', '', 'x'.repeat(60)]) {
      const h = harness(() => reply(200, answer()))
      h.gate.schedule(KEY, PROOF, bad)
      await settle()
      assert.equal(h.calls.length, 1, `still asked: ${String(bad)}`)
      assert.ok(!('notBefore' in sent(h)), `left out: ${String(bad)}`)
    }
  })

  void it('records "delivered before the order was claimed" even though nothing was paid, because it is a final finding', async () => {
    const found = answer({ outcome: 'FLAG_FOR_REVIEW', code: 'DELIVERED_BEFORE_ORDER', reason: 'The carrier reports this parcel as delivered before the order was claimed.', simulated: false, paid: false, paymentTx: undefined })
    const h = harness(() => reply(200, found))
    h.gate.schedule(KEY, PROOF, '2026-12-03T08:00:00Z')
    await settle()
    const record = h.gate.get(KEY)
    assert.equal(record?.code, 'DELIVERED_BEFORE_ORDER')
    assert.equal(record?.outcome, 'FLAG_FOR_REVIEW')
    assert.equal(record?.paid, false)
    h.gate.schedule(KEY, PROOF, '2026-12-03T08:00:00Z')
    await settle()
    assert.equal(h.calls.length, 1, 'asked once')
  })

  void it('still treats any OTHER unpaid answer as "try again later"', async () => {
    const h = harness(() => reply(200, answer({ outcome: 'DEFER_TO_TIMER', code: 'GATE_ERROR', paid: false, paymentTx: undefined, evidenceHash: undefined })))
    h.gate.schedule(KEY, PROOF, '2026-12-03T08:00:00Z')
    await settle()
    assert.equal(h.gate.get(KEY), undefined)
  })
})

void describe('orders the validator cannot answer finally yet', () => {
  const notYet = (): Response => reply(200, answer({ outcome: 'DEFER_TO_TIMER', code: 'NOT_CONFIRMED', reason: 'The carrier reports the parcel is not delivered yet.', paid: false, paymentTx: undefined, evidenceHash: undefined, simulated: false }))

  void it('keeps asking across the 24 hours before the timer: after 5 min, 20 min, 1 h, 3 h, 6 h and 12 h, and then stops', async () => {
    const h = harness(() => notYet(), { backoffMs: undefined })
    const minute = 60_000
    const waits = [5 * minute, 20 * minute, 60 * minute, 180 * minute, 360 * minute, 720 * minute]
    h.gate.schedule(KEY, PROOF)
    await settle()
    assert.equal(h.calls.length, 1)
    for (const [i, wait] of waits.entries()) {
      h.clock.t += wait - 1000
      h.gate.schedule(KEY, PROOF)
      await settle()
      assert.equal(h.calls.length, i + 1, `too early after ${wait / minute} minutes`)
      h.clock.t += 1000
      h.gate.schedule(KEY, PROOF)
      await settle()
      assert.equal(h.calls.length, i + 2, `asked again after ${wait / minute} minutes`)
    }
    h.clock.t += 1000 * 3600 * 100
    h.gate.schedule(KEY, PROOF)
    await settle()
    assert.equal(h.calls.length, 7, 'seven asks at most, then it leaves the order to the timer')
  })

  void it('counts the order as awaiting a result while it is being retried, and not once it has an answer or has been given up on', async () => {
    let n = 0
    const h = harness(() => (++n < 3 ? notYet() : reply(200, answer())), { backoffMs: [10_000, 20_000] })
    assert.equal(h.gate.snapshot().waiting, 0)
    h.gate.schedule(KEY, PROOF)
    await settle()
    assert.deepEqual({ recorded: h.gate.snapshot().recorded, waiting: h.gate.snapshot().waiting }, { recorded: 0, waiting: 1 })
    h.clock.t += 10_000
    h.gate.schedule(KEY, PROOF)
    await settle()
    assert.equal(h.gate.snapshot().waiting, 1)
    h.clock.t += 20_000
    h.gate.schedule(KEY, PROOF)
    await settle()
    assert.deepEqual({ recorded: h.gate.snapshot().recorded, waiting: h.gate.snapshot().waiting }, { recorded: 1, waiting: 0 })

    const g = harness(() => notYet(), { backoffMs: [10_000] })
    g.gate.schedule(KEY, PROOF); await settle()
    g.clock.t += 10_000; g.gate.schedule(KEY, PROOF); await settle()
    assert.equal(g.gate.snapshot().waiting, 0, 'given up on: left to the timer')
  })
})
