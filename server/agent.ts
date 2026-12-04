/**
 * JaraWork Autonomous Agent — Mode A (Platform-funded escrow)
 *
 * Responsibilities:
 *   1. Poll marketplace adapters every POLL_MS ms for new orders
 *   2. Auto-approve + create each new order on-chain (platform wallet pays USDC)
 *   3. Auto-release payment AUTO_RELEASE_DELAY_SECONDS after a worker submits delivery
 *   4. Auto-refund orders unclaimed for AUTO_REFUND_DELAY_SECONDS
 *
 * Runs on port 3001; Vite proxies /api/* to this server.
 */

import {
  initiateDeveloperControlledWalletsClient,
  type Transaction,
} from '@circle-fin/developer-controlled-wallets'
import { encodeFunctionData, keccak256, toHex } from 'viem'
import webpush from 'web-push'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, extname } from 'node:path'
import { createProofGate } from './proofGate'
import { createOrderTracking } from './orderTracking'
import { createRpcClient, expectedChainId, rpcUrlsFor } from './rpc'

// ─── Config ──────────────────────────────────────────────────────────────────

// On Render, PORT is set by the platform. Agent API is always on 3001 internally.
// The main HTTP server (frontend + API) listens on PORT; agent-only internals stay on 3001.

const API_KEY        = process.env.CIRCLE_MAINNET_API_KEY ?? process.env.CIRCLE_DEVELOPER_CONTROLLED_API_KEY ?? ''
const ENTITY_SECRET  = process.env.CIRCLE_MAINNET_ENTITY_SECRET ?? process.env.CIRCLE_ENTITY_SECRET ?? ''
const AGENT_WALLET_ID   = process.env.VITE_MAINNET_AGENT_WALLET_ID ?? process.env.VITE_AGENT_WALLET_ID ?? ''
const CONTRACT_ADDRESS  = process.env.VITE_MAINNET_ESCROW_CONTRACT_ADDRESS ?? process.env.VITE_ESCROW_CONTRACT_ADDRESS ?? ''
const USDC_ADDRESS      = process.env.VITE_USDC_ADDRESS ?? ''
const BLOCKCHAIN = process.env.AGENT_BLOCKCHAIN ?? 'ARC'

const AUTO_RELEASE_DELAY_S = parseInt(process.env.AUTO_RELEASE_DELAY_SECONDS ?? '86400', 10)
const AUTO_REFUND_DELAY_S  = parseInt(process.env.AUTO_REFUND_DELAY_SECONDS  ?? '604800', 10)
const POLL_MS = parseInt(process.env.AGENT_POLL_MS ?? '60000', 10)
// In production (Render), PORT is the public port. In dev, agent runs on 3001.
const PORT    = parseInt(process.env.PORT ?? process.env.AGENT_PORT ?? '3001', 10)
const IS_PROD = !!process.env.PORT  // Render always sets PORT; local dev doesn't

// Proof gate (SHADOW MODE ONLY). Off unless PROOF_GATE_MODE=shadow AND an address and secret are set.
// It asks the Concordium proof validator about each delivered order and records the answer for display.
// It cannot change when or whether an order is released, refunded or paid: see server/proofGate.ts.
const PROOF_GATE_MODE_RAW = (process.env.PROOF_GATE_MODE ?? 'off').trim().toLowerCase()
if (PROOF_GATE_MODE_RAW !== 'off' && PROOF_GATE_MODE_RAW !== 'shadow') {
  console.warn(`[Agent] PROOF_GATE_MODE must be "off" or "shadow" (got "${PROOF_GATE_MODE_RAW.slice(0, 20)}"). Treating it as off.`)
}
const proofGate = createProofGate({
  mode: PROOF_GATE_MODE_RAW === 'shadow' ? 'shadow' : 'off',
  url: (process.env.PROOF_GATE_URL ?? '').trim().replace(/\/+$/, ''),
  secret: process.env.PROOF_GATE_SECRET ?? '',
  log: (message) => console.log(`[Agent] [Proof] ${message}`),
})

// Live shipment status for an order (read-only). It uses the same validator service and secret as the proof gate, and only
// ever asks about the tracking number on a real order, so strangers cannot spend the free tracking allowance through it.
// What the agent last saw when it scanned the orders. Shown to visitors as a "the agent is watching" signal; nothing decides on it.
const watch = { deliveredScanAt: null as number | null, delivered: 0, openScanAt: null as number | null, open: 0 }

const orderTracking = createOrderTracking({
  url: (process.env.PROOF_GATE_URL ?? '').trim().replace(/\/+$/, ''),
  secret: process.env.PROOF_GATE_SECRET ?? '',
  readProof: async (orderKey) => (await readOrderFields(orderKey))?.deliveryProof ?? null,
  log: (message) => console.warn(`[Agent] ${message}`),
})

// Static file serving (production only — dev uses Vite)
const DIST_DIR = join(process.cwd(), 'dist')
const MIME: Record<string, string> = {
  '.html': 'text/html',
  '.js':   'application/javascript',
  '.css':  'text/css',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.ico':  'image/x-icon',
  '.json': 'application/json',
  '.woff2':'font/woff2',
  '.woff': 'font/woff',
  '.ttf':  'font/ttf',
  '.map':  'application/json',
}

async function serveStatic(pathname: string): Promise<Response | null> {
  // Always try to serve static files when dist/ exists (both prod and any env with a build)
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\//, '')
  // Don't try to serve API paths as static files
  if (rel.startsWith('agent/') || rel.startsWith('amazon/') || rel.startsWith('ebay/') || rel.startsWith('jumia/') || rel.startsWith('shopify/') || rel === 'health' || rel === 'favicon.svg' || rel === 'logo.svg') return null
  const filePath = join(DIST_DIR, rel)
  const file = Bun.file(filePath)
  if (await file.exists()) {
    const mime = MIME[extname(filePath)] ?? 'application/octet-stream'
    return new Response(file, { headers: { 'Content-Type': mime, 'Cache-Control': rel === 'index.html' ? 'no-cache' : 'public, max-age=31536000' } })
  }
  // SPA fallback — serve index.html for all non-asset routes
  const index = Bun.file(join(DIST_DIR, 'index.html'))
  if (await index.exists()) {
    return new Response(index, { headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-cache' } })
  }
  return null
}

// Low-balance alert config
const LOW_BALANCE_THRESHOLD = parseFloat(process.env.LOW_BALANCE_THRESHOLD_USDC ?? '0.10')
const ALERT_WEBHOOK_URL     = process.env.ALERT_WEBHOOK_URL ?? ''

// New-order notification config
const NEW_ORDER_WEBHOOK_URL = process.env.NEW_ORDER_WEBHOOK_URL ?? ''

// Web Push — VAPID keys (generate once with: npx web-push generate-vapid-keys)
const VAPID_PUBLIC_KEY  = process.env.VAPID_PUBLIC_KEY ?? ''
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY ?? ''
const VAPID_EMAIL       = process.env.VAPID_EMAIL ?? 'mailto:admin@jarawork.app'

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_EMAIL, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY)
}

