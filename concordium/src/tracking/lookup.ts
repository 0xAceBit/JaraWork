/**
 * Lets the validator's carrier check use a TrackingService. Live data makes the check real: the verdict then
 * says `simulated: false`. The simulated service keeps it labelled as simulated.
 */
import type { CarrierLookup, CarrierLookupResult } from '../service/probes.ts'
import type { TrackingService, TrackingState } from './types.ts'

/** Anything that is not delivered yet, however far along. */
const NOT_YET_DELIVERED: ReadonlySet<TrackingState> = new Set(['out_for_delivery', 'available_for_pickup', 'in_transit', 'info_received', 'delivery_failed', 'exception', 'expired'])

export function trackingCarrierLookup(service: TrackingService): CarrierLookup {
  return {
    simulated: !service.live,
    async lookup(trackingNumber, declaredCarrier): Promise<CarrierLookupResult> {
      const info = await service.track(trackingNumber, declaredCarrier)
      if (info.state === 'delivered') {
        return { status: 'delivered', ...(info.deliveredAt !== null ? { deliveredOn: info.deliveredAt.slice(0, 10), deliveredAt: info.deliveredAt } : {}) }
      }
      if (NOT_YET_DELIVERED.has(info.state)) return { status: 'in_transit' }
      if (info.state === 'pending' || info.state === 'needs_more_info') return { status: 'pending' }
      return { status: 'unavailable' }
    },
  }
}
