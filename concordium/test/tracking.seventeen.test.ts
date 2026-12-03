import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createSeventeenTrack } from '../src/tracking/seventeenTrack.ts'

const KEY = 'test-key-not-a-real-secret-1234567890'
const NOW = new Date('2026-12-03T10:00:00.000Z')

type Reply = { status?: number; body?: unknown; throws?: boolean }
interface Call { path: string; token: string | null; body: unknown }

/** A fake 17TRACK. `script` answers each call in order; the calls are recorded. */
function harness(script: Reply[]) {
  const calls: Call[] = []
  const logs: string[] = []
  const sleeps: number[] = []
  const fetchFn: typeof fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const headers = new Headers(init?.headers)
    calls.push({ path: url.split('/').pop() ?? '', token: headers.get('17token'), body: JSON.parse(typeof init?.body === 'string' ? init.body : '') })
    const reply = script[calls.length - 1] ?? { status: 500 }
    if (reply.throws) return Promise.reject(new Error('network down'))
    return Promise.resolve(new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200 }))
  }
  const service = createSeventeenTrack({
    apiKey: KEY, fetchFn, now: () => NOW,
    sleep: (ms) => { sleeps.push(ms); return Promise.resolve() },
    log: (m) => { logs.push(m) },
  })
  return { service, calls, logs, sleeps }
}

const ok = (data: unknown): Reply => ({ body: { code: 0, data } })
const rejected = (code: number): Reply => ok({ accepted: [], rejected: [{ number: 'X', error: { code, message: 'm' } }] })
const accepted = (trackInfo: unknown): Reply => ok({ accepted: [{ number: 'X', carrier: 100002, track_info: trackInfo }], rejected: [] })
const registered: Reply = ok({ accepted: [{ number: 'X', carrier: 100002 }], rejected: [] })
const ev = (time: string, text: string, location = 'LAGOS, NG') => ({ time_utc: time, time_iso: time, description: text, location })

const DELIVERED = {
  latest_status: { status: 'Delivered' },
  latest_event: ev('2026-12-02T14:03:00Z', 'Delivered, signed by recipient'),
  milestone: [{ key_stage: 'PickedUp', time_utc: '2026-11-29T09:00:00Z' }, { key_stage: 'Delivered', time_utc: '2026-12-02T14:03:00Z' }],
  tracking: { providers: [{ provider: { name: 'UPS' }, events: [ev('2026-11-30T08:00:00Z', 'Departed facility'), ev('2026-12-02T14:03:00Z', 'Delivered, signed by recipient'), ev('2026-12-01T10:00:00Z', 'Out for delivery')] }] },
}

void describe('17TRACK client: a number the provider already knows', () => {
  void it('returns a delivered parcel with its time, carrier and newest-first events', async () => {
    const { service, calls } = harness([accepted(DELIVERED)])
    const info = await service.track('1z 999-aa1 0123456784')
    assert.equal(info.state, 'delivered')
    assert.equal(info.number, '1Z999AA10123456784')
    assert.equal(info.carrier, 'UPS')
    assert.equal(info.deliveredAt, '2026-12-02T14:03:00Z')
    assert.equal(info.live, true)
    assert.equal(info.source, '17TRACK')
    assert.deepEqual(info.events.map((e) => e.text), ['Delivered, signed by recipient', 'Out for delivery', 'Departed facility'])
    assert.equal(info.lastEvent?.place, 'LAGOS, NG')
    assert.equal(calls.length, 1, 'a known number needs one call and uses no allowance')
    assert.equal(calls[0]?.path, 'gettrackinfo')
    assert.equal(calls[0]?.token, KEY)
  })

  void it('maps each provider status to a plain state', async () => {
    const table: [string, string][] = [['Delivered', 'delivered'], ['OutForDelivery', 'out_for_delivery'], ['AvailableForPickup', 'available_for_pickup'], ['InTransit', 'in_transit'], ['InfoReceived', 'info_received'], ['DeliveryFailure', 'delivery_failed'], ['Exception', 'exception'], ['Expired', 'expired'], ['NotFound', 'pending'], ['SomethingNew', 'pending']]
    for (const [status, state] of table) {
      const { service } = harness([accepted({ latest_status: { status } })])
      assert.equal((await service.track('RR123456789CN')).state, state, status)
    }
  })

  void it('uses the last event when a delivered parcel has no delivery milestone', async () => {
    const { service } = harness([accepted({ latest_status: { status: 'Delivered' }, latest_event: ev('2026-12-02T09:00:00Z', 'Delivered') })])
    assert.equal((await service.track('RR123456789CN')).deliveredAt, '2026-12-02T09:00:00Z')
  })

  void it('passes the carrier code only for UPS, FedEx and USPS, and lets the provider detect the rest', async () => {
    for (const [hint, code] of [['UPS', 100002], ['fedex', 100003], ['USPS', 21051], ['DHL', undefined], ['Other', undefined], [undefined, undefined]] as const) {
      const { service, calls } = harness([accepted({ latest_status: { status: 'InTransit' } })])
      await service.track('RR123456789CN', hint)
      assert.deepEqual(calls[0]?.body, [code === undefined ? { number: 'RR123456789CN' } : { number: 'RR123456789CN', carrier: code }], String(hint))
    }
  })
})

