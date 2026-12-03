import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { describe, it } from 'node:test'
import { createAppServer } from '../server.mjs'
import { createRateLimiter } from '../src/service/rateLimit.ts'
import { createStubProbes } from '../src/service/probes.ts'
import { createLookupBudget, withCache } from '../src/tracking/cache.ts'
import type { TrackingInfo, TrackingService } from '../src/tracking/types.ts'

const SECRET = 'gate-secret-for-tests-0123456789abcdef0123456789'
const SPENT = 'SPENT-KEY-MARKER'

function liveFake() {
  const calls: string[] = []
  const service: TrackingService = {
    live: true,
    track: (number, carrier) => {
      calls.push(`${number}|${carrier ?? ''}`)
      const info: TrackingInfo = { number, state: 'in_transit', carrier: 'UPS', deliveredAt: null, lastEvent: { at: '2026-12-02T10:00:00Z', text: 'Departed facility', place: 'LAGOS' }, events: [], live: true, source: '17TRACK', fetchedAt: '2026-12-03T10:00:00.000Z' }
      return Promise.resolve(info)
    },
  }
  return { tracking: withCache(service), calls }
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
const get = (url: string, query: string): Promise<Response> => fetch(`${url}/track?${query}`)

void describe('the public tracking route', () => {
  void it('returns the status of a shipment, from the provider once and then from memory', async () => {
    const { tracking, calls } = liveFake()
    await withServer({ tracking }, async (url) => {
      const first = (await (await get(url, 'number=1z999aa10123456784&carrier=UPS')).json()) as TrackingInfo
      assert.equal(first.state, 'in_transit')
      assert.equal(first.live, true)
      assert.equal(first.number, '1Z999AA10123456784')
      await get(url, 'number=1Z999AA10123456784&carrier=UPS')
      assert.equal(calls.length, 1, 'the second ask was served from memory')
      assert.deepEqual(calls, ['1Z999AA10123456784|UPS'])
    })
  })

  void it('refuses what is not a tracking number, and any method but GET', async () => {
    const { tracking, calls } = liveFake()
    await withServer({ tracking }, async (url) => {
      for (const bad of ['', 'number=', 'number=abc', `number=${'x'.repeat(60)}`, 'number=%3Cscript%3E', 'carrier=UPS']) {
        assert.equal((await get(url, bad)).status, 400, bad)
      }
      assert.equal((await fetch(`${url}/track?number=RR123456789CN`, { method: 'POST' })).status, 405)
      assert.equal(calls.length, 0, 'nothing reached the provider')
    })
  })

  void it('limits how many NEW numbers a day can use the free allowance, but never blocks one already known', async () => {
    const { tracking, calls } = liveFake()
    await withServer({ tracking, trackBudget: createLookupBudget(2) }, async (url) => {
      await get(url, 'number=AAAAAA111')
      await get(url, 'number=BBBBBB222')
      const refused = (await (await get(url, 'number=CCCCCC333')).json()) as TrackingInfo
      assert.equal(refused.state, 'unavailable')
      assert.equal(refused.live, false)
      assert.match(refused.note ?? '', /used up/)
      assert.equal(calls.length, 2, 'the third number never reached the provider')
      assert.equal(((await (await get(url, 'number=AAAAAA111')).json()) as TrackingInfo).state, 'in_transit', 'a known number still works')
    })
  })

  void it('is rate limited per client', async () => {
    await withServer({ tracking: liveFake().tracking, trackLimiter: createRateLimiter({ perKeyLimit: 2, globalLimit: 100, windowMs: 60_000 }) }, async (url) => {
      assert.equal((await get(url, 'number=AAAAAA111')).status, 200)
      assert.equal((await get(url, 'number=AAAAAA111')).status, 200)
      const limited = await get(url, 'number=AAAAAA111')
      assert.equal(limited.status, 429)
      assert.ok(Number(limited.headers.get('retry-after')) >= 1)
    })
  })

  void it('without a key, answers only for demo numbers and says it is not live', async () => {
    await withServer({}, async (url) => {
      const demo = (await (await get(url, 'number=1Z999AA10123456784')).json()) as TrackingInfo
      assert.equal(demo.state, 'delivered')
      assert.equal(demo.live, false)
      assert.equal(demo.source, 'simulated')
      const other = (await (await get(url, 'number=RR123456789CN')).json()) as TrackingInfo
      assert.equal(other.state, 'unavailable')
      assert.equal(other.live, false)
    })
  })
})

void describe('the tracking route for the live agent', () => {
  const gate = { gate: { check: () => Promise.reject(new Error('not used here')) } as never, secret: SECRET }
  const post = (url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
    fetch(`${url}/gate/track`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) })

  void it('does not exist unless the gate is configured', async () => {
    await withServer({ tracking: liveFake().tracking }, async (url) => {
      assert.equal((await post(url, { number: 'RR123456789CN' }, { authorization: `Bearer ${SECRET}` })).status, 404)
    })
  })

  void it('needs the exact secret', async () => {
    const { tracking, calls } = liveFake()
    await withServer({ tracking, gate }, async (url) => {
      const wrong: Record<string, string>[] = [{}, { authorization: 'Bearer wrong' }, { authorization: SECRET }]
      for (const headers of wrong) {
        assert.equal((await post(url, { number: 'RR123456789CN' }, headers)).status, 401)
      }
      assert.equal(calls.length, 0)
    })
  })

  void it('answers an authorised caller, passes the carrier hint, and checks its input', async () => {
    const { tracking, calls } = liveFake()
    await withServer({ tracking, gate }, async (url) => {
      const auth = { authorization: `Bearer ${SECRET}` }
      const ok = await post(url, { number: 'RR123456789CN', carrier: 'FedEx' }, auth)
      assert.equal(ok.status, 200)
      assert.equal(((await ok.json()) as TrackingInfo).state, 'in_transit')
      assert.deepEqual(calls, ['RR123456789CN|FedEx'])
      assert.equal((await post(url, { number: 'no' }, auth)).status, 400)
      assert.equal((await post(url, '{not json', auth)).status, 400)
      assert.equal((await post(url, { number: 'x'.repeat(9000) }, auth)).status, 413)
      assert.equal((await fetch(`${url}/gate/track`, { headers: auth })).status, 405)
    })
  })

  void it('never echoes the secret', async () => {
    await withServer({ tracking: liveFake().tracking, gate }, async (url) => {
      const text = await (await post(url, { number: 'RR123456789CN' }, { authorization: `Bearer ${SECRET}` })).text()
      assert.ok(!text.includes(SECRET) && !text.includes(SPENT))
    })
  })
})