// ─── RPC: network-aware, with failover and a self-check ──────────────────────
// The addresses follow AGENT_BLOCKCHAIN: ARC (the default) is mainnet, ARC-TESTNET is the testnet.
// (This used to be hardcoded to the testnet, so a mainnet agent read an empty chain and did nothing.)
// Before any automatic release or refund the agent proves it is on the right chain: see ensureChain() and server/rpc.ts.

/** Only used when AGENT_BLOCKCHAIN=ARC-TESTNET. */
function resolveTestnetRpcUrl(): string {
  const chains = (process.env.RPC_PROXY_CHAINS ?? '').split(',').map(s => s.trim())
  if (process.env.RPC_PROXY_BASE_URL && chains.includes('Arc_Testnet')) {
    return `${process.env.RPC_PROXY_BASE_URL}/api/rpc/Arc_Testnet?_rpc_token=${process.env.RPC_PROXY_TOKEN}`
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { requireChain } = require('../src/onchain-facts.ts') as typeof import('../src/onchain-facts')
    const url = requireChain(5042002).rpcUrls[0]
    console.warn('[Agent] RPC proxy not available for Arc_Testnet — using public RPC from onchain-facts registry (rate limits unknown).')
    return url
  } catch {
    throw new Error('Could not resolve Arc Testnet RPC URL. Set RPC_PROXY_BASE_URL and RPC_PROXY_CHAINS=Arc_Testnet in .env.')
  }
}

const rpc = createRpcClient({
  urls: rpcUrlsFor(BLOCKCHAIN, process.env.AGENT_RPC_URL, resolveTestnetRpcUrl),
  expectedChainId: expectedChainId(BLOCKCHAIN),
  log: (message) => console.warn(`[Agent] ${message}`),
})

// USDC address must be provided via VITE_USDC_ADDRESS in .env; it is a public on-chain value.
if (!USDC_ADDRESS) {
  console.error('[Agent] VITE_USDC_ADDRESS is not set. Add it to .env.')
}

// ─── SDK singleton ────────────────────────────────────────────────────────────

let _sdk: ReturnType<typeof initiateDeveloperControlledWalletsClient> | null = null
function getSDK() {
  if (!_sdk) {
    if (!API_KEY || !ENTITY_SECRET) throw new Error('CIRCLE_DEVELOPER_CONTROLLED_API_KEY and CIRCLE_ENTITY_SECRET must be set in .env')
    _sdk = initiateDeveloperControlledWalletsClient({ apiKey: API_KEY, entitySecret: ENTITY_SECRET })
  }
  return _sdk
}

// ─── Action log (last 100, served to the UI) ─────────────────────────────────

export interface AgentAction {
  timestamp: number
  type: 'create_order' | 'confirm_delivery' | 'refund_order' | 'error' | 'info'
  orderId?: string
  marketplace?: string
  amount?: string
  txHash?: string
  message: string
}

const actionLog: AgentAction[] = []

function logAction(a: AgentAction) {
  actionLog.unshift(a)
  if (actionLog.length > 100) actionLog.length = 100
  const pfx = a.type === 'error' ? 'ERR' : a.type === 'info' ? 'INF' : 'OK '
  console.log(`[Agent] [${pfx}] ${a.message}`)
}

// ─── Push notification subscriptions ─────────────────────────────────────────

interface PushSub {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

const pushSubscriptions: Map<string, PushSub> = new Map()   // keyed by endpoint

async function notifyWorkersNewOrder(order: { externalId: string; title: string; usdcAmount: string; sourceMarketplace: string }) {
  const payload = JSON.stringify({
    title: 'New JaraWork Order',
    body: `${order.title} — ${order.usdcAmount} USDC (${order.sourceMarketplace})`,
    orderId: order.externalId,
    marketplace: order.sourceMarketplace,
    amount: order.usdcAmount,
    url: '/',
    timestamp: new Date().toISOString(),
  })

  // 1. Web Push — fire to all subscribed browsers
  if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && pushSubscriptions.size > 0) {
    const dead: string[] = []
    await Promise.allSettled(
      Array.from(pushSubscriptions.values()).map(async sub => {
        try {
          await webpush.sendNotification(sub as webpush.PushSubscription, payload)
        } catch (e: unknown) {
          const status = (e as { statusCode?: number }).statusCode
          if (status === 410 || status === 404) dead.push(sub.endpoint)  // expired sub
          else console.warn('[Agent] Push failed:', (e as Error).message)
        }
      })
    )
    dead.forEach(ep => pushSubscriptions.delete(ep))
    if (pushSubscriptions.size > 0)
      console.log(`[Agent] Push sent to ${pushSubscriptions.size} worker(s)`)
  }

  // 2. New-order webhook
  const url = ((globalThis as Record<string, unknown>).__jaraNewOrderWebhook as string | undefined) || NEW_ORDER_WEBHOOK_URL
  if (!url) return
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    })
    console.log('[Agent] New-order webhook fired')
  } catch (e) {
    console.error('[Agent] New-order webhook failed:', (e as Error).message)
  }
}

// ─── Persistent store — survives server restarts ──────────────────────────────
//
// Stored at server/agent-state.json (gitignored).
// Shape: { postedKeys: string[], retryQueue: [key, RetryEntry][] }
//

const STATE_FILE = join(import.meta.dir, 'agent-state.json')

interface PersistedState {
  postedKeys: string[]
  retryQueue: [string, RetryEntry][]
}

function loadState(): PersistedState {
  if (!existsSync(STATE_FILE)) return { postedKeys: [], retryQueue: [] }
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8')) as PersistedState
  } catch {
    console.warn('[Agent] Could not parse agent-state.json — starting fresh.')
    return { postedKeys: [], retryQueue: [] }
  }
}

function saveState() {
  try {
    const state: PersistedState = {
      postedKeys: Array.from(postedKeys),
      retryQueue: Array.from(retryQueue.entries()),
    }
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8')
  } catch (e) {
    console.error('[Agent] Failed to persist state:', (e as Error).message)
  }
}

// ─── OAuth token stores (in-memory) ──────────────────────────────────────────
const shopifyTokens = new Map<string, string>()   // shop → access_token

interface EbayTokenSet { accessToken: string; refreshToken: string; expiresAt: number }
let ebayTokenSet: EbayTokenSet | null = null

interface AmazonTokenSet { refreshToken: string; sellerId: string }
let amazonTokenSet: AmazonTokenSet | null = null

// ─── Dedup: track external order IDs already posted on-chain ─────────────────

const _initial = loadState()
const postedKeys = new Set<string>(_initial.postedKeys)

function computeOrderKey(marketplace: string, orderId: string): string {
  // Matches Solidity: keccak256(abi.encodePacked(marketplace, ":", orderId))
  return keccak256(toHex(`${marketplace}:${orderId}`))
}

if (_initial.postedKeys.length > 0) {
  console.log(`[Agent] Loaded ${_initial.postedKeys.length} posted key(s) from disk.`)
}

// ─── Retry queue: orders where approve succeeded but createOrder failed ────────

const MAX_RETRIES = 3

interface RetryEntry {
  order: { externalId: string; title: string; description: string; usdcAmount: string; sourceMarketplace: string }
  amountRaw: bigint
  attempts: number          // createOrder attempts so far (not counting the initial one)
  lastAttemptAt: number     // ms timestamp
  state: 'pending_retry' | 'failed'
  error: string
}

