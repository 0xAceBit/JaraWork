/**
 * Delivery proofs: the format stored on-chain, how it is read back, and how it is shown safely.
 *
 * A proof is untrusted text. It lives on-chain, so anyone can store anything there by calling the
 * contract directly and skipping the form. Everything that turns a proof into a link must go through
 * safeLinkHref(), ipfsCid() or trackingUrl(), which return null when the value is not safe.
 *
 * Stored format (a JSON string, kept under MAX_PROOF_CHARS):
 *   {"type":"tracking","value":"1Z999AA10123456784","carrier":"UPS","note":"..."}
 *   {"type":"url","value":"https://...","note":"..."}
 *   {"type":"ipfs","value":"Qm...","note":"..."}
 *   {"type":"text","value":"Completed via phone call, ref: TKT-8821","note":""}
 */

export const PROOF_TYPES = ['tracking', 'url', 'ipfs', 'text'] as const
export type ProofType = (typeof PROOF_TYPES)[number]

export const CARRIERS = ['UPS', 'FedEx', 'USPS', 'DHL', 'Other'] as const

/** Upper bound for the whole serialised proof, wrapper and note included. */
export const MAX_PROOF_CHARS = 500
export const MAX_NOTE_CHARS = 120

export interface DeliveryProof {
  type: ProofType
  value: string
  carrier?: string
  note?: string
}

export function serializeProof(p: DeliveryProof): string {
  return JSON.stringify({ type: p.type, value: p.value, carrier: p.carrier ?? '', note: p.note ?? '' })
}

function isProofType(x: unknown): x is ProofType {
  return typeof x === 'string' && (PROOF_TYPES as readonly string[]).includes(x)
}

/** Reads a stored proof. Plain text that is not JSON is an old free-form proof and counts as text. */
export function parseDeliveryProof(raw: string): DeliveryProof | null {
  if (!raw) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { type: 'text', value: raw }
  }
  if (typeof parsed !== 'object' || parsed === null) return { type: 'text', value: raw }
  const p = parsed as Record<string, unknown>
  if (!isProofType(p.type) || typeof p.value !== 'string') return null
  return {
    type: p.type,
    value: p.value,
    carrier: typeof p.carrier === 'string' && p.carrier !== '' ? p.carrier : undefined,
    note: typeof p.note === 'string' && p.note !== '' ? p.note : undefined,
  }
}

// ─── Safe links ──────────────────────────────────────────────────────────────

/**
 * The address to put in a clickable link, or null. Only http and https, no credentials, no spaces or
 * control characters. A stored `javascript:` or `data:` value must never become a link.
 */
export function safeLinkHref(value: string): string | null {
  if (value.length === 0 || value.length > 2048) return null
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x20 || code === 0x7f) return null
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username !== '' || url.password !== '' || url.hostname === '') return null
  return url.href
}

const CID_V0 = /^Qm[1-9A-HJ-NP-Za-km-z]{44}$/
const CID_V1 = /^b[a-z2-7]{58,}$/

/** The bare content identifier, or null if the value is not one. */
export function ipfsCid(value: string): string | null {
  const clean = value.trim().replace(/^ipfs:\/\//i, '').replace(/^\/ipfs\//i, '')
  return CID_V0.test(clean) || CID_V1.test(clean) ? clean : null
}

export function ipfsGatewayUrl(cid: string): string {
  return `https://ipfs.io/ipfs/${cid}`
}

export function normalizeTracking(raw: string): string {
  return raw.replace(/[\s-]/g, '').toUpperCase()
}

/**
 * A link to the carrier's own tracking page, or null. Only UPS and FedEx are linked: their page
 * addresses were checked. USPS and DHL block automated checks, so their format is not verified here
 * and those numbers are shown as plain text.
 */
export function trackingUrl(carrier: string | undefined, value: string): string | null {
  const n = normalizeTracking(value)
  if (!/^[A-Z0-9]{6,40}$/.test(n)) return null
  if (carrier === 'UPS') return `https://www.ups.com/track?loc=en_US&tracknum=${n}`
  if (carrier === 'FedEx') return `https://www.fedex.com/fedextrack/?trknbr=${n}`
  return null
}

/**
 * A link that opens JaraWork's own tracker page (the validator's "Track a shipment" card) on this parcel, already looked up.
 * `base` is the validator's address. Anything that is not a plain https origin, or a number that is not clean, gives no link.
 */
export function trackerPageUrl(base: string, carrier: string | undefined, value: string): string | null {
  const n = normalizeTracking(value)
  if (!/^[A-Z0-9]{6,40}$/.test(n)) return null
  let origin: string
  try {
    const u = new URL(base)
    if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.pathname !== '/' || u.search !== '' || u.hash !== '') return null
    origin = u.origin
  } catch {
    return null
  }
  const query = new URLSearchParams({ number: n })
  if (carrier === 'UPS' || carrier === 'FedEx' || carrier === 'USPS') query.set('carrier', carrier)
  return `${origin}/?${query.toString()}#track-card`
}

