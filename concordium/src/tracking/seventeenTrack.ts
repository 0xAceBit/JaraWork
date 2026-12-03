/**
 * Live shipment tracking from 17TRACK (API v2.4, https://api.17track.net/en/doc).
 *
 * The documented flow: ask for a number (gettrackinfo). If they do not know it yet, register it once
 * (register, which uses one unit of the free allowance) and ask again. Asking again later costs nothing.
 * Registration answers within seconds, occasionally over five minutes, so "pending" is a normal answer.
 *
 * Everything returned is rebuilt field by field into a TrackingInfo. The provider's raw JSON goes nowhere.
 */
import { cleanNumber, NUMBER_PATTERN, plain } from './types.ts'
import type { TrackingEvent, TrackingInfo, TrackingService, TrackingState } from './types.ts'

const BASE_URL = 'https://api.17track.net/track/v2.4'

/** 17TRACK's own carrier codes (from res.17track.net/asset/carrier/info/apicarrier.all.json). Others are auto-detected. */
const CARRIER_CODES: Readonly<Record<string, number>> = { UPS: 100002, FEDEX: 100003, USPS: 21051 }

const STATES: Readonly<Record<string, TrackingState>> = {
  Delivered: 'delivered',
  OutForDelivery: 'out_for_delivery',
  AvailableForPickup: 'available_for_pickup',
  InTransit: 'in_transit',
  InfoReceived: 'info_received',
  DeliveryFailure: 'delivery_failed',
  Exception: 'exception',
  Expired: 'expired',
  NotFound: 'pending',
}

const NEEDS_MORE_INFO = new Set([-18010018, -18010019, -18010020, -18010022])
const QUOTA_USED = new Set([-18019907, -18019908])
const BAD_KEY = new Set([-18010001, -18010002, -18010004, -18010005])

export interface SeventeenTrackOptions {
  apiKey: string
  fetchFn?: typeof fetch
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  timeoutMs?: number
  log?: (message: string) => void
}

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

function toEvent(raw: unknown): TrackingEvent | null {
  if (!isObject(raw)) return null
  const translated = isObject(raw.description_translation) ? raw.description_translation.description : undefined
  const text = plain(translated ?? raw.description, 200)
  if (text === '') return null
  let at: string | null = null
  if (typeof raw.time_utc === 'string') at = raw.time_utc
  else if (typeof raw.time_iso === 'string' && !Number.isNaN(Date.parse(raw.time_iso))) at = new Date(raw.time_iso).toISOString()
  return { at, text, place: plain(raw.location, 80) || null }
}

