/**
 * The gate: lets a system that cannot run the Concordium SDK ask "what would the validator say about this
 * order's delivery proof?" and get one decision back.
 *
 * It answers; it never releases anything. It holds no order data beyond what the caller sends, it touches no
 * escrow, and it runs the same buyer as the rest of this module: verify the validator from the registry, pay
 * for the check in CCD, check the verdict, then decide. The caller (the live JaraWork agent, in shadow mode)
 * only records the answer.
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { decideRelease, type DecideDeps, type Outcome } from '../buyer/decide.ts'
import { StubOrderStore } from '../buyer/orderStore.ts'
import type { PaidLog } from '../buyer/paidLog.ts'
import { parseProof } from '../service/envelope.ts'
import type { TrackingService } from '../tracking/types.ts'

/** The same limit the validator applies to a proof. */
export const MAX_GATE_PROOF_CHARS = 1024

export interface GateRequest {
  /** The escrow's order key, 32 bytes as 0x and 64 hex characters. */
  orderKey: string
  /** The exact deliveryProof string stored on the order. */
  proof: string
  /**
   * Optional ISO time the order was claimed. A parcel the carrier reports as delivered BEFORE this time cannot be the delivery
   * for this order, so the gate does not pay to check it. Only live tracking data is ever used for this.
   */
  notBefore?: string
}

export type ParsedGateRequest = { ok: true; value: GateRequest } | { ok: false; reason: string }

export function parseGateRequest(body: unknown): ParsedGateRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { ok: false, reason: 'The body must be a JSON object.' }
  const { orderKey, proof, notBefore } = body as Record<string, unknown>
  if (typeof orderKey !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(orderKey)) return { ok: false, reason: 'orderKey must be 0x followed by 64 hex characters.' }
  if (typeof proof !== 'string' || proof.trim() === '') return { ok: false, reason: 'proof must be a non-empty string.' }
  if (proof.length > MAX_GATE_PROOF_CHARS) return { ok: false, reason: `proof is longer than ${MAX_GATE_PROOF_CHARS} characters.` }
  let claimedAt: string | undefined
  if (notBefore !== undefined) {
    if (typeof notBefore !== 'string' || notBefore.length > 40 || Number.isNaN(Date.parse(notBefore))) return { ok: false, reason: 'notBefore must be an ISO date and time.' }
    claimedAt = new Date(notBefore).toISOString()
  }
  return { ok: true, value: { orderKey: orderKey.toLowerCase(), proof, ...(claimedAt !== undefined ? { notBefore: claimedAt } : {}) } }
}

/** A short, stable reference for the validator's logs: 40 hex characters of the order key. */
export function orderRefFor(orderKey: string): string {
  return `o-${orderKey.slice(2, 42).toLowerCase()}`
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

export interface GateResult {
  orderKey: string
  orderRef: string
  /** SHA-256 of the proof that was checked, so a result is never reused for a different proof. */
  proofSha256: string
  outcome: Outcome
  code: string
  reason: string
  kind?: string
  simulated?: boolean
  evidenceHash?: string
  /** True when this ask caused a payment. A repeat answered from memory is not a new payment. */
  paid: boolean
  /** The Concordium transaction that paid for the check. */
  paymentTx?: string
  checkedAt: string
  cached?: boolean
}

/** Remembers final answers so asking again about the same order never pays twice. Optional file for restarts. */
export class GateResultStore {
  private readonly byKey = new Map<string, GateResult>()
  private readonly file: string | null

  constructor(file: string | null) {
    this.file = file
    if (file !== null && existsSync(file)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (line.trim() === '') continue
        try {
          const r = JSON.parse(line) as GateResult
          this.byKey.set(`${r.orderRef}:${r.proofSha256}`, r)
        } catch {
          // A torn last line after a crash is ignored; the next ask is simply answered again.
        }
      }
    }
  }

  get(orderRef: string, proofSha256: string): GateResult | undefined {
    return this.byKey.get(`${orderRef}:${proofSha256}`)
  }

  put(result: GateResult): void {
    this.byKey.set(`${result.orderRef}:${result.proofSha256}`, result)
    if (this.file !== null) {
      mkdirSync(dirname(this.file), { recursive: true })
      appendFileSync(this.file, `${JSON.stringify(result)}\n`)
    }
  }

  get size(): number {
    return this.byKey.size
  }
}

