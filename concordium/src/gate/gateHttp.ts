/**
 * HTTP side of the gate. The route is closed unless a shared secret is configured, every request needs that
 * secret, and the answer never contains a key, a secret or an address of ours beyond the payment transaction.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { clientKey, type RateLimiter } from '../service/rateLimit.ts'
import { parseGateRequest, type Gate } from './gate.ts'
import { cleanNumber, NUMBER_PATTERN, type TrackingService } from '../tracking/types.ts'

const MAX_BODY_BYTES = 8 * 1024

const digest = (text: string): Buffer => createHash('sha256').update(text).digest()

/** Constant-time comparison: compares fixed-length digests, so neither length nor content leaks through timing. */
export function secretMatches(provided: string, expected: string): boolean {
  return timingSafeEqual(digest(provided), digest(expected))
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function readLimited(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buffer.length
    if (size > limit) throw new RangeError('request body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export interface GateHttpOptions {
  gate: Gate
  secret: string
  limiter: RateLimiter
}

export async function handleGate(req: IncomingMessage, res: ServerResponse, options: GateHttpOptions): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST')
    reply(res, 405, { error: 'method not allowed' })
    return
  }
  // Throttle before checking the secret, so guessing it is slow.
  const rate = options.limiter.take(clientKey(req.headers, req.socket.remoteAddress))
  if (!rate.ok) {
    res.setHeader('retry-after', String(rate.retryAfterSeconds))
    reply(res, 429, { error: 'too many requests' })
    return
  }
  const header = req.headers.authorization ?? ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : ''
  if (!secretMatches(token, options.secret)) {
    reply(res, 401, { error: 'unauthorized' })
    return
  }
  let body: unknown
  try {
    body = JSON.parse(await readLimited(req, MAX_BODY_BYTES))
  } catch (error) {
    reply(res, error instanceof RangeError ? 413 : 400, { error: error instanceof RangeError ? 'request body too large' : 'the body is not valid JSON' })
    return
  }
  const parsed = parseGateRequest(body)
  if (!parsed.ok) {
    reply(res, 400, { error: parsed.reason })
    return
  }
  reply(res, 200, await options.gate.check(parsed.value))
}

export interface GateTrackOptions {
  tracking: TrackingService
  secret: string
  limiter: RateLimiter
}

/**
 * POST /gate/track: the live agent asks for the tracking status of an order's number. Same secret as the gate.
 * The agent only asks about numbers that belong to real orders, so this has no daily cap of its own; the cache still applies.
 */
export async function handleGateTrack(req: IncomingMessage, res: ServerResponse, options: GateTrackOptions): Promise<void> {
  if (req.method !== 'POST') { res.setHeader('allow', 'POST'); return reply(res, 405, { error: 'method not allowed' }) }
  const decision = options.limiter.take(clientKey(req.headers, req.socket.remoteAddress))
  if (!decision.ok) { res.setHeader('retry-after', String(decision.retryAfterSeconds)); return reply(res, 429, { error: 'too many requests' }) }
  const header = req.headers.authorization ?? ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : ''
  if (!secretMatches(token, options.secret)) return reply(res, 401, { error: 'unauthorized' })
  let body: unknown
  try {
    body = JSON.parse(await readLimited(req, MAX_BODY_BYTES))
  } catch (error) {
    return reply(res, error instanceof RangeError ? 413 : 400, { error: error instanceof RangeError ? 'request too large' : 'the body must be JSON' })
  }
  const input = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
  const number = cleanNumber(typeof input.number === 'string' ? input.number : '')
  if (!NUMBER_PATTERN.test(number)) return reply(res, 400, { error: 'number must be 6 to 40 letters and digits' })
  const carrier = typeof input.carrier === 'string' ? input.carrier.slice(0, 12) : ''
  return reply(res, 200, await options.tracking.track(number, carrier))
}
