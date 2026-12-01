/**
 * HTTP side of the gate. The route is closed unless a shared secret is configured, every request needs that
 * secret, and the answer never contains a key, a secret or an address of ours beyond the payment transaction.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { clientKey, type RateLimiter } from '../service/rateLimit.ts'
import { parseGateRequest, type Gate } from './gate.ts'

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