export interface GateOptions {
  badge: string
  verify: DecideDeps['verify']
  payerFor: DecideDeps['payerFor']
  paidLog: PaidLog
  results: GateResultStore
  /** Live shipment tracking, used before paying to rule out a parcel that was delivered before the order existed. */
  tracking?: TrackingService
  now?: () => Date
  log?: (event: string, data: Record<string, unknown>) => void
}

export interface Gate {
  check(request: GateRequest): Promise<GateResult>
}

export function createGate(options: GateOptions): Gate {
  const now = options.now ?? ((): Date => new Date())
  const log = options.log ?? ((): void => undefined)
  // One check at a time: two payments from the same account at once would collide on its sequence number.
  let tail: Promise<unknown> = Promise.resolve()

  /**
   * Free, and before any payment: if live tracking says the parcel was delivered before the order was claimed, there is nothing
   * to pay for. Demo data, a lookup that fails, or anything unclear never decides this: the gate simply carries on and asks.
   */
  async function deliveredBeforeClaim(request: GateRequest, base: Pick<GateResult, 'orderKey' | 'orderRef' | 'proofSha256' | 'checkedAt'>): Promise<GateResult | null> {
    if (options.tracking === undefined || request.notBefore === undefined) return null
    const parsed = parseProof(request.proof)
    if (!parsed.ok || parsed.envelope.type !== 'tracking') return null
    try {
      const info = await options.tracking.track(parsed.envelope.value, parsed.envelope.carrier)
      if (!info.live || info.state !== 'delivered' || info.deliveredAt === null) return null
      if (!(Date.parse(info.deliveredAt) < Date.parse(request.notBefore))) return null
      return {
        ...base,
        outcome: 'FLAG_FOR_REVIEW',
        code: 'DELIVERED_BEFORE_ORDER',
        reason: 'The carrier reports this parcel as delivered before the order was claimed, so it is probably not the delivery for this order.',
        paid: false,
        kind: 'tracking',
        simulated: false,
        evidenceHash: sha256(JSON.stringify({ number: info.number, deliveredAt: info.deliveredAt, notBefore: request.notBefore })),
      }
    } catch {
      return null
    }
  }

  async function run(request: GateRequest): Promise<GateResult> {
    const orderRef = orderRefFor(request.orderKey)
    const proofSha256 = sha256(request.proof)
    const known = options.results.get(orderRef, proofSha256)
    if (known !== undefined) return { ...known, paid: false, cached: true }

    const base = { orderKey: request.orderKey, orderRef, proofSha256, checkedAt: now().toISOString() }
    const early = await deliveredBeforeClaim(request, base)
    if (early !== null) {
      options.results.put(early)
      log('gate.precheck', { orderRef, code: early.code })
      return early
    }
    try {
      // A throwaway one-order store: the decision logic is shared with the rest of the buyer, nothing is kept.
      const store = new StubOrderStore([{ key: request.orderKey, orderRef, amountDisplay: 'n/a', proof: request.proof, status: 'Delivered' }])
      const order = store.get(request.orderKey)
      if (order === undefined) throw new Error('order missing from the one-order store')
      const decision = await decideRelease(order, { badge: options.badge, verify: options.verify, payerFor: options.payerFor, paidLog: options.paidLog, demoMode: false, log })
      const result: GateResult = {
        ...base,
        outcome: decision.outcome,
        code: decision.code,
        reason: decision.reason,
        paid: decision.paidCalls > 0,
        ...(decision.kind !== undefined ? { kind: decision.kind } : {}),
        ...(decision.simulated !== undefined ? { simulated: decision.simulated } : {}),
        ...(decision.evidenceHash !== undefined ? { evidenceHash: decision.evidenceHash } : {}),
        ...(decision.txHash !== undefined ? { paymentTx: decision.txHash } : {}),
      }
      // Remember only an answer that was paid for. A refusal, an outage or an inconclusive result may well change,
      // so asking again later must be allowed to try again.
      if (decision.paidCalls > 0 && decision.evidenceHash !== undefined) options.results.put(result)
      log('gate.checked', { orderRef, outcome: result.outcome, code: result.code, paid: result.paid })
      return result
    } catch (error) {
      log('gate.error', { orderRef, error: String(error).slice(0, 200) })
      return { ...base, outcome: 'DEFER_TO_TIMER', code: 'GATE_ERROR', reason: 'The check could not be completed. Nothing was decided.', paid: false }
    }
  }

  return {
    check(request: GateRequest): Promise<GateResult> {
      const job = tail.then(() => run(request))
      tail = job.catch(() => undefined)
      return job
    },
  }
}
