/**
 * Live shipment status for an order, served by the live agent.
 *
 * The agent reads the order's delivery proof from the chain, and only for a real order with a tracking number does it
 * ask the validator service (which holds the tracking key). That keeps the free tracking allowance for real orders:
 * the browser never supplies a number, only an order key.
 *
 * Read-only. It never touches a payment, and an answer is cached so asking again is free.
 */
import { parseDeliveryProof } from '../src/lib/proof.ts'
import { parseTrackingView } from '../src/lib/trackingView.ts'

const ORDER_KEY = /^0x[0-9a-fA-F]{64}$/
const MINUTE = 60_000

export interface OrderTrackingOptions {
  url: string
  secret: string
  readProof: (orderKey: string) => Promise<string | null>
  fetchFn?: typeof fetch
  now?: () => number
  timeoutMs?: number
  maxPerMinute?: number
  log?: (message: string) => void
}

export interface TrackingReply {
  status: number
  body: unknown
}

export interface OrderTracking {
  enabled: boolean
  get(orderKey: string): Promise<TrackingReply>
  /** How many lookups have been answered, and when the last one was (ms). Shown as a signal; nothing depends on it. */
  snapshot(): { enabled: boolean; served: number; lastAt: number | null }
}

export function createOrderTracking(options: OrderTrackingOptions): OrderTracking {
  const enabled = options.url !== '' && options.secret !== ''
  const fetchFn = options.fetchFn ?? fetch
  const now = options.now ?? (() => Date.now())
  const timeoutMs = options.timeoutMs ?? 70_000
  const maxPerMinute = options.maxPerMinute ?? 60
  const log = options.log ?? (() => undefined)
  const held = new Map<string, { until: number; reply: TrackingReply }>()
  const running = new Map<string, Promise<TrackingReply>>()
  let windowStart = 0
  let inWindow = 0

  const fail = (status: number, error: string): TrackingReply => ({ status, body: { error } })
  const remember = (key: string, reply: TrackingReply, ttl: number): TrackingReply => {
    held.delete(key)
    held.set(key, { until: now() + ttl, reply })
    while (held.size > 500) {
      const oldest = held.keys().next().value
      if (oldest === undefined) break
      held.delete(oldest)
    }
    return reply
  }

  async function lookup(key: string): Promise<TrackingReply> {
    let proofText: string | null
    try {
      proofText = await options.readProof(key)
    } catch {
      return fail(502, 'The order could not be read right now.')
    }
    if (proofText === null || proofText === '') return remember(key, fail(404, 'No delivery proof is recorded for this order.'), MINUTE)
    const proof = parseDeliveryProof(proofText)
    if (proof === null || proof.type !== 'tracking') return remember(key, fail(404, 'This order has no tracking number.'), 10 * MINUTE)

    try {
      const res = await fetchFn(`${options.url}/gate/track`, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.secret}`, 'content-type': 'application/json' },
        body: JSON.stringify({ number: proof.value, carrier: proof.carrier ?? '' }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (res.status === 401 || res.status === 404) {
        log(`The tracking service refused the request (HTTP ${res.status}); check PROOF_GATE_URL and PROOF_GATE_SECRET.`)
        return fail(502, 'Live tracking is not available right now.')
      }
      if (!res.ok) return fail(502, 'Live tracking is not available right now.')
      const view = parseTrackingView(await res.json())
      if (view === null) return fail(502, 'Live tracking is not available right now.')
      // A delivered parcel will not change, so it can be remembered for an hour. Anything else is checked again soon.
      return remember(key, { status: 200, body: view }, view.state === 'delivered' ? 60 * MINUTE : view.state === 'unavailable' ? 30_000 : 5 * MINUTE)
    } catch {
      return fail(502, 'Live tracking is not available right now.')
    }
  }

  let served = 0
  let lastAt: number | null = null
  async function answer(orderKey: string): Promise<TrackingReply> {
      if (!enabled) return fail(404, 'Live tracking is not switched on.')
      if (!ORDER_KEY.test(orderKey)) return fail(400, 'Invalid order key.')
      const key = orderKey.toLowerCase()
      const hit = held.get(key)
      if (hit !== undefined && hit.until > now()) return hit.reply
      const existing = running.get(key)
      if (existing !== undefined) return existing
      if (now() - windowStart >= MINUTE) { windowStart = now(); inWindow = 0 }
      inWindow += 1
      if (inWindow > maxPerMinute) return fail(429, 'Too many lookups. Please try again in a minute.')
      const job = lookup(key).finally(() => { running.delete(key) })
      running.set(key, job)
      return job
  }

  return {
    enabled,
    async get(orderKey: string): Promise<TrackingReply> {
      const reply = await answer(orderKey)
      if (reply.status === 200) { served += 1; lastAt = now() }
      return reply
    },
    snapshot: () => ({ enabled, served, lastAt }),
  }
}
