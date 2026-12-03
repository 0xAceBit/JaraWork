/**
 * Shipment tracking: the shapes shared by the live service, the simulated one, the cache and the pages.
 *
 * A TrackingInfo is what a person sees. It is built from a provider's answer field by field, so a provider's
 * raw data never reaches a page or a verdict.
 */

export type TrackingState =
  | 'delivered'
  | 'out_for_delivery'
  | 'available_for_pickup'
  | 'in_transit'
  | 'info_received'
  | 'delivery_failed'
  | 'exception'
  | 'expired'
  /** The carrier has nothing for this number yet. For a new parcel this is normal. */
  | 'pending'
  /** The carrier needs more than a number (a postal code or a phone number) and JaraWork has neither. */
  | 'needs_more_info'
  /** The lookup could not be done right now (no key, quota used up, provider down). */
  | 'unavailable'

export interface TrackingEvent {
  /** ISO time in UTC, or null when the carrier gave none. */
  at: string | null
  text: string
  place: string | null
}

export interface TrackingInfo {
  number: string
  state: TrackingState
  carrier: string | null
  /** ISO time the carrier reports delivery, when known. */
  deliveredAt: string | null
  lastEvent: TrackingEvent | null
  /** Newest first, at most 8. */
  events: TrackingEvent[]
  /** True only when the answer came from a real tracking provider just now or within the cache time. */
  live: boolean
  source: string
  fetchedAt: string
  /** A short plain-language explanation for states that need one. */
  note?: string
}

export interface TrackingService {
  readonly live: boolean
  track(number: string, carrierHint?: string): Promise<TrackingInfo>
}

/** The states in which a parcel counts as handed over to the recipient. */
export const DELIVERED_STATES: ReadonlySet<TrackingState> = new Set(['delivered'])

/** A tracking number as the providers want it: letters and digits only, upper case. */
export function cleanNumber(raw: string): string {
  return raw.replace(/[\s-]/g, '').toUpperCase()
}

export const NUMBER_PATTERN = /^[A-Z0-9]{6,40}$/

/** Strips control characters and caps the length, so a provider's text can never be more than short plain text. */
export function plain(text: unknown, max: number): string {
  if (typeof text !== 'string') return ''
  let out = ''
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    out += code < 0x20 || code === 0x7f ? ' ' : ch
  }
  out = out.replace(/\s+/g, ' ').trim()
  return out.length > max ? `${out.slice(0, max - 1)}…` : out
}
