/**
 * Proof gate client for the live agent (SHADOW MODE ONLY).
 *
 * For each delivered order it quietly asks the Concordium proof validator what it would say about the delivery
 * proof, and remembers the answer for display. It has no way to change anything about an order: nothing in this
 * file calls the escrow, and the agent does not read the answers when it decides to release or refund.
 *
 *   - off (default): does nothing at all.
 *   - shadow: asks once per order (with a patient retry), records the answer.
 *
 * Everything the gate sends back is untrusted. It is checked field by field, shortened, and stored only if it
 * has the expected shape. Any failure is swallowed: this client must never throw into the release loop.
 */

export type GateOutcome = 'RELEASE_NOW' | 'FLAG_FOR_REVIEW' | 'DEFER_TO_TIMER'

export interface ProofCheckRecord {
  orderKey: string
  outcome: GateOutcome
  code: string
  reason: string
  kind?: string
  simulated?: boolean
  evidenceHash?: string
  paid: boolean
  paymentTx?: string
  checkedAt: string
  recordedAt: string
}

const OUTCOMES: readonly string[] = ['RELEASE_NOW', 'FLAG_FOR_REVIEW', 'DEFER_TO_TIMER']
const KINDS: readonly string[] = ['tracking', 'url', 'ipfs', 'text']
const HEX64 = /^[0-9a-f]{64}$/
const ORDER_KEY = /^0x[0-9a-fA-F]{64}$/

/** Keeps printable text only, and shortens it. Everything shown to a person goes through this. */
function clean(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  let out = ''
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    out += code < 0x20 || code === 0x7f ? ' ' : ch
    if (out.length >= max) break
  }
  return out.trim()
}

/** Turns the gate's answer into a record, or null if it does not have the expected shape. */
export function sanitizeGateAnswer(raw: unknown, orderKey: string, recordedAt: number): ProofCheckRecord | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r.outcome !== 'string' || !OUTCOMES.includes(r.outcome)) return null
  const code = clean(r.code, 64)
  const reason = clean(r.reason, 300)
  if (code === null || !/^[A-Z0-9_]{2,64}$/.test(code) || reason === null) return null
  const checkedAt = typeof r.checkedAt === 'string' && Number.isFinite(Date.parse(r.checkedAt)) ? new Date(Date.parse(r.checkedAt)).toISOString() : new Date(recordedAt).toISOString()
  return {
    orderKey: orderKey.toLowerCase(),
    outcome: r.outcome as GateOutcome,
    code,
    reason,
    ...(typeof r.kind === 'string' && KINDS.includes(r.kind) ? { kind: r.kind } : {}),
    ...(typeof r.simulated === 'boolean' ? { simulated: r.simulated } : {}),
    ...(typeof r.evidenceHash === 'string' && HEX64.test(r.evidenceHash) ? { evidenceHash: r.evidenceHash } : {}),
    paid: r.paid === true,
    ...(typeof r.paymentTx === 'string' && HEX64.test(r.paymentTx) ? { paymentTx: r.paymentTx } : {}),
    checkedAt,
    recordedAt: new Date(recordedAt).toISOString(),
  }
}

/** Answers that mean "try again later", not "this is the answer". */
function isTransient(record: ProofCheckRecord, raw: unknown): boolean {
  const cached = typeof raw === 'object' && raw !== null && (raw as Record<string, unknown>).cached === true
  // A parcel delivered before the order was claimed is a final finding the gate reaches without paying, so it is not "try again later".
  if (record.paid || cached || record.code === 'DELIVERED_BEFORE_ORDER') return false
  return true
}

export interface ProofGateOptions {
  mode: 'off' | 'shadow'
  /** Base address of the Concordium validator service, without a trailing slash. */
  url: string
  /** Shared secret for the gate. Never logged. */
  secret: string
  fetchFn?: typeof fetch
  now?: () => number
  timeoutMs?: number
  maxRecords?: number
  /** Waits before each retry; its length plus one is the most attempts per order. */
  backoffMs?: number[]
  log?: (message: string) => void
}

export interface ProofGate {
  /** Ask about an order once, in the background. Returns immediately and never throws. */
  /** `notBefore` is when the order was claimed (ISO). The gate uses it to rule out a parcel delivered before the order existed. */
  schedule(orderKey: string, proof: string, notBefore?: string): void
  get(orderKey: string): ProofCheckRecord | undefined
  /** `waiting` is orders the validator could not answer finally yet (for example the parcel is not delivered), still being retried. */
  snapshot(): { mode: 'off' | 'shadow'; active: boolean; recorded: number; pending: number; waiting: number }
}

