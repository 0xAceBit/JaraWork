/**
 * Concordium hackathon service skeleton. Runs on Node, not Bun (see README).
 * Isolated from the live JaraWork app. Port 3002 locally.
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { ConcordiumGRPCWebClient } from '@concordium/web-sdk'
import { handleMcpRequest } from './src/service/mcpHttp.ts'
import { createStubProbes } from './src/service/probes.ts'
import { createRealProbes, gatewaysFromEnv } from './src/service/realProbes.ts'
import { createAdmit } from './src/service/admission.ts'
import { clientKey, createRateLimiter } from './src/service/rateLimit.ts'
import { previewProof } from './src/service/preview.ts'
import { resolveServiceMode } from './src/payments/config.ts'
import { createPaymentContext } from './src/payments/paymentContext.ts'
import { handleGate, handleGateTrack } from './src/gate/gateHttp.ts'
import { createSeventeenTrack } from './src/tracking/seventeenTrack.ts'
import { createLookupBudget, withCache } from './src/tracking/cache.ts'
import { createSimulatedTracking } from './src/tracking/simulated.ts'
import { trackingCarrierLookup } from './src/tracking/lookup.ts'
import { cleanNumber, NUMBER_PATTERN } from './src/tracking/types.ts'
import { createGateFromEnv } from './src/gate/setup.ts'

// Local development only: on Render there is no .env file and the host provides the environment.
const localEnv = new URL('./.env', import.meta.url)
if (existsSync(localEnv)) process.loadEnvFile(localEnv)

const PORT = Number(process.env.PORT ?? process.env.CONCORDIUM_PORT ?? 3002)
const NODE_HOST = process.env.CCD_GRPC_HOST ?? 'grpc.testnet.concordium.com'
const NODE_PORT = Number(process.env.CCD_GRPC_PORT ?? 20000)
const NETWORK = process.env.CCD_NETWORK ?? 'testnet'

const client = new ConcordiumGRPCWebClient(`https://${NODE_HOST}`, NODE_PORT, { timeout: 15000 })

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{ probes: import('./src/service/probes.ts').Probes, wrap?: import('./src/service/mcp.ts').ToolWrap, paymentStatus?: () => Record<string, unknown>, closedReason?: string, limiter: import('./src/service/rateLimit.ts').RateLimiter, paidLimiter: import('./src/service/rateLimit.ts').RateLimiter, previewLimiter: import('./src/service/rateLimit.ts').RateLimiter }} ctx
 */
