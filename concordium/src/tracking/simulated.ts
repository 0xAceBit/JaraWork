/**
 * The honest fallback when no tracking key is set: only the built-in demo numbers are known, and every answer
 * says it is simulated. It exists so the page and the validator still work, never pretending to be live.
 */
import { CARRIER_FIXTURES } from '../service/probes.ts'
import { cleanNumber } from './types.ts'
import type { TrackingInfo, TrackingService } from './types.ts'

export function createSimulatedTracking(now: () => Date = () => new Date()): TrackingService {
  return {
    live: false,
    track(raw: string): Promise<TrackingInfo> {
      const number = cleanNumber(raw)
      const fixture = CARRIER_FIXTURES[number]
      const base = { number, carrier: null, deliveredAt: null, lastEvent: null, events: [], live: false, source: 'simulated', fetchedAt: now().toISOString() }
      if (fixture?.status === 'delivered') {
        const at = fixture.deliveredOn !== undefined ? `${fixture.deliveredOn}T12:00:00.000Z` : null
        return Promise.resolve({ ...base, state: 'delivered', deliveredAt: at, note: 'Demo data. Live tracking is not switched on.' })
      }
      if (fixture?.status === 'in_transit') return Promise.resolve({ ...base, state: 'in_transit', note: 'Demo data. Live tracking is not switched on.' })
      return Promise.resolve({ ...base, state: 'unavailable', note: 'Live tracking is not switched on, so only the built-in demo numbers can be looked up.' })
    },
  }
}
