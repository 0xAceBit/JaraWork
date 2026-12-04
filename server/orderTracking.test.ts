import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createOrderTracking } from './orderTracking.ts'

const SECRET = 'agent-side-secret-0123456789abcdef0123456789'
const URL_BASE = 'https://validator.example'
const KEY = `0x${'ab'.repeat(32)}`
const KEY2 = `0x${'cd'.repeat(32)}`
const KEY3 = `0x${'ef'.repeat(32)}`
const TRACKING = JSON.stringify({ type: 'tracking', value: '1Z999AA10123456784', carrier: 'UPS', note: '' })

const view = (over: Record<string, unknown> = {}) => ({ number: 'X', state: 'in_transit', carrier: 'UPS', deliveredAt: null, lastEvent: null, events: [], live: true, source: '17TRACK', fetchedAt: '2026-12-03T10:00:00Z', ...over })

interface Gate { status?: number; body?: unknown; throws?: boolean }

function harness(over: { proof?: string | null | (() => Promise<string | null>); gate?: Gate | ((n: number) => Gate); url?: string; secret?: string; maxPerMinute?: number } = {}) {
  let t = 1_000_000
  const reads: string[] = []
  const calls: { url: string; auth: string | null; body: Record<string, unknown> }[] = []
  const logs: string[] = []
  const fetchFn: typeof fetch = (input, init) => {
    calls.push({ url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, auth: new Headers(init?.headers).get('authorization'), body: JSON.parse(typeof init?.body === 'string' ? init.body : '') as Record<string, unknown> })
    const g = typeof over.gate === 'function' ? over.gate(calls.length) : (over.gate ?? { body: view() })
    if (g.throws) return Promise.reject(new Error('down'))
    return Promise.resolve(new Response(JSON.stringify(g.body ?? {}), { status: g.status ?? 200 }))
  }
  const tracking = createOrderTracking({
    url: over.url ?? URL_BASE, secret: over.secret ?? SECRET, fetchFn, now: () => t, maxPerMinute: over.maxPerMinute ?? 60,
    readProof: (key) => { reads.push(key); return typeof over.proof === 'function' ? over.proof() : Promise.resolve(over.proof === undefined ? TRACKING : over.proof) },
    log: (m) => { logs.push(m) },
  })
  return { tracking, reads, calls, logs, advance: (ms: number) => { t += ms } }
}

