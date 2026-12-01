/**
 * The gate over HTTP: closed unless configured, secret-guarded, size-limited and rate-limited.
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createAppServer } from '../server.mjs'
import { createGate, GateResultStore, type Gate } from '../src/gate/gate.ts'
import { secretMatches } from '../src/gate/gateHttp.ts'
import { cardEndpoint, createGateFromEnv } from '../src/gate/setup.ts'
import { PaidLog } from '../src/buyer/paidLog.ts'
import { createRateLimiter } from '../src/service/rateLimit.ts'
import { createStubProbes } from '../src/service/probes.ts'
import { validateDeliveryProof } from '../src/service/validate.ts'

const SECRET = 's3cret-'.repeat(6)
const KEY = `0x${'ab'.repeat(32)}`
const UPS = JSON.stringify({ type: 'tracking', value: '1Z999AA10123456784', carrier: 'UPS', note: '' })
const cardFile = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'public', 'agent-card.json')

function realGate(): Gate {
  return createGate({
    badge: 'B',
    verify: () => Promise.resolve({ ok: true as const, validator: { badge: 'B', tokenId: '1', owner: 'o', agentUri: 'u', metadataHash: 'h', wallet: 'w', endpoint: 'e' } }),
    payerFor: () => ({ validate: async (proof, orderRef) => ({ verdict: { ...(await validateDeliveryProof({ proof, orderRef }, createStubProbes())) }, paymentMade: true, settlement: { transaction: 'f'.repeat(64), success: true }, refusedByBuyer: null }) }),
    paidLog: new PaidLog(null),
    results: new GateResultStore(null),
  })
}

async function withServer<T>(options: Parameters<typeof createAppServer>[0], run: (url: string) => Promise<T>): Promise<T> {
  const server = createAppServer({ probes: createStubProbes(), ...options })
  await new Promise<void>((resolve) => server.listen(0, resolve))
  try {
    return await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}
const post = (url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(`${url}/gate/check`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) })
const auth = { authorization: `Bearer ${SECRET}` }

void describe('the gate route', () => {
  void it('does not exist unless a gate is configured', async () => {
    await withServer({}, async (url) => {
      assert.equal((await post(url, { orderKey: KEY, proof: UPS }, auth)).status, 404)
      assert.equal((await fetch(`${url}/gate/check`)).status, 404, 'a GET sees the same as a POST')
    })
  })

  void it('refuses anything without the exact secret', async () => {
    await withServer({ gate: { gate: realGate(), secret: SECRET } }, async (url) => {
      const wrongHeaders: Record<string, string>[] = [{}, { authorization: 'Bearer wrong' }, { authorization: SECRET }, { authorization: `Basic ${SECRET}` }, { authorization: `Bearer ${SECRET}x` }, { authorization: 'Bearer ' }]
      for (const headers of wrongHeaders) {
        const r = await post(url, { orderKey: KEY, proof: UPS }, headers)
        assert.equal(r.status, 401, JSON.stringify(headers))
        assert.ok(!(await r.text()).includes(SECRET))
      }
    })
  })

  void it('answers a good request with the decision and nothing secret', async () => {
    await withServer({ gate: { gate: realGate(), secret: SECRET } }, async (url) => {
      const r = await post(url, { orderKey: KEY, proof: UPS }, auth)
      assert.equal(r.status, 200)
      const text = await r.text()
      const body = JSON.parse(text) as Record<string, unknown>
      assert.equal(body.outcome, 'DEFER_TO_TIMER')
      assert.equal(body.paid, true)
      assert.match(String(body.evidenceHash), /^[0-9a-f]{64}$/)
      assert.ok(!text.includes(SECRET), 'the secret never appears in an answer')
    })
  })

  void it('refuses other methods, bad JSON, bad requests and oversized bodies', async () => {
    await withServer({ gate: { gate: realGate(), secret: SECRET } }, async (url) => {
      assert.equal((await fetch(`${url}/gate/check`, { headers: auth })).status, 405)
      assert.equal((await post(url, '{not json', auth)).status, 400)
      assert.equal((await post(url, { orderKey: 'nope', proof: UPS }, auth)).status, 400)
      assert.equal((await post(url, { orderKey: KEY, proof: UPS, pad: 'x'.repeat(9000) }, auth)).status, 413)
    })
  })

  void it('throttles guessing before it checks the secret', async () => {
    const gateLimiter = createRateLimiter({ perKeyLimit: 2, globalLimit: 100, windowMs: 60_000 })
    await withServer({ gate: { gate: realGate(), secret: SECRET }, gateLimiter }, async (url) => {
      assert.equal((await post(url, {}, { authorization: 'Bearer a' })).status, 401)
      assert.equal((await post(url, {}, { authorization: 'Bearer b' })).status, 401)
      const third = await post(url, {}, { authorization: 'Bearer c' })
      assert.equal(third.status, 429)
      assert.ok(Number(third.headers.get('retry-after')) >= 1)
    })
  })

  void it('compares secrets without leaking their length', () => {
    assert.equal(secretMatches(SECRET, SECRET), true)
    for (const bad of ['', 'x', SECRET.slice(1), `${SECRET}x`]) assert.equal(secretMatches(bad, SECRET), false)
  })
})

void describe('setting the gate up: every gap leaves it closed, and the reason never contains a value', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gate-setup-'))
  const KEYHEX = 'c'.repeat(64)
  const good = { GATE_SHARED_SECRET: SECRET, GATE_PAYER_ADDRESS: '3HKu4eSXZBTeCmf6XV51EQ1HuBe3tDNDo1TbDcEBzPgYrRHg1V', GATE_PAYER_PRIVATE_KEY: KEYHEX, CCD_FACILITATOR_ADDRESS: '3EZWRpdzPzi8WfsGRsiupiQEGZ6DjouZsANczD1uKEpkFL7qwc', GATE_DATA_DIR: dataDir }
  const opts = { cardFile, keyBelongs: () => Promise.resolve(true) }

  void it('is enabled when everything is present and the key belongs to the account', async () => {
    const r = await createGateFromEnv(good, opts)
    assert.equal(r.enabled, true)
  })

  void it('stays closed for each missing or weak setting', async () => {
    const cases: [string, Record<string, string | undefined>][] = [
      ['no secret', { ...good, GATE_SHARED_SECRET: undefined }],
      ['a short secret', { ...good, GATE_SHARED_SECRET: 'short' }],
      ['no payer address', { ...good, GATE_PAYER_ADDRESS: undefined }],
      ['no payer key', { ...good, GATE_PAYER_PRIVATE_KEY: undefined }],
      ['a malformed payer key', { ...good, GATE_PAYER_PRIVATE_KEY: 'nothex' }],
      ['no fee payer', { ...good, CCD_FACILITATOR_ADDRESS: undefined }],
    ]
    for (const [name, env] of cases) {
      const r = await createGateFromEnv(env, opts)
      assert.equal(r.enabled, false, name)
      if (!r.enabled) {
        assert.ok(!r.reason.includes(SECRET) && !r.reason.includes(KEYHEX) && !r.reason.includes('nothex'), `${name}: the reason leaked a value`)
        assert.ok(r.reason.length > 10)
      }
    }
  })

  void it('stays closed when the key does not belong to the account, or the check cannot run', async () => {
    const wrong = await createGateFromEnv(good, { ...opts, keyBelongs: () => Promise.resolve(false) })
    assert.equal(wrong.enabled, false)
    if (!wrong.enabled) assert.match(wrong.reason, /does not belong/)
    const broken = await createGateFromEnv(good, { ...opts, keyBelongs: () => Promise.reject(new Error('node down')) })
    assert.equal(broken.enabled, false)
  })

  void it('finds the endpoint on the Agent Card, and stays closed with none', async () => {
    assert.equal(cardEndpoint(cardFile), 'https://jarawork-agent.onrender.com/mcp')
    assert.equal(cardEndpoint('/no/such/file.json'), null)
    const r = await createGateFromEnv(good, { ...opts, cardFile: '/no/such/file.json' })
    assert.equal(r.enabled, false)
  })
})