export function createProofGate(options: ProofGateOptions): ProofGate {
  const active = options.mode === 'shadow' && options.url !== '' && options.secret !== ''
  const fetchFn = options.fetchFn ?? fetch
  const now = options.now ?? ((): number => Date.now())
  const timeoutMs = options.timeoutMs ?? 120_000
  const maxRecords = options.maxRecords ?? 1000
  // An inconclusive answer costs nothing, and a parcel can take a day or more to arrive, so the retries are spread over the 24 hours
  // before the normal release timer: 5 min, 20 min, 1 h, 3 h, 6 h, 12 h. That is at most seven asks per order.
  const backoff = options.backoffMs ?? [5 * 60_000, 20 * 60_000, 60 * 60_000, 3 * 3_600_000, 6 * 3_600_000, 12 * 3_600_000]
  const log = options.log ?? ((): void => undefined)

  const records = new Map<string, ProofCheckRecord>()
  const inFlight = new Set<string>()
  const attempts = new Map<string, { count: number; nextAt: number }>()
  // After the gate refuses our secret, stop asking for an hour instead of repeating a request that cannot work.
  let pausedUntil = 0

  function remember(record: ProofCheckRecord): void {
    records.set(record.orderKey, record)
    if (records.size > maxRecords) {
      const oldest = records.keys().next().value
      if (oldest !== undefined) records.delete(oldest)
    }
  }

  function retryLater(key: string, why: string, waitMs?: number): void {
    const entry = attempts.get(key) ?? { count: 0, nextAt: 0 }
    entry.count += 1
    entry.nextAt = now() + (waitMs ?? backoff[Math.min(entry.count - 1, backoff.length - 1)] ?? 3_600_000)
    attempts.set(key, entry)
    log(`Proof check for ${key.slice(0, 10)} did not complete (${why}); it will be tried again later.`)
  }

  async function ask(key: string, proof: string, notBefore: string | undefined): Promise<void> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetchFn(`${options.url}/gate/check`, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.secret}`, 'content-type': 'application/json' },
        body: JSON.stringify({ orderKey: key, proof, ...(notBefore !== undefined ? { notBefore } : {}) }),
        signal: controller.signal,
      })
      if (res.status === 401 || res.status === 404) {
        pausedUntil = now() + 3_600_000
        log(`The proof gate refused the request (HTTP ${res.status}). Check PROOF_GATE_URL and PROOF_GATE_SECRET. Pausing for an hour.`)
        return
      }
      if (res.status === 429) return retryLater(key, 'rate limited', 10 * 60_000)
      if (!res.ok) return retryLater(key, `HTTP ${res.status}`)
      const raw: unknown = await res.json()
      const record = sanitizeGateAnswer(raw, key, now())
      if (record === null) return retryLater(key, 'unexpected answer')
      if (isTransient(record, raw)) return retryLater(key, record.code)
      remember(record)
      attempts.delete(key)
      log(`Proof check for ${key.slice(0, 10)}: ${record.outcome} (${record.code}). Shadow mode: this has no effect on release.`)
    } catch (error) {
      retryLater(key, error instanceof Error && error.name === 'AbortError' ? 'timed out' : 'the request failed')
    } finally {
      clearTimeout(timer)
      inFlight.delete(key)
    }
  }

  return {
    schedule(orderKey, proof, notBefore) {
      try {
        if (!active || now() < pausedUntil) return
        if (!ORDER_KEY.test(orderKey) || typeof proof !== 'string' || proof.trim() === '' || proof.length > 1024) return
        const key = orderKey.toLowerCase()
        if (records.has(key) || inFlight.has(key)) return
        const entry = attempts.get(key)
        // At most backoff.length + 1 attempts per order, each after its waiting time.
        if (entry !== undefined && (entry.count > backoff.length || now() < entry.nextAt)) return
        inFlight.add(key)
        // A claim time is passed on only when it is a real date; anything else is simply left out.
        const claimedAt = typeof notBefore === 'string' && notBefore.length <= 40 && Number.isFinite(Date.parse(notBefore)) ? new Date(notBefore).toISOString() : undefined
        void ask(key, proof, claimedAt).catch(() => undefined)
      } catch {
        // Nothing here may ever reach the release loop.
      }
    },
    get: (orderKey) => records.get(orderKey.toLowerCase()),
    snapshot: () => {
      let waiting = 0
      for (const [key, entry] of attempts) if (!records.has(key) && entry.count <= backoff.length) waiting += 1
      return { mode: options.mode, active, recorded: records.size, pending: inFlight.size, waiting }
    },
  }
}