// keyed by computeOrderKey(...) — seeded from disk on startup
const retryQueue = new Map<string, RetryEntry>(_initial.retryQueue)

if (_initial.retryQueue.length > 0) {
  console.log(`[Agent] Restored ${_initial.retryQueue.length} retry queue entry(s) from disk.`)
}

async function processRetryQueue() {
  if (retryQueue.size === 0) return

  const now = Date.now()
  for (const [key, entry] of retryQueue) {
    if (entry.state === 'failed') continue                 // already exhausted, skip
    if (entry.attempts >= MAX_RETRIES) {
      entry.state = 'failed'
      saveState()
      logAction({
        timestamp: now, type: 'error',
        orderId: entry.order.externalId, marketplace: entry.order.sourceMarketplace,
        message: `Retry queue: order ${entry.order.externalId} exhausted ${MAX_RETRIES} attempts — manual review needed. Last error: ${entry.error}`,
      })
      continue
    }

    // Back-off: wait at least 30s between retries
    if (now - entry.lastAttemptAt < 30_000) continue

    entry.attempts++
    entry.lastAttemptAt = now
    logAction({
      timestamp: now, type: 'info',
      orderId: entry.order.externalId, marketplace: entry.order.sourceMarketplace,
      message: `Retry queue: retrying createOrder for ${entry.order.externalId} (attempt ${entry.attempts}/${MAX_RETRIES}) — USDC already approved`,
    })

    try {
      // Approval already succeeded — call createOrder directly
      const txHash = await callEscrow(
        'createOrder(string,string,string,string,uint256)',
        [entry.order.externalId, entry.order.title, entry.order.description ?? '', entry.order.sourceMarketplace, entry.amountRaw.toString()],
      )
      // Success — promote to posted, remove from retry queue
      postedKeys.add(key)
      retryQueue.delete(key)
      saveState()
      logAction({
        timestamp: Date.now(), type: 'create_order',
        orderId: entry.order.externalId, marketplace: entry.order.sourceMarketplace,
        amount: entry.order.usdcAmount, txHash,
        message: `Retry queue: order ${entry.order.externalId} created on retry ${entry.attempts} — $${entry.order.usdcAmount} USDC`,
      })
      void notifyWorkersNewOrder(entry.order)
    } catch (e) {
      entry.error = (e as Error).message
      saveState()
      logAction({
        timestamp: Date.now(), type: 'error',
        orderId: entry.order.externalId,
        message: `Retry queue: attempt ${entry.attempts} failed for ${entry.order.externalId}: ${entry.error}`,
      })
    }
  }
}

// ─── Circle tx helpers ────────────────────────────────────────────────────────

async function waitForTx(txId: string): Promise<Transaction> {
  const TERMINAL = new Set(['COMPLETE', 'FAILED', 'DENIED', 'CANCELLED'])
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 3000))
    const res = await getSDK().getTransaction({ id: txId })
    const tx = res.data?.transaction as Transaction | undefined
    if (tx && TERMINAL.has(tx.state ?? '')) return tx
  }
  throw new Error(`Transaction ${txId} did not settle in 3 minutes`)
}

async function approveUsdc(amount: bigint): Promise<void> {
  if (!AGENT_WALLET_ID) throw new Error('VITE_AGENT_WALLET_ID not configured')
  if (!USDC_ADDRESS) throw new Error('VITE_USDC_ADDRESS not configured')
  if (!CONTRACT_ADDRESS) throw new Error('VITE_ESCROW_CONTRACT_ADDRESS not configured')

  const callData = encodeFunctionData({
    abi: [{
      name: 'approve', type: 'function', stateMutability: 'nonpayable',
      inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }],
      outputs: [{ type: 'bool' }],
    }],
    functionName: 'approve',
    args: [CONTRACT_ADDRESS as `0x${string}`, amount],
  })

  const res = await getSDK().createContractExecutionTransaction({
    walletId: AGENT_WALLET_ID,
    contractAddress: USDC_ADDRESS,
    callData,
    fee: { type: 'level', config: { feeLevel: 'MEDIUM' } },
  })
  const tx = await waitForTx(res.data?.id ?? '')
  if (tx.state !== 'COMPLETE') throw new Error(`USDC approve failed: ${tx.state}`)
}

async function callEscrow(abiSig: string, params: string[]): Promise<string> {
  if (!AGENT_WALLET_ID) throw new Error('VITE_AGENT_WALLET_ID not configured')
  if (!CONTRACT_ADDRESS) throw new Error('VITE_ESCROW_CONTRACT_ADDRESS not configured')

  const res = await getSDK().createContractExecutionTransaction({
    walletId: AGENT_WALLET_ID,
    contractAddress: CONTRACT_ADDRESS,
    abiFunctionSignature: abiSig,
    abiParameters: params,
    fee: { type: 'level', config: { feeLevel: 'MEDIUM' } },
  })
  const tx = await waitForTx(res.data?.id ?? '')
  if (tx.state !== 'COMPLETE') throw new Error(`${abiSig} failed: ${tx.state}`)
  return tx.txHash ?? ''
}

// ─── On-chain readers (raw JSON-RPC) ─────────────────────────────────────────

async function rpcCall(method: string, params: unknown[]): Promise<unknown> {
  return rpc.call(method, params)
}

async function readOrderKeys(funcSig: string): Promise<string[]> {
  if (!CONTRACT_ADDRESS) return []
  const selector = keccak256(toHex(funcSig)).slice(0, 10)
  const data = await rpcCall('eth_call', [{ to: CONTRACT_ADDRESS, data: selector }, 'latest'])
  if (!data || data === '0x') return []
  const hex = (data as string).slice(2)
  if (hex.length < 128) return []
  const count = parseInt(hex.slice(64, 128), 16)
  const keys: string[] = []
  for (let i = 0; i < count; i++) {
    const start = 128 + i * 64
    keys.push('0x' + hex.slice(start, start + 64))
  }
  return keys
}

interface OrderFields { status: number; createdAt: bigint; claimedAt: bigint; completedAt: bigint; amount: bigint; deliveryProof: string }

async function readOrderFields(key: string): Promise<OrderFields | null> {
  if (!CONTRACT_ADDRESS) return null
  const selector = keccak256(toHex('getOrder(bytes32)')).slice(0, 10)
  const padded = key.slice(2).padStart(64, '0')
  const data = await rpcCall('eth_call', [{ to: CONTRACT_ADDRESS, data: `${selector}${padded}` }, 'latest'])
  if (!data || data === '0x') return null
  try {
    // Use viem's decodeAbiParameters so dynamic string offsets are handled correctly
    const { decodeAbiParameters } = await import('viem')
    const decoded = decodeAbiParameters(
      [{ type: 'tuple', components: [
        { name: 'orderId',           type: 'string'  },
        { name: 'title',             type: 'string'  },
        { name: 'description',       type: 'string'  },
        { name: 'sourceMarketplace', type: 'string'  },
        { name: 'amount',            type: 'uint256' },
        { name: 'buyer',             type: 'address' },
        { name: 'worker',            type: 'address' },
        { name: 'status',            type: 'uint8'   },
        { name: 'createdAt',         type: 'uint256' },
        { name: 'claimedAt',         type: 'uint256' },
        { name: 'completedAt',       type: 'uint256' },
        { name: 'deliveryProof',     type: 'string'  },
      ]}],
      data as `0x${string}`
    )
    const o = decoded[0] as Record<string, unknown>
    return {
      amount:      o.amount      as bigint,
      status:      Number(o.status),
      createdAt:   o.createdAt   as bigint,
      claimedAt:   o.claimedAt   as bigint,
      completedAt: o.completedAt as bigint,
      deliveryProof: typeof o.deliveryProof === 'string' ? o.deliveryProof : '',
    }
  } catch (e) {
    console.error('[Agent] readOrderFields decode error:', (e as Error).message)
    return null
  }
}

