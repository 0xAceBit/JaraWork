/**
 * Caching and budgeting around a tracking service.
 *
 * Why: the free allowance counts each NEW tracking number, but asking again about a known one is free. So a
 * parcel is looked up once, then served from memory for a while, and the public page may only introduce a
 * limited number of brand-new numbers a day.
 */
import { cleanNumber } from './types.ts'
import type { TrackingInfo, TrackingService, TrackingState } from './types.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** How long an answer stays fresh. Final answers last long; "pending" and failures are re-checked soon. */
export function freshFor(state: TrackingState): number {
  switch (state) {
    case 'delivered':
    case 'needs_more_info':
      return 24 * HOUR
    case 'expired':
    case 'exception':
    case 'delivery_failed':
      return HOUR
    case 'pending':
      return MINUTE
    case 'unavailable':
      return 30_000
    default:
      return 15 * MINUTE
  }
}

export interface CachedTracking extends TrackingService {
  /** True when an answer for this number is held, so asking again would cost nothing. */
  has(number: string, carrierHint?: string): boolean
}

export interface CacheOptions {
  now?: () => number
  maxEntries?: number
}

export function withCache(service: TrackingService, options: CacheOptions = {}): CachedTracking {
  const now = options.now ?? (() => Date.now())
  const maxEntries = options.maxEntries ?? 500
  const held = new Map<string, { info: TrackingInfo; until: number }>()
  const inFlight = new Map<string, Promise<TrackingInfo>>()
  const keyOf = (number: string, hint?: string) => `${cleanNumber(number)}|${(hint ?? '').toUpperCase()}`

  return {
    live: service.live,
    has(number, hint) {
      const hit = held.get(keyOf(number, hint))
      return hit !== undefined && hit.until > now()
    },
    async track(number, hint) {
      const key = keyOf(number, hint)
      const hit = held.get(key)
      if (hit !== undefined && hit.until > now()) return hit.info
      const running = inFlight.get(key)
      if (running !== undefined) return running
      const job = service.track(number, hint).then((info) => {
        held.delete(key)
        held.set(key, { info, until: now() + freshFor(info.state) })
        while (held.size > maxEntries) {
          const oldest = held.keys().next().value
          if (oldest === undefined) break
          held.delete(oldest)
        }
        return info
      }).finally(() => { inFlight.delete(key) })
      inFlight.set(key, job)
      return job
    },
  }
}

export interface LookupBudget {
  /** A known number is always allowed. A new one counts against today's allowance. */
  allow(number: string, alreadyKnown: boolean): boolean
  remaining(): number
}

/** Limits how many brand-new numbers may be introduced per UTC day. Resets with the process, which is the safe direction. */
export function createLookupBudget(perDay: number, nowMs: () => number = () => Date.now()): LookupBudget {
  let day = ''
  const introduced = new Set<string>()
  const roll = () => {
    const today = new Date(nowMs()).toISOString().slice(0, 10)
    if (today !== day) { day = today; introduced.clear() }
  }
  return {
    allow(number, alreadyKnown) {
      roll()
      const n = cleanNumber(number)
      if (alreadyKnown || introduced.has(n)) return true
      if (introduced.size >= perDay) return false
      introduced.add(n)
      return true
    },
    remaining() {
      roll()
      return Math.max(0, perDay - introduced.size)
    },
  }
}