export function createSeventeenTrack(options: SeventeenTrackOptions): TrackingService {
  const fetchFn = options.fetchFn ?? fetch
  const now = options.now ?? (() => new Date())
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const timeoutMs = options.timeoutMs ?? 20_000
  const log = options.log ?? (() => undefined)

  const build = (number: string, state: TrackingState, extra: Partial<TrackingInfo> = {}): TrackingInfo => ({
    number, state, carrier: null, deliveredAt: null, lastEvent: null, events: [], live: true, source: '17TRACK', fetchedAt: now().toISOString(), ...extra,
  })

  async function call(path: string, body: unknown): Promise<Json | null> {
    try {
      const res = await fetchFn(`${BASE_URL}/${path}`, {
        method: 'POST',
        headers: { '17token': options.apiKey, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) return null
      const json: unknown = await res.json()
      return isObject(json) ? json : null
    } catch {
      return null
    }
  }

  const errorCode = (data: Json): number | null => {
    const rejected = asArray(data.rejected)[0]
    const error = isObject(rejected) && isObject(rejected.error) ? rejected.error.code : undefined
    return typeof error === 'number' ? error : null
  }

  /** Turns a refusal into a final answer, or null when the caller should carry on (register, or wait). */
  function final(number: string, code: number | null): TrackingInfo | null {
    if (code !== null && NEEDS_MORE_INFO.has(code)) return build(number, 'needs_more_info', { note: 'This carrier needs more than a tracking number, such as a postal code or phone number.' })
    if (code !== null && QUOTA_USED.has(code)) return build(number, 'unavailable', { note: 'The free live-lookup allowance is used up for now.' })
    if (code !== null && BAD_KEY.has(code)) { log(`17TRACK refused the key (code ${code})`); return build(number, 'unavailable', { note: 'Live tracking is not set up correctly right now.' }) }
    if (code === -18019903) return build(number, 'unavailable', { note: 'The carrier could not be identified from this number. Choose the carrier and try again.' })
    return null
  }

  function read(number: string, data: Json): TrackingInfo | 'not_registered' | 'no_data' {
    const accepted = asArray(data.accepted)[0]
    if (isObject(accepted) && isObject(accepted.track_info)) return map(number, accepted.track_info)
    const code = errorCode(data)
    if (code === -18019902) return 'not_registered'
    return final(number, code) ?? (accepted !== undefined || code === -18019909 ? 'no_data' : build(number, 'unavailable', { note: 'The tracking provider gave no answer.' }))
  }

  function map(number: string, info: Json): TrackingInfo {
    const status = isObject(info.latest_status) && typeof info.latest_status.status === 'string' ? info.latest_status.status : ''
    const state = STATES[status] ?? 'pending'
    const tracking = isObject(info.tracking) ? info.tracking : {}
    const providers = asArray(tracking.providers).filter(isObject)
    const events = providers.flatMap((p) => asArray(p.events)).map(toEvent).filter((e): e is TrackingEvent => e !== null)
    events.sort((a, b) => Date.parse(b.at ?? '') - Date.parse(a.at ?? '') || 0)
    const lastEvent = toEvent(info.latest_event) ?? events[0] ?? null
    const delivered = asArray(info.milestone).filter(isObject).find((m) => m.key_stage === 'Delivered')
    const deliveredAt = typeof delivered?.time_utc === 'string' ? delivered.time_utc : state === 'delivered' ? (lastEvent?.at ?? null) : null
    const provider = isObject(providers[0]?.provider) ? providers[0].provider : {}
    const note = state === 'pending' ? 'The carrier has no record yet. A new parcel can take a few hours to appear.' : undefined
    return build(number, state, { carrier: plain(provider.name, 60) || null, deliveredAt, lastEvent, events: events.slice(0, 8), ...(note ? { note } : {}) })
  }

  return {
    live: true,
    async track(raw: string, carrierHint?: string): Promise<TrackingInfo> {
      const number = cleanNumber(raw)
      if (!NUMBER_PATTERN.test(number)) return build(number, 'unavailable', { note: 'This does not look like a tracking number.' })
      const code = CARRIER_CODES[(carrierHint ?? '').toUpperCase()]
      const item = code === undefined ? { number } : { number, carrier: code }

      const ask = async (): Promise<TrackingInfo | 'not_registered' | 'no_data'> => {
        const json = await call('gettrackinfo', [item])
        if (json === null || json.code !== 0 || !isObject(json.data)) return build(number, 'unavailable', { note: 'The tracking provider could not be reached.' })
        return read(number, json.data)
      }

      let answer = await ask()
      if (answer === 'not_registered') {
        const json = await call('register', [item])
        if (json === null || json.code !== 0 || !isObject(json.data)) return build(number, 'unavailable', { note: 'The tracking provider could not be reached.' })
        const registered = asArray(json.data.accepted).length > 0 || errorCode(json.data) === -18019901
        if (!registered) return final(number, errorCode(json.data)) ?? build(number, 'unavailable', { note: 'The tracking number could not be registered.' })
        for (const wait of [1500, 3000]) {
          await sleep(wait)
          answer = await ask()
          if (answer !== 'not_registered' && answer !== 'no_data') return answer
        }
      }
      if (answer === 'not_registered' || answer === 'no_data') return build(number, 'pending', { note: 'Registered with the carrier. Results usually appear within seconds, sometimes a few minutes.' })
      return answer
    },
  }
}