// ─── Validation used by the worker form ──────────────────────────────────────
// These follow the proof validator's own rules (concordium/src/validator), so a proof the form accepts is
// not one the validator rejects for its format. "Other" stays permissive because local carriers use formats
// nobody can check here; the hint says so.

export interface ValidationResult {
  valid: boolean
  hint: string
}

const ok = (hint: string): ValidationResult => ({ valid: true, hint })
const bad = (hint: string): ValidationResult => ({ valid: false, hint })

/** UPU S10 check digit: weights over the 8 serial digits, 10 maps to 0, 11 maps to 5. */
export function s10CheckDigit(serial: string): number {
  const weights = [8, 6, 4, 2, 3, 5, 9, 7]
  let sum = 0
  for (let i = 0; i < 8; i += 1) sum += Number(serial[i]) * (weights[i] ?? 0)
  const check = 11 - (sum % 11)
  if (check === 10) return 0
  if (check === 11) return 5
  return check
}

const DIGIT_FORMATS: Record<number, string> = {
  10: 'DHL Express',
  12: 'FedEx Express',
  15: 'FedEx Ground',
  20: 'USPS',
  22: 'USPS or FedEx',
}

export function validateTracking(value: string, carrier: string): ValidationResult {
  const v = normalizeTracking(value)
  if (!v) return bad('Enter a tracking number')
  if (v.length < 6) return bad('Too short to be a valid tracking number')
  if (new Set(v).size === 1) return bad('That looks like a placeholder, not a real tracking number')

  const isS10 = /^[A-Z]{2}\d{9}[A-Z]{2}$/.test(v)
  if (isS10 && Number(v[10]) !== s10CheckDigit(v.slice(2, 10))) return bad('The check digit of this postal tracking number is wrong. Check for a typo.')
  const isUps = /^1Z[0-9A-Z]{16}$/.test(v)
  const isDigits = /^\d+$/.test(v)
  const digitsLen = isDigits ? v.length : 0

  switch (carrier) {
    case 'UPS':
      return isUps ? ok('Looks like a valid UPS number') : bad("Doesn't match the UPS format (1Z followed by 16 letters or digits)")
    case 'FedEx':
      return [12, 15, 20, 22].includes(digitsLen) ? ok('Looks like a valid FedEx number') : bad("Doesn't match a FedEx format (12, 15, 20 or 22 digits)")
    case 'USPS':
      return [20, 22].includes(digitsLen) || isS10 ? ok('Looks like a valid USPS number') : bad("Doesn't match a USPS format (20 or 22 digits, or an international number)")
    case 'DHL':
      return digitsLen === 10 || isS10 ? ok('Looks like a valid DHL number') : bad("Doesn't match a DHL format (10 digits, or an international number)")
    default: {
      if (isS10) return ok('Valid postal tracking number')
      if (isUps) return ok('Looks like a valid UPS number')
      const known = DIGIT_FORMATS[digitsLen]
      if (known !== undefined) return ok(`Looks like a ${known} number`)
      return ok("Accepted, but this format can't be checked and may be flagged for review")
    }
  }
}

export function validateLink(value: string): ValidationResult {
  const v = value.trim()
  if (!v) return bad('Enter a link')
  const href = safeLinkHref(v)
  if (href === null) return bad('Not a usable link. Use a full https:// address with no spaces.')
  if (!href.startsWith('https://')) return bad('Use an https:// link. Plain http links are not accepted.')
  return ok('Valid link')
}

export function validateIpfs(value: string): ValidationResult {
  const v = value.trim()
  if (!v) return bad('Enter a CID or ipfs:// link')
  return ipfsCid(v) === null ? bad('Paste a valid IPFS CID (Qm… or bafy…) or an ipfs:// link') : ok('Valid IPFS content identifier')
}

const TEXT_MIN = 10

export function validateText(value: string): ValidationResult {
  const v = value.trim()
  if (!v) return bad('Enter a delivery description')
  if (v.length < TEXT_MIN) return bad(`Too brief. Add more detail (${v.length}/${TEXT_MIN} characters minimum)`)
  return ok('Free text cannot be checked automatically. A tracking number, link or IPFS file is easier to verify.')
}

/** The whole proof as it will be stored: checks the type's own rules, then the on-chain size. */
export function validateProof(p: DeliveryProof): ValidationResult {
  const value = p.value.trim()
  const own =
    p.type === 'tracking' ? validateTracking(value, p.carrier ?? '')
    : p.type === 'url' ? validateLink(value)
    : p.type === 'ipfs' ? validateIpfs(value)
    : validateText(value)
  if (!own.valid) return own
  const size = serializeProof({ ...p, value }).length
  if (size > MAX_PROOF_CHARS) return bad(`Too long to store: ${size}/${MAX_PROOF_CHARS} characters. Shorten the proof or the note.`)
  return { valid: true, hint: `${own.hint} (${size}/${MAX_PROOF_CHARS} characters)` }
}