void describe('order tracking in the agent', () => {
  void it('is off, and says so, when the validator service is not configured', async () => {
    for (const cfg of [{ url: '' }, { secret: '' }]) {
      const h = harness(cfg)
      assert.equal(h.tracking.enabled, false)
      const r = await h.tracking.get(KEY)
      assert.equal(r.status, 404)
      assert.equal(h.reads.length + h.calls.length, 0)
    }
  })

  void it('refuses anything that is not an order key before reading or asking anything', async () => {
    const h = harness()
    for (const bad of ['', 'not-a-key', '0x1234', `0x${'zz'.repeat(32)}`, '1Z999AA10123456784', `${KEY}00`]) assert.equal((await h.tracking.get(bad)).status, 400, bad)
    assert.equal(h.reads.length + h.calls.length, 0)
  })

  void it('reads the order, asks the validator with the secret, and returns a clean status', async () => {
    const h = harness({ gate: { body: view({ state: 'delivered', deliveredAt: '2026-12-02T14:03:00Z' }) } })
    const r = await h.tracking.get(KEY.toUpperCase().replace('0X', '0x'))
    assert.equal(r.status, 200)
    assert.equal((r.body as { state: string }).state, 'delivered')
    assert.equal(h.calls[0]?.url, `${URL_BASE}/gate/track`)
    assert.equal(h.calls[0]?.auth, `Bearer ${SECRET}`)
    assert.deepEqual(h.calls[0]?.body, { number: '1Z999AA10123456784', carrier: 'UPS' })
  })

  void it('remembers a delivered parcel for an hour and anything else for five minutes', async () => {
    const d = harness({ gate: { body: view({ state: 'delivered' }) } })
    await d.tracking.get(KEY); d.advance(50 * 60_000); await d.tracking.get(KEY)
    assert.equal(d.calls.length, 1)
    d.advance(11 * 60_000); await d.tracking.get(KEY)
    assert.equal(d.calls.length, 2)
    const m = harness()
    await m.tracking.get(KEY); m.advance(4 * 60_000); await m.tracking.get(KEY)
    assert.equal(m.calls.length, 1)
    m.advance(2 * 60_000); await m.tracking.get(KEY)
    assert.equal(m.calls.length, 2)
  })

  void it('asks only about orders that have a tracking number', async () => {
    for (const proof of [JSON.stringify({ type: 'url', value: 'https://example.com', carrier: '', note: '' }), 'delivered to the front door', JSON.stringify({ type: 'ipfs', value: 'x', carrier: '', note: '' })]) {
      const h = harness({ proof })
      const r = await h.tracking.get(KEY)
      assert.equal(r.status, 404)
      assert.match(JSON.stringify(r.body), /no tracking number/)
      assert.equal(h.calls.length, 0, 'nothing was sent to the validator')
    }
  })

  void it('does not ask for an order with no proof, and remembers that for a minute', async () => {
    const h = harness({ proof: null })
    assert.equal((await h.tracking.get(KEY)).status, 404)
    await h.tracking.get(KEY)
    assert.equal(h.reads.length, 1)
    assert.equal(h.calls.length, 0)
  })

  void it('hides every upstream failure behind one plain message, and does not remember failures', async () => {
    const cases: Gate[] = [{ status: 500 }, { status: 503 }, { throws: true }, { body: { state: 'teleported' } }, { body: 'junk' }]
    for (const gate of cases) {
      const h = harness({ gate })
      const r = await h.tracking.get(KEY)
      assert.equal(r.status, 502, JSON.stringify(gate))
      assert.match(JSON.stringify(r.body), /not available right now/)
      await h.tracking.get(KEY)
      assert.equal(h.calls.length, 2, 'a failure is retried, not remembered')
    }
    const broken = harness({ proof: () => Promise.reject(new Error('rpc down')) })
    assert.equal((await broken.tracking.get(KEY)).status, 502)
  })

  void it('logs a refused secret for the operator without revealing it', async () => {
    for (const status of [401, 404]) {
      const h = harness({ gate: { status } })
      const r = await h.tracking.get(KEY)
      assert.equal(r.status, 502)
      assert.equal(h.logs.length, 1)
      assert.match(h.logs[0] ?? '', /PROOF_GATE_URL and PROOF_GATE_SECRET/)
      assert.ok(!h.logs.join().includes(SECRET) && !JSON.stringify(r.body).includes(SECRET))
    }
  })

  void it('rebuilds the answer, so hostile text and extra fields from upstream cannot get through', async () => {
    const evil = `<img src=x onerror=alert(1)>${'Z'.repeat(400)}\u0007`
    const h = harness({ gate: { body: view({ carrier: evil, note: evil, secret: 'x', lastEvent: { at: 'nope', text: evil, place: evil }, events: Array.from({ length: 40 }, () => ({ at: null, text: 'step', place: null })) }) } })
    const body = (await h.tracking.get(KEY)).body as Record<string, unknown>
    assert.ok(!('secret' in body) && !('number' in body))
    assert.ok(String(body.carrier).length <= 60 && String(body.note).length <= 200)
    assert.equal((body.events as unknown[]).length, 8)
    assert.ok(!JSON.stringify(body).includes('\u0007'))
  })

  void it('shares one lookup between simultaneous askers', async () => {
    const h = harness()
    await Promise.all([h.tracking.get(KEY), h.tracking.get(KEY), h.tracking.get(KEY)])
    assert.equal(h.reads.length, 1)
    assert.equal(h.calls.length, 1)
  })

  void it('limits how many different orders can be looked up in a minute', async () => {
    const h = harness({ maxPerMinute: 2 })
    assert.equal((await h.tracking.get(KEY)).status, 200)
    assert.equal((await h.tracking.get(KEY2)).status, 200)
    assert.equal((await h.tracking.get(KEY3)).status, 429)
    assert.equal((await h.tracking.get(KEY)).status, 200, 'an order already held is still served')
    h.advance(61_000)
    assert.equal((await h.tracking.get(KEY3)).status, 200)
  })
})

void describe('the activity signal', () => {
  void it('counts answered lookups and remembers when the last one was, and counts nothing else', async () => {
    const h = harness()
    assert.deepEqual(h.tracking.snapshot(), { enabled: true, served: 0, lastAt: null })
    await h.tracking.get('not-a-key')
    await h.tracking.get(`0x${'00'.repeat(32)}`)
    assert.equal(h.tracking.snapshot().served, 1, 'only the answered lookup counts')
    h.advance(1000)
    await h.tracking.get(KEY)
    const after = h.tracking.snapshot()
    assert.equal(after.served, 2, 'a lookup served from memory still counts as served')
    assert.equal(after.lastAt, 1_001_000)
  })

  void it('reports itself as off when the validator service is not configured, and never counts', async () => {
    const h = harness({ url: '' })
    await h.tracking.get(KEY)
    assert.deepEqual(h.tracking.snapshot(), { enabled: false, served: 0, lastAt: null })
  })

  void it('does not count a failed lookup', async () => {
    const h = harness({ gate: { status: 500 } })
    assert.equal((await h.tracking.get(KEY)).status, 502)
    assert.equal(h.tracking.snapshot().served, 0)
  })
})