async function handle(req, res, ctx) {
  const path = (req.url ?? '/').split('?')[0]
  try {
    if (path === '/mcp') {
      // Fail closed: a paid service that is not properly configured refuses, it never serves for free.
      if (ctx.closedReason !== undefined) {
        return json(res, 503, { jsonrpc: '2.0', error: { code: -32000, message: 'This service is closed: payments are not configured.' }, id: null })
      }
      return await handleMcpRequest(req, res, ctx.probes, ctx.wrap, createAdmit({ unpaid: ctx.limiter, paid: ctx.paidLimiter }, req))
    }
    if (path === '/demo/preview') {
      // A free, offline FORMAT preview for the web form. It is not the paid verdict and never touches the network.
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' })
      const decision = ctx.previewLimiter.take(clientKey(req.headers, req.socket.remoteAddress))
      if (!decision.ok) {
        res.setHeader('retry-after', String(decision.retryAfterSeconds))
        return json(res, 429, { ok: false, error: 'Too many requests. Try again later.' })
      }
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 4096) return json(res, 413, { ok: false, error: 'Request too large.' })
        chunks.push(chunk)
      }
      let input
      try {
        input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return json(res, 400, { ok: false, error: 'Send JSON.' })
      }
      return json(res, 200, previewProof(input))
    }
    if (path === '/track') {
      // A free, public lookup of one shipment. Cached, rate limited, and limited in how many NEW numbers it may add per day,
      // because each new number uses one unit of the provider's free allowance.
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
      const decision = ctx.trackLimiter.take(clientKey(req.headers, req.socket.remoteAddress))
      if (!decision.ok) { res.setHeader('retry-after', String(decision.retryAfterSeconds)); return json(res, 429, { error: 'too many requests' }) }
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams
      const number = cleanNumber(query.get('number') ?? '')
      const carrier = (query.get('carrier') ?? '').slice(0, 12)
      if (!NUMBER_PATTERN.test(number)) return json(res, 400, { error: 'Enter a tracking number of 6 to 40 letters and digits.' })
      res.setHeader('cache-control', 'no-store')
      if (ctx.tracking.live && !ctx.trackBudget.allow(number, ctx.tracking.has(number, carrier))) {
        return json(res, 200, { number, state: 'unavailable', carrier: null, deliveredAt: null, lastEvent: null, events: [], live: false, source: 'limit', fetchedAt: new Date().toISOString(), note: "Today's free live lookups are used up. Please try again tomorrow." })
      }
      return json(res, 200, await ctx.tracking.track(number, carrier))
    }
    if (path === '/gate/track') {
      if (!ctx.gate) return json(res, 404, { error: 'not found' })
      return await handleGateTrack(req, res, { tracking: ctx.tracking, secret: ctx.gate.secret, limiter: ctx.gateLimiter })
    }
    if (path === '/gate/check') {
      // Closed (and silent about why) unless a gate is configured with a shared secret.
      if (!ctx.gate) return json(res, 404, { error: 'not found' })
      return await handleGate(req, res, { gate: ctx.gate.gate, secret: ctx.gate.secret, limiter: ctx.gateLimiter })
    }
    if (path === '/x402/status') {
      if (ctx.closedReason !== undefined) return json(res, 200, { enabled: false, mode: 'closed', reason: ctx.closedReason })
      return json(res, 200, ctx.paymentStatus ? ctx.paymentStatus() : { enabled: false, mode: 'free' })
    }
    if (path === '/') {
      // Browsers get the friendly page; API clients (no text/html in Accept) keep the JSON description.
      if ((req.headers.accept ?? '').includes('text/html')) {
        const page = await readFile(new URL('./public/index.html', import.meta.url))
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'content-length': page.length })
        return res.end(page)
      }
      return json(res, 200, {
        service: 'jarawork-concordium',
        description: 'Isolated Concordium hackathon service for JaraWork. Testnet only.',
        network: NETWORK,
        routes: ['/health', '/chain', '/mcp', '/demo/preview', '/.well-known/agent-card.json'],
      })
    }
    if (path === '/og-image.svg') {
      const image = await readFile(new URL('./public/og-image.svg', import.meta.url))
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=3600', 'content-length': image.length })
      return res.end(image)
    }
    if (path === '/.well-known/agent-card.json') {
      // Serve the file's raw bytes untouched: the on-chain hash is over these exact bytes.
      const bytes = await readFile(new URL('./public/agent-card.json', import.meta.url))
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': bytes.length,
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      })
      return res.end(bytes)
    }
    if (path === '/health') {
      return json(res, 200, {
        ok: true,
        tracking: ctx.tracking.live ? 'live' : 'demo',
        service: 'jarawork-concordium',
        runtime: `node ${process.version}`,
        network: NETWORK,
        time: new Date().toISOString(),
      })
    }
    if (path === '/chain') {
      const status = await client.getConsensusStatus()
      return json(res, 200, {
        ok: true,
        network: NETWORK,
        lastFinalizedBlockHeight: String(status.lastFinalizedBlockHeight),
      })
    }
    return json(res, 404, { ok: false, error: 'not found', routes: ['/health', '/chain', '/mcp'] })
  } catch (err) {
    return json(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * Builds the HTTP server without starting it, so tests can run it on a random port.
 * @param {{ probes?: import('./src/service/probes.ts').Probes, wrap?: import('./src/service/mcp.ts').ToolWrap, paymentStatus?: () => Record<string, unknown>, closedReason?: string, gate?: { gate: import('./src/gate/gate.ts').Gate, secret: string }, gateLimiter?: import('./src/service/rateLimit.ts').RateLimiter, limiter?: import('./src/service/rateLimit.ts').RateLimiter, paidLimiter?: import('./src/service/rateLimit.ts').RateLimiter, previewLimiter?: import('./src/service/rateLimit.ts').RateLimiter }} [options]
 */
export function createAppServer(options = {}) {
  const ctx = { probes: options.probes ?? createStubProbes(), wrap: options.wrap,
    paymentStatus: options.paymentStatus,
    closedReason: options.closedReason,
    gate: options.gate,
    tracking: options.tracking ?? withCache(createSimulatedTracking()),
    trackBudget: options.trackBudget ?? createLookupBudget(Number(process.env.TRACK_NEW_NUMBERS_PER_DAY ?? 25)),
    trackLimiter: options.trackLimiter ?? createRateLimiter({ perKeyLimit: Number(process.env.TRACK_RATE_LIMIT_PER_MIN ?? 20), globalLimit: Number(process.env.TRACK_RATE_LIMIT_GLOBAL_PER_MIN ?? 120), windowMs: 60_000 }),
    // The gate is for one caller (the live agent) and a handful of orders, so its budget is small.
    gateLimiter: options.gateLimiter ?? createRateLimiter({ perKeyLimit: Number(process.env.GATE_RATE_LIMIT_PER_MIN ?? 30), globalLimit: Number(process.env.GATE_RATE_LIMIT_GLOBAL_PER_MIN ?? 120), windowMs: 60_000 }),
    // Three separate budgets, so cheap spam cannot use up the budget of costly requests (see src/service/admission.ts).
    limiter: options.limiter ?? createRateLimiter({ perKeyLimit: Number(process.env.RATE_LIMIT_PER_MIN ?? 60), globalLimit: Number(process.env.RATE_LIMIT_GLOBAL_PER_MIN ?? 3000), windowMs: 60_000 }),
    paidLimiter: options.paidLimiter ?? createRateLimiter({ perKeyLimit: Number(process.env.PAID_RATE_LIMIT_PER_MIN ?? 30), globalLimit: Number(process.env.PAID_RATE_LIMIT_GLOBAL_PER_MIN ?? 240), windowMs: 60_000 }),
    previewLimiter: options.previewLimiter ?? createRateLimiter({ perKeyLimit: Number(process.env.PREVIEW_RATE_LIMIT_PER_MIN ?? 30), globalLimit: Number(process.env.PREVIEW_RATE_LIMIT_GLOBAL_PER_MIN ?? 300), windowMs: 60_000 }),
  }
  return createServer((req, res) => {
    void handle(req, res, ctx)
  })
}

// Start listening only when run directly (`node server.mjs`), not when imported by a test.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Paid by default. Free verdicts need X402_MODE=free on purpose; a broken paid setup closes the tool endpoint.
  const service = resolveServiceMode()
  let payments
  let closedReason
  if (service.mode === 'paid') {
    try {
      const { ConcordiumGRPCNodeClient, credentials } = await import('@concordium/web-sdk/nodejs')
      const chain = new ConcordiumGRPCNodeClient(service.config.grpcHost, service.config.grpcPort, credentials.createSsl(), { timeout: 20_000 })
      payments = await createPaymentContext(service.config, chain)
    } catch (error) {
      closedReason = `Paid mode could not start: ${error instanceof Error ? error.message : 'unknown error'}`.slice(0, 220)
    }
  } else if (service.mode === 'closed') {
    closedReason = service.reason
  } else {
    console.log(JSON.stringify({ event: 'x402.free_mode', warning: 'Free verdicts were enabled explicitly with X402_MODE=free.' }))
  }
  if (closedReason !== undefined) console.error(JSON.stringify({ event: 'x402.closed', reason: closedReason }))
  // Real link and IPFS checks by default; LIVE_LINK_CHECKS=false falls back to the labelled stubs.
  const probes = process.env.LIVE_LINK_CHECKS === 'false' ? createStubProbes() : createRealProbes(undefined, { gateways: gatewaysFromEnv(process.env.IPFS_GATEWAYS) })
  const log = (event, data) => console.log(JSON.stringify({ event, ...data }))
  // Live shipment tracking needs a 17TRACK key. Without one the page and the validator use clearly labelled demo data.
  const trackingKey = (process.env.TRACKING_API_KEY ?? '').trim()
  const tracking = withCache(trackingKey !== '' ? createSeventeenTrack({ apiKey: trackingKey, log: (message) => log('tracking.warning', { message }) }) : createSimulatedTracking())
  log(trackingKey !== '' ? 'tracking.live' : 'tracking.simulated', { note: trackingKey !== '' ? 'Shipment status comes from 17TRACK.' : 'No TRACKING_API_KEY: shipment status is demo data only.' })
  const gateSetup = await createGateFromEnv(process.env, { cardFile: new URL('./public/agent-card.json', import.meta.url).pathname, log, tracking })
  if (gateSetup.enabled) log('gate.ready', { note: 'POST /gate/check is open to callers that hold the shared secret.' })
  else if ((process.env.GATE_SHARED_SECRET ?? '') !== '') console.error(JSON.stringify({ event: 'gate.disabled', reason: gateSetup.reason }))
  const server = createAppServer({ probes: trackingKey !== '' ? { ...probes, carrier: trackingCarrierLookup(tracking) } : probes, tracking, ...(gateSetup.enabled ? { gate: { gate: gateSetup.gate, secret: gateSetup.secret } } : {}), ...(payments ? { wrap: payments.wrap, paymentStatus: payments.status } : {}), ...(closedReason === undefined ? {} : { closedReason }) })
  server.listen(PORT, () => console.log(`jarawork-concordium listening on :${PORT} (${NETWORK})`))

  // Render sends SIGTERM on redeploy; close cleanly instead of dropping requests.
  process.on('SIGTERM', () => {
    server.close(() => process.exit(0))
  })
}
