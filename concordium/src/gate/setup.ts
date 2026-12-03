/**
 * Builds the real gate from the environment. Everything here fails closed: if any setting is missing or weak the
 * route stays disabled, and the reason names the setting, never its value.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs'
import { CONCORDIUM_TESTNET_CAIP2 } from '@x402/concordium'
import { hostedValidatorRegistry } from '../buyer/registry.ts'
import { PaidLog } from '../buyer/paidLog.ts'
import { cachedVerifier } from '../buyer/verifyCache.ts'
import { verifyValidator } from '../buyer/verifyValidator.ts'
import { createBuyer } from '../payments/buyer.ts'
import { checkKeyAgainstAccount } from '../payments/keycheck.ts'
import { SpendLog } from '../payments/spendLog.ts'
import { TESTNET_REGISTRY } from '../registry/types.ts'
import { createGate, GateResultStore, type Gate } from './gate.ts'

type Env = Record<string, string | undefined>

export type GateSetup = { enabled: true; gate: Gate; secret: string } | { enabled: false; reason: string }

export interface GateSetupOptions {
  /** The Agent Card file, used to find the endpoint the validator vouches for. */
  cardFile: string
  /** Live shipment tracking for the gate's free pre-payment check. Optional. */
  tracking?: import('../tracking/types.ts').TrackingService
  /** Does this key belong to this account? Replaceable in tests. */
  keyBelongs?: (address: string, privateKey: string) => Promise<boolean>
  log?: (event: string, data: Record<string, unknown>) => void
}

const off = (reason: string): GateSetup => ({ enabled: false, reason })

/** The MCP endpoint listed on the card, or null. */
export function cardEndpoint(cardFile: string): string | null {
  try {
    const card = JSON.parse(readFileSync(cardFile, 'utf8')) as { services?: { name?: string; endpoint?: string }[] }
    const mcp = card.services?.find((s) => String(s.name).toLowerCase() === 'mcp')
    return typeof mcp?.endpoint === 'string' ? mcp.endpoint : null
  } catch {
    return null
  }
}

/** The bytes served at the card address. https only, short timeout, size cap, no redirects. */
async function fetchCardBytes(uri: string): Promise<Uint8Array> {
  const url = new URL(uri)
  if (url.protocol !== 'https:') throw new Error('the card address must be https')
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8000) })
  if (!res.ok) throw new Error(`the card answered ${res.status}`)
  const bytes = new Uint8Array(await res.arrayBuffer())
  if (bytes.length > 65_536) throw new Error('the card is larger than 64 KiB')
  return bytes
}

async function defaultKeyBelongs(env: Env, address: string, key: string): Promise<boolean> {
  const client = new ConcordiumGRPCNodeClient(env.CCD_GRPC_HOST ?? 'grpc.testnet.concordium.com', Number(env.CCD_GRPC_PORT ?? 20000), credentials.createSsl(), { timeout: 20_000 })
  return (await checkKeyAgainstAccount(client, address, key)).belongs
}

export async function createGateFromEnv(env: Env, options: GateSetupOptions): Promise<GateSetup> {
  const secret = env.GATE_SHARED_SECRET ?? ''
  if (secret === '') return off('GATE_SHARED_SECRET is not set, so the gate is closed.')
  if (secret.length < 32) return off('GATE_SHARED_SECRET must be at least 32 characters, so the gate is closed.')

  const payerAddress = env.GATE_PAYER_ADDRESS ?? ''
  const payerKey = (env.GATE_PAYER_PRIVATE_KEY ?? '').trim().replace(/^0x/i, '')
  if (payerAddress === '') return off('GATE_PAYER_ADDRESS is not set, so the gate is closed.')
  if (!/^[0-9a-fA-F]{64}$/.test(payerKey)) return off('GATE_PAYER_PRIVATE_KEY is missing or not 64 hex characters, so the gate is closed.')
  const feePayer = env.GATE_ALLOWED_FEE_PAYER ?? env.CCD_FACILITATOR_ADDRESS ?? ''
  if (feePayer === '') return off('Neither GATE_ALLOWED_FEE_PAYER nor CCD_FACILITATOR_ADDRESS is set, so the gate is closed.')
  const serviceUrl = env.GATE_SERVICE_URL ?? cardEndpoint(options.cardFile)
  if (serviceUrl === null || serviceUrl === undefined) return off('No MCP endpoint is listed on the Agent Card and GATE_SERVICE_URL is not set, so the gate is closed.')

  let belongs = false
  try {
    belongs = await (options.keyBelongs ?? ((address, key) => defaultKeyBelongs(env, address, key)))(payerAddress, payerKey)
  } catch {
    return off('Could not check that GATE_PAYER_PRIVATE_KEY belongs to GATE_PAYER_ADDRESS, so the gate is closed.')
  }
  if (!belongs) return off('GATE_PAYER_PRIVATE_KEY does not belong to GATE_PAYER_ADDRESS, so the gate is closed.')

  const badge = env.GATE_BADGE ?? env.REGISTRY_TOKEN_ADDRESS ?? 'JyP9YR6Wk3YPaGx3e8zyu'
  const dataDir = env.GATE_DATA_DIR ?? '.data'
  const log = options.log ?? ((): void => undefined)
  const registry = hostedValidatorRegistry()
  const verify = cachedVerifier((b) => verifyValidator(b, { registry, trustedRegistry: TESTNET_REGISTRY, serviceUrl, fetchCard: fetchCardBytes }))
  const spendLog = new SpendLog(join(dataDir, 'gate-spend.jsonl'))
  const policy = {
    network: CONCORDIUM_TESTNET_CAIP2,
    registryTokenAddress: badge,
    allowedFeePayer: feePayer,
    maxPerPaymentMicro: BigInt(env.GATE_MAX_PER_PAYMENT_MICRO ?? '15000000'),
    dailyMaxMicro: BigInt(env.GATE_DAILY_MAX_MICRO ?? '150000000'),
  }
  // One buyer per endpoint, created when first needed. The decision logic only ever asks for the endpoint it verified.
  const buyers = new Map<string, Promise<Awaited<ReturnType<typeof createBuyer>>>>()
  const payerFor = (endpoint: string) => ({
    validate: async (proof: string, orderRef?: string) => {
      let buyer = buyers.get(endpoint)
      if (buyer === undefined) {
        buyer = createBuyer({ url: new URL(endpoint), payerAddress, payerPrivateKey: payerKey, policy, spendLog }, (event, data) => log(event, data))
        buyers.set(endpoint, buyer)
      }
      return (await buyer).validate(proof, orderRef)
    },
  })
  const gate = createGate({ badge, verify, payerFor, paidLog: new PaidLog(join(dataDir, 'gate-paid.jsonl')), results: new GateResultStore(join(dataDir, 'gate-results.jsonl')), ...(options.tracking !== undefined ? { tracking: options.tracking } : {}), log })
  return { enabled: true, gate, secret }
}