// ─── Agent cycle tasks ────────────────────────────────────────────────────────

async function processMarketplaceOrders() {
  if (!AGENT_WALLET_ID || !CONTRACT_ADDRESS) {
    logAction({ timestamp: Date.now(), type: 'info', message: 'Wallet or contract not configured — skipping marketplace poll' })
    return
  }

  // Dynamically import the marketplace adapters (same repo, TypeScript via Bun)
  const { jaramarketAdapter } = await import('../src/lib/marketplaces/jaramarket.ts')
  const { amazonAdapter }     = await import('../src/lib/marketplaces/amazon.ts')
  const { ebayAdapter }       = await import('../src/lib/marketplaces/ebay.ts')
  const { jumiaAdapter }      = await import('../src/lib/marketplaces/jumia.ts')
  const { shopifyAdapter }    = await import('../src/lib/marketplaces/shopify.ts')

  const adapters = [jaramarketAdapter, amazonAdapter, ebayAdapter, jumiaAdapter, shopifyAdapter]

  // For Shopify, one entry per connected shop — fan out across all connected shops
  const shopifyEntries: { apiKey: string; extra: Record<string, string> }[] = Array.from(shopifyTokens.entries())
    .map(([shop, token]) => ({ apiKey: token, extra: { shop } }))

  const serverCfg: Record<string, { apiKey: string; extra: Record<string, string> }> = {
    jaramarket: { apiKey: process.env.JARAMARKET_API_KEY ?? '', extra: { storeUrl: process.env.JARAMARKET_STORE_URL ?? '' } },
    amazon:     { apiKey: amazonTokenSet?.refreshToken ?? '', extra: { sellerId: amazonTokenSet?.sellerId ?? '' } },
    ebay:       { apiKey: ebayTokenSet?.accessToken    ?? '', extra: {} },
    jumia:      { apiKey: process.env.JUMIA_API_KEY      ?? '', extra: { country: process.env.JUMIA_COUNTRY ?? 'ng' } },
    // Shopify: handled separately below (multiple shops possible)
    shopify:    { apiKey: '', extra: {} },
  }

  for (const adapter of adapters) {
    // Shopify fans out per connected shop
    const cfgList = adapter.id === 'shopify'
      ? shopifyEntries
      : [serverCfg[adapter.id]]

    for (const cfg of cfgList) {
    if (!cfg?.apiKey) continue

    let orders: Array<{ externalId: string; title: string; description: string; usdcAmount: string; sourceMarketplace: string }> = []
    try {
      orders = await adapter.fetchOrders(cfg.apiKey, cfg.extra)
    } catch (e) {
      logAction({ timestamp: Date.now(), type: 'error', message: `${adapter.id}: fetch error — ${(e as Error).message}` })
      continue
    }

    for (const order of orders) {
      const key = computeOrderKey(order.sourceMarketplace, order.externalId)
      if (postedKeys.has(key)) continue

      const amountFloat = parseFloat(order.usdcAmount)
      if (isNaN(amountFloat) || amountFloat <= 0) continue
      const amountRaw = BigInt(Math.round(amountFloat * 1_000_000))

      // If this order is already in the retry queue (approved but createOrder failed),
      // let processRetryQueue() handle it — don't re-approve.
      if (retryQueue.has(key)) continue

      let approvedOk = false
      try {
        await approveUsdc(amountRaw)
        approvedOk = true
        const txHash = await callEscrow(
          'createOrder(string,string,string,string,uint256)',
          [order.externalId, order.title, order.description ?? '', order.sourceMarketplace, amountRaw.toString()],
        )
        postedKeys.add(key)
        saveState()
        logAction({ timestamp: Date.now(), type: 'create_order', orderId: order.externalId, marketplace: order.sourceMarketplace, amount: order.usdcAmount, txHash, message: `Created order ${order.externalId} (${order.sourceMarketplace}) — $${order.usdcAmount} USDC` })
        void notifyWorkersNewOrder(order)
      } catch (e) {
        const msg = (e as Error).message
        if (approvedOk) {
          // Approval succeeded but createOrder failed — queue for retry (skip re-approve)
          retryQueue.set(key, { order, amountRaw, attempts: 0, lastAttemptAt: Date.now(), state: 'pending_retry', error: msg })
          saveState()
          logAction({ timestamp: Date.now(), type: 'error', orderId: order.externalId, message: `createOrder failed after approve for ${order.externalId} — added to retry queue. Error: ${msg}` })
        } else {
          // Approval itself failed — don't queue, just log; retry next cycle from scratch
          logAction({ timestamp: Date.now(), type: 'error', orderId: order.externalId, message: `approveUsdc failed for ${order.externalId}: ${msg}` })
        }
      }
    }
    } // end cfgList loop
  }
}

// ─── Chain self-check ─────────────────────────────────────────────────────────
// Automatic release and refund only run once the agent has proved it is reading the right chain and that the
// escrow contract exists there. If it cannot prove that it says so, instead of quietly finding no orders.

let chainVerified = false
let lastChainWarningAt = 0

async function ensureChain(): Promise<boolean> {
  if (chainVerified) return true
  if (!CONTRACT_ADDRESS) return false
  const check = await rpc.verify(CONTRACT_ADDRESS).catch((e: unknown) => ({ ok: false as const, chainId: null, contractFound: false, url: null, problem: String(e).slice(0, 120) }))
  if (check.ok) {
    chainVerified = true
    console.log(`[Agent] Chain check passed: chain ${check.chainId}, escrow contract found.`)
    return true
  }
  if (Date.now() - lastChainWarningAt > 10 * 60_000) {
    lastChainWarningAt = Date.now()
    logAction({ timestamp: Date.now(), type: 'error', message: `Chain check failed, so no automatic release or refund will run: ${check.problem ?? 'unknown problem'}` })
  }
  return false
}

// After a failed automatic release or refund, wait before trying that order again.
const autoActionRetryAt = new Map<string, number>()
const AUTO_ACTION_COOLDOWN_MS = 10 * 60_000

