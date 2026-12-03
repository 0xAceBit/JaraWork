import type { Server } from 'node:http'
import type { ToolWrap } from './src/service/mcp.ts'
import type { Probes } from './src/service/probes.ts'

/** Builds the HTTP server without starting it. See server.mjs. */
export function createAppServer(options?: {
  probes?: Probes
  wrap?: ToolWrap
  paymentStatus?: () => Record<string, unknown>
  closedReason?: string
  gate?: { gate: import('./src/gate/gate.ts').Gate; secret: string }
  gateLimiter?: import('./src/service/rateLimit.ts').RateLimiter
  limiter?: import('./src/service/rateLimit.ts').RateLimiter
  paidLimiter?: import('./src/service/rateLimit.ts').RateLimiter
  previewLimiter?: import('./src/service/rateLimit.ts').RateLimiter
  tracking?: import('./src/tracking/cache.ts').CachedTracking
  trackBudget?: import('./src/tracking/cache.ts').LookupBudget
  trackLimiter?: import('./src/service/rateLimit.ts').RateLimiter
}): Server
