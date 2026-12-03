/**
 * What the main app shows about a shipment, and the checks it applies to anything that comes from further upstream.
 * The data travels: tracking provider, validator service, agent, browser. Each step rebuilds it field by field with this
 * parser, so only short plain text can get through.
 */

export const TRACKING_STATES = [
  'delivered', 'out_for_delivery', 'available_for_pickup', 'in_transit', 'info_received',
  'delivery_failed', 'exception', 'expired', 'pending', 'needs_more_info', 'unavailable',
] as const
export type TrackingState = (typeof TRACKING_STATES)[number]

export interface TrackingEventView {
  at: string | null
  text: string
  place: string | null
}

export interface TrackingView {
  state: TrackingState
  carrier: string | null
  deliveredAt: string | null
  lastEvent: TrackingEventView | null
  events: TrackingEventView[]
  live: boolean
  source: string
  fetchedAt: string | null
  note: string | null
}

export type Tone = 'good' | 'info' | 'bad' | 'muted'

export const STATE_TEXT: Record<TrackingState, { label: string; tone: Tone }> = {
  delivered: { label: 'Delivered', tone: 'good' },
  out_for_delivery: { label: 'Out for delivery', tone: 'info' },
  available_for_pickup: { label: 'Ready for pickup', tone: 'info' },
  in_transit: { label: 'In transit', tone: 'info' },
  info_received: { label: 'Label created, not moving yet', tone: 'info' },
  delivery_failed: { label: 'Delivery attempt failed', tone: 'bad' },
  exception: { label: 'Problem with the delivery', tone: 'bad' },
  expired: { label: 'In transit for a long time', tone: 'bad' },
  pending: { label: 'No carrier record yet', tone: 'muted' },
  needs_more_info: { label: 'Needs more information', tone: 'muted' },
  unavailable: { label: 'Not available right now', tone: 'muted' },
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function text(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  let out = ''
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    out += code < 0x20 || code === 0x7f ? ' ' : ch
  }
  out = out.replace(/\s+/g, ' ').trim()
  return out.length > max ? `${out.slice(0, max - 1)}…` : out
}

function time(value: unknown): string | null {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return null
  return new Date(value).toISOString()
}

function event(value: unknown): TrackingEventView | null {
  if (!isObject(value)) return null
  const body = text(value.text, 200)
  if (body === '') return null
  return { at: time(value.at), text: body, place: text(value.place, 80) || null }
}

/** Returns a clean TrackingView, or null if this is not something we recognise. */
export function parseTrackingView(raw: unknown): TrackingView | null {
  if (!isObject(raw)) return null
  const state = TRACKING_STATES.find((s) => s === raw.state)
  if (state === undefined) return null
  const events = (Array.isArray(raw.events) ? raw.events : []).map(event).filter((e): e is TrackingEventView => e !== null).slice(0, 8)
  return {
    state,
    carrier: text(raw.carrier, 60) || null,
    deliveredAt: time(raw.deliveredAt),
    lastEvent: event(raw.lastEvent),
    events,
    live: raw.live === true,
    source: text(raw.source, 40) || 'unknown',
    fetchedAt: time(raw.fetchedAt),
    note: text(raw.note, 200) || null,
  }
}