async function processAutoRelease() {
  if (!CONTRACT_ADDRESS) return
  if (!(await ensureChain())) return
  const now = BigInt(Math.floor(Date.now() / 1000))
  let readFailed = false
  const keys = await readOrderKeys('getDeliveredOrders()').catch(() => { readFailed = true; return [] as string[] })
  if (!readFailed) { watch.delivered = keys.length; watch.deliveredScanAt = Date.now() }

  for (const key of keys) {
    const o = await readOrderFields(key).catch(() => null)
    if (!o || o.status !== 2) continue
    // Shadow mode: ask the validator in the background. Not awaited, never throws, and its answer is never read here.
    proofGate.schedule(key, o.deliveryProof, o.claimedAt > 0n ? new Date(Number(o.claimedAt) * 1000).toISOString() : undefined)
    if (now - o.completedAt < BigInt(AUTO_RELEASE_DELAY_S)) continue
    if ((autoActionRetryAt.get(`release:${key}`) ?? 0) > Date.now()) continue

    try {
      const txHash = await callEscrow('confirmDelivery(bytes32)', [key])
      const hoursWaited = (Number(now - o.completedAt) / 3600).toFixed(1)
      logAction({ timestamp: Date.now(), type: 'confirm_delivery', orderId: key.slice(0, 10), txHash, message: `Auto-released payment for ${key.slice(0, 10)}… (${hoursWaited}h after delivery)` })
    } catch (e) {
      autoActionRetryAt.set(`release:${key}`, Date.now() + AUTO_ACTION_COOLDOWN_MS)
      logAction({ timestamp: Date.now(), type: 'error', message: `Auto-release failed for ${key.slice(0, 10)}: ${(e as Error).message}` })
    }
  }
}

async function processAutoRefund() {
  if (!CONTRACT_ADDRESS) return
  if (!(await ensureChain())) return
  const now = BigInt(Math.floor(Date.now() / 1000))
  let readFailed = false
  const keys = await readOrderKeys('getOpenOrders()').catch(() => { readFailed = true; return [] as string[] })
  if (!readFailed) { watch.open = keys.length; watch.openScanAt = Date.now() }

  for (const key of keys) {
    const o = await readOrderFields(key).catch(() => null)
    if (!o || o.status !== 0) continue
    if (now - o.createdAt < BigInt(AUTO_REFUND_DELAY_S)) continue
    if ((autoActionRetryAt.get(`refund:${key}`) ?? 0) > Date.now()) continue

    try {
      const txHash = await callEscrow('refundOrder(bytes32)', [key])
      const daysOld = (Number(now - o.createdAt) / 86400).toFixed(1)
      logAction({ timestamp: Date.now(), type: 'refund_order', orderId: key.slice(0, 10), txHash, message: `Auto-refunded unclaimed order ${key.slice(0, 10)}… (${daysOld} days old)` })
    } catch (e) {
      autoActionRetryAt.set(`refund:${key}`, Date.now() + AUTO_ACTION_COOLDOWN_MS)
      logAction({ timestamp: Date.now(), type: 'error', message: `Auto-refund failed for ${key.slice(0, 10)}: ${(e as Error).message}` })
    }
  }
}

async function runCycle() {
  try {
    // Check balance first — skip marketplace posting if wallet is critically empty
    const { isLow } = await checkBalance()
    await Promise.allSettled([
      isLow ? Promise.resolve() : processMarketplaceOrders(),
      processRetryQueue(),   // always runs — retries don't need a new approval
      processAutoRelease(),
      processAutoRefund(),
    ])
  } catch (e) {
    logAction({ timestamp: Date.now(), type: 'error', message: `Cycle error: ${(e as Error).message}` })
  }
}

// ─── Agent wallet setup helper ────────────────────────────────────────────────

async function setupAgentWallet() {
  const sdk = getSDK()
  const wsRes = await sdk.createWalletSet({ name: 'JaraWork Platform WalletSet' })
  const walletSetId = wsRes.data?.walletSet?.id ?? ''
  if (!walletSetId) throw new Error('Failed to create wallet set')
  const wRes = await sdk.createWallets({ accountType: 'EOA', blockchains: [BLOCKCHAIN], count: 1, walletSetId })
  const wallet = wRes.data?.wallets?.[0]
  if (!wallet) throw new Error('Failed to create wallet')
  return { walletSetId, walletId: wallet.id, address: wallet.address ?? '' }
}

// ─── Balance state + low-balance alert ───────────────────────────────────────

let currentBalance = '0.00'
let lowBalanceAlertFired = false   // avoid webhook spam — fire once per low-balance window

async function fireWebhookAlert(balance: string) {
  const effectiveUrl = ((globalThis as Record<string, unknown>).__jaraAlertWebhook as string | undefined) || ALERT_WEBHOOK_URL
  if (!effectiveUrl) return
  try {
    await fetch(effectiveUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'low_balance',
        agentWallet: AGENT_WALLET_ADDRESS_ENV,
        balance,
        threshold: LOW_BALANCE_THRESHOLD,
        message: `JaraWork agent wallet is low on USDC (${balance} USDC remaining, threshold ${LOW_BALANCE_THRESHOLD} USDC). Top up to resume autonomous order creation.`,
        timestamp: new Date().toISOString(),
      }),
    })
    console.log(`[Agent] Low-balance webhook fired to ${ALERT_WEBHOOK_URL}`)
  } catch (e) {
    console.error(`[Agent] Webhook fire failed: ${(e as Error).message}`)
  }
}

async function checkBalance(): Promise<{ balance: string; isLow: boolean }> {
  if (!AGENT_WALLET_ID) return { balance: '0.00', isLow: false }
  try {
    const res = await getSDK().getWalletTokenBalance({ id: AGENT_WALLET_ID })
    const bal = (res.data?.tokenBalances ?? []).find(b => b.token?.symbol === 'USDC')
    const balance = bal?.amount ?? '0.00'
    currentBalance = balance
    const isLow = parseFloat(balance) < LOW_BALANCE_THRESHOLD

    if (isLow && !lowBalanceAlertFired) {
      lowBalanceAlertFired = true
      logAction({ timestamp: Date.now(), type: 'error', message: `Low USDC balance: ${balance} USDC (threshold: ${LOW_BALANCE_THRESHOLD}). Top up agent wallet to resume order creation.` })
      void fireWebhookAlert(balance)
    } else if (!isLow && lowBalanceAlertFired) {
      // Balance recovered — reset so we alert again if it dips again
      lowBalanceAlertFired = false
      logAction({ timestamp: Date.now(), type: 'info', message: `Agent wallet topped up: ${balance} USDC. Autonomous order creation resumed.` })
    }

    return { balance, isLow }
  } catch {
    return { balance: currentBalance, isLow: false }
  }
}

async function getAgentBalance(): Promise<string> {
  if (!AGENT_WALLET_ID) return '0.00'
  try {
    const res = await getSDK().getWalletTokenBalance({ id: AGENT_WALLET_ID })
    const bal = (res.data?.tokenBalances ?? []).find(b => b.token?.symbol === 'USDC')
    const balance = bal?.amount ?? '0.00'
    currentBalance = balance
    return balance
  } catch { return currentBalance }
}

// Env var for the wallet address (used in webhook payload)
const AGENT_WALLET_ADDRESS_ENV = process.env.VITE_AGENT_WALLET_ADDRESS ?? ''