void describe('17TRACK client: a number the provider has not seen', () => {
  void it('registers it once, waits, and asks again', async () => {
    const { service, calls, sleeps } = harness([rejected(-18019902), registered, accepted({ latest_status: { status: 'InTransit' } })])
    const info = await service.track('RR123456789CN')
    assert.equal(info.state, 'in_transit')
    assert.deepEqual(calls.map((c) => c.path), ['gettrackinfo', 'register', 'gettrackinfo'])
    assert.deepEqual(sleeps, [1500])
  })

  void it('says pending, not failed, when the carrier has no data yet after registration', async () => {
    const { service, calls, sleeps } = harness([rejected(-18019902), registered, rejected(-18019909), rejected(-18019909)])
    const info = await service.track('RR123456789CN')
    assert.equal(info.state, 'pending')
    assert.match(info.note ?? '', /Registered with the carrier/)
    assert.equal(calls.length, 4)
    assert.deepEqual(sleeps, [1500, 3000])
  })

  void it('treats "already registered" as fine', async () => {
    const { service } = harness([rejected(-18019902), rejected(-18019901), accepted({ latest_status: { status: 'Delivered' } })])
    assert.equal((await service.track('RR123456789CN')).state, 'delivered')
  })

  void it('explains a provider NotFound as "no record yet"', async () => {
    const { service } = harness([accepted({ latest_status: { status: 'NotFound' } })])
    const info = await service.track('RR123456789CN')
    assert.equal(info.state, 'pending')
    assert.match(info.note ?? '', /no record yet/)
  })
})

void describe('17TRACK client: when it cannot give an answer', () => {
  const cases: [string, Reply[], string, RegExp][] = [
    ['allowance used up', [rejected(-18019908)], 'unavailable', /allowance/],
    ['daily limit', [rejected(-18019907)], 'unavailable', /allowance/],
    ['carrier needs a postal code', [rejected(-18010018)], 'needs_more_info', /postal code/],
    ['carrier cannot be identified', [rejected(-18019903)], 'unavailable', /Choose the carrier/],
    ['registration refused for a bad number', [rejected(-18019902), rejected(-18019903)], 'unavailable', /Choose the carrier/],
    ['provider answers 500', [{ status: 500 }], 'unavailable', /could not be reached/],
    ['network failure', [{ throws: true }], 'unavailable', /could not be reached/],
    ['provider code not zero', [{ body: { code: -1, data: {} } }], 'unavailable', /could not be reached/],
  ]
  for (const [name, script, state, note] of cases) {
    void it(`${name}: ${state}`, async () => {
      const { service } = harness(script)
      const info = await service.track('RR123456789CN')
      assert.equal(info.state, state)
      assert.match(info.note ?? '', note)
    })
  }

  void it('a bad key is logged for the operator and never shown or leaked', async () => {
    const { service, logs } = harness([rejected(-18010002)])
    const info = await service.track('RR123456789CN')
    assert.equal(info.state, 'unavailable')
    assert.equal(logs.length, 1)
    assert.ok(!JSON.stringify(info).includes(KEY) && !logs.join().includes(KEY))
  })

  void it('rejects something that is not a tracking number without calling the provider', async () => {
    for (const bad of ['', 'abc', 'x'.repeat(50), '12 34', '<script>alert(1)</script>']) {
      const { service, calls } = harness([])
      assert.equal((await service.track(bad)).state, 'unavailable', bad)
      assert.equal(calls.length, 0, bad)
    }
  })
})

void describe('17TRACK client: provider text is untrusted', () => {
  void it('strips control characters, caps lengths, keeps at most 8 events, and never exposes raw data', async () => {
    const many = Array.from({ length: 20 }, (_, i) => ev(`2026-12-01T${String(i).padStart(2, '0')}:00:00Z`, `step ${i}`))
    const hostile = { latest_status: { status: 'InTransit' }, secret_field: 'x', tracking: { providers: [{ provider: { name: `Evil\u0000Carrier${'N'.repeat(200)}` }, events: [...many, ev('2026-12-02T00:00:00Z', `${'A'.repeat(500)}\u0007<img src=x onerror=alert(1)>`)] }] } }
    const { service } = harness([accepted(hostile)])
    const info = await service.track('RR123456789CN')
    assert.ok(info.events.length <= 8)
    assert.ok((info.carrier ?? '').length <= 60 && !(info.carrier ?? '').includes('\u0000'))
    for (const e of info.events) assert.ok(e.text.length <= 200 && !/[\u0000-\u001f]/.test(e.text))
    assert.ok(!JSON.stringify(info).includes('secret_field'))
  })
})