// ─── HTTP server (plain Bun) ──────────────────────────────────────────────────

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } })
}

Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url)
    // In production there is no Vite proxy — strip /api prefix so routes match both dev and prod
    const path = url.pathname.replace(/^\/api/, '') || '/'

    if (req.method === 'OPTIONS') return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' } })

    // Health
    if (path === '/health') return json({ ok: true })

    // Agent status
    if (path === '/agent/status' && req.method === 'GET') {
      const balance = await getAgentBalance()
      const isLow = parseFloat(balance) < LOW_BALANCE_THRESHOLD
      return json({
        agentWalletId: AGENT_WALLET_ID || null,
        contractAddress: CONTRACT_ADDRESS || null,
        balance,
        isLowBalance: isLow,
        lowBalanceThreshold: LOW_BALANCE_THRESHOLD,
        alertWebhookConfigured: !!(((globalThis as Record<string, unknown>).__jaraAlertWebhook as string | undefined) || ALERT_WEBHOOK_URL),
        newOrderWebhookConfigured: !!(((globalThis as Record<string, unknown>).__jaraNewOrderWebhook as string | undefined) || NEW_ORDER_WEBHOOK_URL),
        pushSubscriberCount: pushSubscriptions.size,
        vapidEnabled: !!(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY),
        pollIntervalMs: POLL_MS,
        autoReleaseDelayHours: AUTO_RELEASE_DELAY_S / 3600,
        autoRefundDelayDays: AUTO_REFUND_DELAY_S / 86400,
        retryQueue: Array.from(retryQueue.entries()).map(([key, e]) => ({
          key,
          orderId: e.order.externalId,
          marketplace: e.order.sourceMarketplace,
          amount: e.order.usdcAmount,
          attempts: e.attempts,
          maxRetries: MAX_RETRIES,
          state: e.state,
          error: e.error,
          lastAttemptAt: e.lastAttemptAt,
        })),
        proofGate: proofGate.snapshot(),
        watch: { lastScanAt: Math.max(watch.deliveredScanAt ?? 0, watch.openScanAt ?? 0) || null, delivered: watch.delivered, open: watch.open },
        liveTracking: orderTracking.snapshot(),
        chain: { expectedChainId: expectedChainId(BLOCKCHAIN), verified: chainVerified },
        actions: actionLog.slice(0, 30),
      })
    }

    // The recorded proof check for one order (shadow mode). Read-only; derived from the order's public proof.
    if (path.startsWith('/proof-check/') && req.method === 'GET') {
      const key = path.slice('/proof-check/'.length)
      if (!/^0x[0-9a-fA-F]{64}$/.test(key)) return json({ error: 'Invalid order key' }, 400)
      const record = proofGate.get(key)
      return record ? json(record) : json({ error: 'No proof check recorded for this order' }, 404)
    }

    if (path.startsWith('/order-tracking/') && req.method === 'GET') {
      const reply = await orderTracking.get(path.slice('/order-tracking/'.length))
      return json(reply.body, reply.status)
    }

    // One-time wallet setup
    if (path === '/agent/setup' && req.method === 'POST') {
      if (AGENT_WALLET_ID) return json({ error: 'Already configured. Remove VITE_AGENT_WALLET_ID from .env to recreate.' }, 400)
      try {
        const w = await setupAgentWallet()
        logAction({ timestamp: Date.now(), type: 'info', message: `Agent wallet created: ${w.address}` })
        return json({ ...w, instructions: [`VITE_AGENT_WALLET_SET_ID=${w.walletSetId}`, `VITE_AGENT_WALLET_ID=${w.walletId}`, `Fund wallet: ${w.address}`, 'Then redeploy the contract with platform=<address>'] })
      } catch (e) {
        return json({ error: (e as Error).message }, 500)
      }
    }

    // VAPID public key — browser needs this to subscribe
    if (path === '/agent/vapid-public-key' && req.method === 'GET') {
      return json({ vapidPublicKey: VAPID_PUBLIC_KEY || null })
    }

    // Register push subscription
    if (path === '/agent/push-subscribe' && req.method === 'POST') {
      try {
        const sub = await req.json() as PushSub
        if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return json({ error: 'Invalid subscription object' }, 400)
        pushSubscriptions.set(sub.endpoint, sub)
        logAction({ timestamp: Date.now(), type: 'info', message: `Worker subscribed for push notifications (${pushSubscriptions.size} total)` })
        return json({ ok: true, subscribers: pushSubscriptions.size })
      } catch { return json({ error: 'Invalid JSON' }, 400) }
    }

    // Unregister push subscription
    if (path === '/agent/push-unsubscribe' && req.method === 'POST') {
      try {
        const { endpoint } = await req.json() as { endpoint: string }
        if (endpoint) pushSubscriptions.delete(endpoint)
        return json({ ok: true, subscribers: pushSubscriptions.size })
      } catch { return json({ error: 'Invalid JSON' }, 400) }
    }

    // New-order webhook URL
    if (path === '/agent/new-order-webhook' && req.method === 'POST') {
      try {
        const body = await req.json() as { url?: string }
        if (!body.url || typeof body.url !== 'string') return json({ error: 'url is required' }, 400)
        ;(globalThis as Record<string, unknown>).__jaraNewOrderWebhook = body.url
        logAction({ timestamp: Date.now(), type: 'info', message: `New-order webhook updated: ${body.url}` })
        return json({ ok: true, url: body.url })
      } catch { return json({ error: 'Invalid JSON' }, 400) }
    }

    // Update alert webhook URL at runtime
    if (path === '/agent/alert-webhook' && req.method === 'POST') {
      try {
        const body = await req.json() as { url?: string }
        if (!body.url || typeof body.url !== 'string') return json({ error: 'url is required' }, 400)
        // Update the module-level variable at runtime (persists until restart)
        ;(globalThis as Record<string, unknown>).__jaraAlertWebhook = body.url
        logAction({ timestamp: Date.now(), type: 'info', message: `Alert webhook updated: ${body.url}` })
        return json({ ok: true, url: body.url })
      } catch {
        return json({ error: 'Invalid JSON' }, 400)
      }
    }

    // Manual trigger
    if (path === '/agent/run' && req.method === 'POST') {
      void runCycle()
      return json({ ok: true, message: 'Cycle triggered' })
    }

    // ── Shopify OAuth ──────────────────────────────────────────────────────────
    // Step 1: Initiate OAuth — redirect user to Shopify consent page
    // GET /shopify/install?shop=mystore.myshopify.com
    if (path === '/shopify/install' && req.method === 'GET') {
      const shop = url.searchParams.get('shop') ?? ''
      if (!shop || !shop.endsWith('.myshopify.com')) {
        return new Response('Missing or invalid shop parameter (must end in .myshopify.com)', { status: 400 })
      }
      const clientId = process.env.SHOPIFY_CLIENT_ID ?? ''
      if (!clientId) return new Response('SHOPIFY_CLIENT_ID not configured on server', { status: 503 })
      const redirectUri = encodeURIComponent(`${process.env.APP_URL ?? 'https://jarawork.online'}/api/shopify/callback`)
      const scopes = 'read_orders,read_fulfillments'
      const state = Buffer.from(`${Date.now()}-${shop}`).toString('base64')
      const authUrl = `https://${shop}/admin/oauth/authorize?client_id=${clientId}&scope=${scopes}&redirect_uri=${redirectUri}&state=${state}`
      return Response.redirect(authUrl, 302)
    }

    // Step 2: Callback — exchange code for access token, store per shop
    // GET /shopify/callback?shop=...&code=...&state=...
    if (path === '/shopify/callback' && req.method === 'GET') {
      const shop = url.searchParams.get('shop') ?? ''
      const code = url.searchParams.get('code') ?? ''
      const clientId     = process.env.SHOPIFY_CLIENT_ID ?? ''
      const clientSecret = process.env.SHOPIFY_CLIENT_SECRET ?? ''
      if (!shop || !code || !clientId || !clientSecret) {
        return new Response('Missing required parameters or server config', { status: 400 })
      }
      try {
        const tokenRes = await fetch(`https://${shop}/admin/oauth/access_token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
        })
        if (!tokenRes.ok) throw new Error(`Shopify token exchange failed: ${tokenRes.status}`)
        const tokenData = await tokenRes.json() as { access_token?: string }
        const accessToken = tokenData.access_token ?? ''
        if (!accessToken) throw new Error('No access_token in Shopify response')
        // Store token in memory keyed by shop domain
        shopifyTokens.set(shop, accessToken)
        logAction({ timestamp: Date.now(), type: 'info', message: `Shopify connected: ${shop}` })
        // Redirect back to app with success flag
        const appUrl = process.env.APP_URL ?? 'https://jarawork.online'
        return Response.redirect(`${appUrl}/?shopify_connected=${encodeURIComponent(shop)}`, 302)
      } catch (e) {
        logAction({ timestamp: Date.now(), type: 'error', message: `Shopify OAuth error: ${(e as Error).message}` })
        return new Response(`Shopify auth failed: ${(e as Error).message}`, { status: 500 })
      }
    }

    // Ping — returns 200 if a token is stored for this shop
    if (path === '/shopify/ping' && req.method === 'GET') {
      const shop = url.searchParams.get('shop') ?? ''
      return new Response(null, { status: shopifyTokens.has(shop) ? 200 : 503 })
    }

    // Orders — returns fulfilled orders for a connected shop
    if (path === '/shopify/orders' && req.method === 'GET') {
      const shop = url.searchParams.get('shop') ?? ''
      const token = shopifyTokens.get(shop)
      if (!token) return json({ error: 'Shop not connected. Complete OAuth first.' }, 401)
      try {
        const res = await fetch(
          `https://${shop}/admin/api/2024-01/orders.json?status=any&fulfillment_status=unfulfilled&limit=50`,
          { headers: { 'X-Shopify-Access-Token': token } }
        )
        if (!res.ok) {
          if (res.status === 401) shopifyTokens.delete(shop)  // token expired — force re-auth
          throw new Error(`Shopify orders API returned ${res.status}`)
        }
        const data = await res.json() as { orders?: unknown[] }
        return json({ orders: data.orders ?? [] })
      } catch (e) {
        return json({ error: (e as Error).message }, 500)
      }
    }

    // ── eBay OAuth ─────────────────────────────────────────────────────────────
    // Step 1: Initiate OAuth
    if (path === '/ebay/install' && req.method === 'GET') {
      const clientId = process.env.EBAY_CLIENT_ID ?? ''
      if (!clientId) return new Response('EBAY_CLIENT_ID not configured on server', { status: 503 })
      const ruName = process.env.EBAY_RU_NAME ?? 'Oodo_Malachi-OodoMala-JaraWo-kfznigiq'
      const scopes = encodeURIComponent('https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly')
      const state = Buffer.from(`ebay-${Date.now()}`).toString('base64')
      const authUrl = `https://auth.ebay.com/oauth2/authorize?client_id=${clientId}&response_type=code&redirect_uri=${encodeURIComponent(ruName)}&scope=${scopes}&state=${state}`
      return Response.redirect(authUrl, 302)
    }

    // Step 2: eBay OAuth callback
    if (path === '/ebay/callback' && req.method === 'GET') {
      const code       = url.searchParams.get('code') ?? ''
      const clientId     = process.env.EBAY_CLIENT_ID ?? ''
      const clientSecret = process.env.EBAY_CLIENT_SECRET ?? ''
      if (!code || !clientId || !clientSecret) {
        return new Response('Missing code or server config', { status: 400 })
      }
      const appUrl = process.env.APP_URL ?? 'https://jarawork.online'
      const ruName = process.env.EBAY_RU_NAME ?? 'Oodo_Malachi-OodoMala-JaraWo-kfznigiq'
      try {
        const creds = Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
        const tokenRes = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Authorization': `Basic ${creds}`,
          },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: ruName,
          }).toString(),
        })
        if (!tokenRes.ok) throw new Error(`eBay token exchange failed: ${tokenRes.status}`)
        const tokenData = await tokenRes.json() as { access_token?: string; refresh_token?: string; expires_in?: number }
        const accessToken = tokenData.access_token ?? ''
        if (!accessToken) throw new Error('No access_token in eBay response')
        ebayTokenSet = {
          accessToken,
          refreshToken: tokenData.refresh_token ?? '',
          expiresAt: Date.now() + (tokenData.expires_in ?? 7200) * 1000,
        }
        logAction({ timestamp: Date.now(), type: 'info', message: 'eBay connected via OAuth' })
        return Response.redirect(`${appUrl}/?ebay_connected=true`, 302)
      } catch (e) {
        logAction({ timestamp: Date.now(), type: 'error', message: `eBay OAuth error: ${(e as Error).message}` })
        return new Response(`eBay auth failed: ${(e as Error).message}`, { status: 500 })
      }
    }

    // eBay ping
    if (path === '/ebay/ping' && req.method === 'GET') {
      return new Response(null, { status: ebayTokenSet ? 200 : 503 })
    }

    // eBay orders — proxies Fulfillment API
    if (path === '/ebay/orders' && req.method === 'GET') {
      if (!ebayTokenSet) return json({ orders: [], note: 'eBay not connected. Complete OAuth first via /api/ebay/install.' })
      // Refresh token if within 5 minutes of expiry
      if (Date.now() > ebayTokenSet.expiresAt - 300_000 && ebayTokenSet.refreshToken) {
        try {
          const clientId     = process.env.EBAY_CLIENT_ID ?? ''
          const clientSecret = process.env.EBAY_CLIENT_SECRET ?? ''
          const creds = Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
          const refreshRes = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Authorization': `Basic ${creds}` },
            body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: ebayTokenSet.refreshToken }).toString(),
          })
          if (refreshRes.ok) {
            const rd = await refreshRes.json() as { access_token?: string; expires_in?: number }
            if (rd.access_token) {
              ebayTokenSet.accessToken = rd.access_token
              ebayTokenSet.expiresAt   = Date.now() + (rd.expires_in ?? 7200) * 1000
            }
          }
        } catch { /* use existing token if refresh fails */ }
      }
      try {
        const res = await fetch(
          'https://api.ebay.com/sell/fulfillment/v1/order?filter=orderfulfillmentstatus:%7BNOT_STARTED%7CIN_PROGRESS%7D&limit=50',
          { headers: { Authorization: `Bearer ${ebayTokenSet.accessToken}`, 'Content-Type': 'application/json' } }
        )
        if (!res.ok) {
          if (res.status === 401) ebayTokenSet = null
          throw new Error(`eBay orders API returned ${res.status}`)
        }
        const data = await res.json() as { orders?: unknown[] }
        return json({ orders: data.orders ?? [] })
      } catch (e) {
        return json({ error: (e as Error).message }, 500)
      }
    }

    // ── Amazon SP-API OAuth ────────────────────────────────────────────────────
    // Step 1: Initiate LWA (Login with Amazon) OAuth
    if (path === '/amazon/install' && req.method === 'GET') {
      const clientId = process.env.AMAZON_CLIENT_ID ?? process.env.AMAZON_LWA_CLIENT_ID ?? ''
      if (!clientId) return new Response('AMAZON_CLIENT_ID not configured on server', { status: 503 })
      const appUrl = process.env.APP_URL ?? 'https://jarawork.online'
      const redirectUri = encodeURIComponent(`${appUrl}/api/amazon/callback`)
      const state = Buffer.from(`amazon-${Date.now()}`).toString('base64')
      // SP-API application_id must also be set for the /apps/authorize endpoint
      const appId = process.env.AMAZON_APP_ID ?? ''
      if (!appId) return new Response('AMAZON_APP_ID not configured on server', { status: 503 })
      // Sellers authorize via Seller Central
      const authUrl = `https://sellercentral.amazon.com/apps/authorize/consent?application_id=${appId}&state=${state}&redirect_uri=${redirectUri}`
      return Response.redirect(authUrl, 302)
    }

    // Step 2: Amazon SP-API OAuth callback — exchange for LWA access token
    if (path === '/amazon/callback' && req.method === 'GET') {
      const spApiOauthCode = url.searchParams.get('spapi_oauth_code') ?? ''
      const sellingPartnerId = url.searchParams.get('selling_partner_id') ?? ''
      const clientId     = process.env.AMAZON_CLIENT_ID ?? process.env.AMAZON_LWA_CLIENT_ID ?? ''
      const clientSecret = process.env.AMAZON_CLIENT_SECRET ?? process.env.AMAZON_LWA_CLIENT_SECRET ?? ''
      if (!spApiOauthCode || !clientId || !clientSecret) {
        return new Response('Missing spapi_oauth_code or server config', { status: 400 })
      }
      const appUrl = process.env.APP_URL ?? 'https://jarawork.online'
      try {
        const tokenRes = await fetch('https://api.amazon.com/auth/o2/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code: spApiOauthCode,
            client_id: clientId,
            client_secret: clientSecret,
          }).toString(),
        })
        if (!tokenRes.ok) throw new Error(`Amazon token exchange failed: ${tokenRes.status}`)
        const tokenData = await tokenRes.json() as { access_token?: string; refresh_token?: string }
        const refreshToken = tokenData.refresh_token ?? ''
        if (!refreshToken) throw new Error('No refresh_token in Amazon response')
        amazonTokenSet = { refreshToken, sellerId: sellingPartnerId }
        logAction({ timestamp: Date.now(), type: 'info', message: `Amazon SP-API connected (seller: ${sellingPartnerId})` })
        return Response.redirect(`${appUrl}/?amazon_connected=true`, 302)
      } catch (e) {
        logAction({ timestamp: Date.now(), type: 'error', message: `Amazon OAuth error: ${(e as Error).message}` })
        return new Response(`Amazon auth failed: ${(e as Error).message}`, { status: 500 })
      }
    }

    // Amazon ping
    if (path === '/amazon/ping' && req.method === 'GET') {
      return new Response(null, { status: amazonTokenSet ? 200 : 503 })
    }

    // Amazon orders — exchanges refresh_token for access_token, then proxies SP-API
    if (path === '/amazon/orders' && req.method === 'GET') {
      if (!amazonTokenSet) return json({ orders: [], note: 'Amazon not connected. Complete OAuth first via /api/amazon/install.' })
      const marketplaceId = process.env.AMAZON_MARKETPLACE_ID ?? 'ATVPDKIKX0DER'
      try {
        // Always get a fresh LWA access token via refresh_token
        const clientId     = process.env.AMAZON_CLIENT_ID ?? process.env.AMAZON_LWA_CLIENT_ID ?? ''
        const clientSecret = process.env.AMAZON_CLIENT_SECRET ?? process.env.AMAZON_LWA_CLIENT_SECRET ?? ''
        const lwaRes = await fetch('https://api.amazon.com/auth/o2/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: amazonTokenSet.refreshToken,
            client_id: clientId,
            client_secret: clientSecret,
          }).toString(),
        })
        if (!lwaRes.ok) throw new Error(`LWA token refresh failed: ${lwaRes.status}`)
        const lwaData = await lwaRes.json() as { access_token?: string }
        const accessToken = lwaData.access_token ?? ''
        if (!accessToken) throw new Error('No access_token from LWA refresh')

        const createdAfter = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
        const params = new URLSearchParams({
          MarketplaceIds: marketplaceId,
          CreatedAfter: createdAfter,
          OrderStatuses: 'Unshipped,PartiallyShipped',
          ...(amazonTokenSet.sellerId ? { SellerId: amazonTokenSet.sellerId } : {}),
        })
        const res = await fetch(
          `https://sellingpartnerapi-na.amazon.com/orders/v0/orders?${params}`,
          { headers: { 'x-amz-access-token': accessToken, 'Content-Type': 'application/json' } }
        )
        if (!res.ok) {
          if (res.status === 401) amazonTokenSet = null
          throw new Error(`Amazon orders API returned ${res.status}`)
        }
        const data = await res.json() as { payload?: { Orders?: unknown[] } }
        return json({ orders: data.payload?.Orders ?? [] })
      } catch (e) {
        return json({ error: (e as Error).message }, 500)
      }
    }

    // Jumia relay (user pastes their own key — correct for Jumia's closed API)
    if (path === '/jumia/orders')  return json({ orders: [], note: 'Set JUMIA_API_KEY etc. in .env.' })
    if (path === '/jumia/ping')    return new Response(null, { status: process.env.JUMIA_API_KEY ? 200 : 503 })

    // Static file serving (production) — SPA fallback for all unmatched routes
    const staticRes = await serveStatic(path)
    if (staticRes) return staticRes

    return json({ error: 'Not found' }, 404)
  },
})

console.log(`[Agent] Listening on :${PORT}`)
console.log(`[Agent] Contract: ${CONTRACT_ADDRESS || '(not set)'}`)
console.log(`[Agent] Wallet:   ${AGENT_WALLET_ID || '(not set — POST /agent/setup)'}`)
console.log(`[Agent] Poll: ${POLL_MS / 1000}s | Release: ${AUTO_RELEASE_DELAY_S / 3600}h | Refund: ${AUTO_REFUND_DELAY_S / 86400}d`)
console.log(`[Agent] Dist dir: ${DIST_DIR} — index.html exists: ${existsSync(join(DIST_DIR, 'index.html'))}`)

// Kick off the polling loop
void runCycle()
setInterval(() => { void runCycle() }, POLL_MS)
