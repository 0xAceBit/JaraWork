/**
 * End-to-end x402 test on Concordium testnet: real server, real buyer, real sponsored payments.
 * SPENDS testnet CCD (the buyer pays the price, the sponsor pays fees). Log: trajectory/x402/.
 * Usage: node scripts/x402-e2e.ts
 */
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs'
import { createAppServer } from '../server.mjs'
import { readBalances } from '../src/payments/accounting.ts'
import { createBuyer } from '../src/payments/buyer.ts'
import { SpendLog } from '../src/payments/spendLog.ts'
import type { BuyerPolicy } from '../src/payments/buyer.ts'
import { loadPaymentsConfig } from '../src/payments/config.ts'
import { createPaymentContext } from '../src/payments/paymentContext.ts'
import { checkKeyAgainstAccount } from '../src/payments/keycheck.ts'
import { config as chainConfig, paths } from './registry/lib.ts'

const PAYER = process.env.CCD_PAYER_ADDRESS ?? '3HKu4eSXZBTeCmf6XV51EQ1HuBe3tDNDo1TbDcEBzPgYrRHg1V'
const payerKey = (process.env.CCD_PAYER_PRIVATE_KEY ?? '').trim().replace(/^0x/i, '')
const logDir = join(paths.root, 'trajectory', 'x402')
const ledgerFile = join(paths.data, 'e2e-ledger.jsonl')
mkdirSync(logDir, { recursive: true })
rmSync(ledgerFile, { force: true })
const logFile = join(logDir, `e2e-${new Date().toISOString().replace(/[:.]/g, '-')}.log`)

const log = (event: string, data: Record<string, unknown> = {}): void => {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...data }, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))
  console.log(line)
  appendFileSync(logFile, `${line}\n`)
}
let failures = 0
const expect = (ok: boolean, what: string, detail: unknown = ''): void => {
  log(ok ? 'PASS' : 'FAIL', { what, detail })
  if (!ok) failures += 1
}
const proof = (type: string, value: string, carrier = ''): string => JSON.stringify({ type, value, carrier, note: '' })

process.env.X402_ALLOW_EPHEMERAL_LEDGER = 'true' // a local test file, declared on purpose
process.env.X402_MAX_UNCHARGED_PER_MIN = '4' // small, so the free-work cap is easy to reach
process.env.X402_LEDGER_FILE = ledgerFile
process.env.PAYER_DAILY_MAX_MICRO = '15000000' // two payments of 7.5 CCD, so the third must hit the cap
const cfg = loadPaymentsConfig()
if (cfg === null || !/^[0-9a-fA-F]{64}$/.test(payerKey)) throw new Error('Missing sponsor or payer key in concordium/.env.')

const chain = new ConcordiumGRPCNodeClient(cfg.grpcHost, cfg.grpcPort, credentials.createSsl(), { timeout: 20_000 })
// Preflight: a wrong key must STOP the run before any money can move.
for (const [name, account, key] of [
  ['payer', PAYER, payerKey],
  ['sponsor', cfg.facilitatorAddress, cfg.facilitatorPrivateKey],
] as const) {
  const check = await checkKeyAgainstAccount(chain, account, key)
  log(check.belongs ? 'PASS' : 'ABORT', { what: `${name} key belongs to ${account}`, derivedPublicKey: check.derivedPublicKey, onChainPublicKeys: check.onChainKeys })
  if (!check.belongs) process.exit(2)
}

const serverRefusals: string[] = []
const payments = await createPaymentContext(cfg, chain, (event, data) => {
  if (event === 'x402.refused') serverRefusals.push(String(data.why))
  log(event, data)
})
if (payments.payTo === PAYER) {
  log('ABORT', { what: 'the payer and the payee are the same account' })
  process.exit(2)
}
const who = [PAYER, payments.payTo, cfg.facilitatorAddress]
const before = await readBalances(chain, who)
log('balances.before', { payer: before[PAYER], payee: before[payments.payTo], sponsor: before[cfg.facilitatorAddress] })

const server = createAppServer({ wrap: payments.wrap, paymentStatus: payments.status })
await new Promise<void>((resolve) => server.listen(0, resolve))
const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`)

const policy: BuyerPolicy = {
  network: cfg.network,
  registryTokenAddress: cfg.registryTokenAddress,
  allowedFeePayer: cfg.facilitatorAddress,
  maxPerPaymentMicro: cfg.priceMicro * 2n,
  dailyMaxMicro: 1_000_000_000n,
}
let capturedPaid: string | null = null
const capturingFetch: typeof fetch = async (input, init) => {
  if (typeof init?.body === 'string' && init.body.includes('x402/payment')) capturedPaid = init.body
  return fetch(input, init)
}
const open = (over: Partial<BuyerPolicy> = {}, capture = false) =>
  createBuyer({ url, payerAddress: PAYER, payerPrivateKey: payerKey, policy: { ...policy, ...over }, spendLog: new SpendLog(null), ...(capture ? { fetch: capturingFetch } : {}) }, log)

// 1. Hostile buyer policies: each must refuse BEFORE any money moves.
for (const [name, over] of [
  ['price above the per-payment cap', { maxPerPaymentMicro: 1_000_000n }],
  ['server payee differs from the registry wallet', { registryTokenAddress: 'JyP9TtQC3HCNrTYR3sc2T' }],
  ['fee payer is not the allowed sponsor', { allowedFeePayer: PAYER }],
] as const) {
  const buyer = await open(over)
  const result = await buyer.validate(proof('tracking', '1Z999AA10123456784', 'UPS'))
  expect(result.refusedByBuyer !== null && !result.paymentMade, `buyer refuses: ${name}`, result.refusedByBuyer)
  await buyer.close()
}
const afterRefusals = await readBalances(chain, who)
expect(afterRefusals[PAYER] === before[PAYER], 'no money moved during the refusals')

// 2. Honest buyer: paid call #1, retry (no second charge), paid call #2, third call over the cap.
const buyer = await open({}, true)
const first = await buyer.validate(proof('tracking', '1Z999AA10123456784', 'UPS'), 'order-1')
expect(first.paymentMade && first.verdict?.verdict === 'pass', 'paid call 1: verdict returned after settlement', first.settlement)
if (!(first.paymentMade && first.verdict?.verdict === 'pass')) {
  log('DIAGNOSTIC', { whatTheBuyerGot: first.raw, refusedByBuyer: first.refusedByBuyer, ledger: payments.ledger.all() })
  process.exit(1) // stop here: the later steps depend on a settled payment
}
expect(payments.ledger.all().filter((r) => r.status === 'settled').length === 1, 'ledger holds one settled payment')

const retry = await buyer.validate(proof('tracking', '1Z999AA10123456784', 'UPS'), 'order-1')
expect(retry.verdict?.evidenceHash === first.verdict?.evidenceHash, 'retry returns the stored verdict')
const live = (): number => payments.ledger.all().filter((r) => r.status !== 'failed').length
expect(live() === 1, 'retry created no second payment')
expect(retry.paymentMade === false, 'the retry was not charged')

// F1: a forged payment that only names the real payer must NOT return the stored verdict.
const forgedMeta = { 'x402/payment': { x402Version: 2, accepted: {}, payload: { signedTransaction: { header: { sender: PAYER } } } } }
const forgedRes = await fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'validate_delivery_proof', arguments: { proof: proof('tracking', '1Z999AA10123456784', 'UPS'), orderRef: 'order-1' }, _meta: forgedMeta } }),
})
const forgedJson = (await forgedRes.json()) as { result?: { content?: { text?: string }[] } }
const forgedText = forgedJson.result?.content?.[0]?.text ?? ''
log('attack.forged_cache_request', { gotVerdict: forgedText.includes('evidenceHash'), answer: forgedText.slice(0, 80) })
expect(!forgedText.includes('evidenceHash'), 'F1: a forged payment naming the real payer gets NO stored verdict')

// F5: answers that are not answers are not charged.
const beforeNonAnswers = await readBalances(chain, who)
const malformed = await buyer.validate('', 'order-bad')
expect(malformed.verdict?.code === 'BAD_INPUT' && malformed.paymentMade === false, 'F5: malformed input answers BAD_INPUT and is not charged', malformed.verdict?.code)
const inTransit = await buyer.validate(proof('tracking', '123456789012', 'FedEx'), 'order-transit')
expect(inTransit.verdict?.retryable === true && inTransit.paymentMade === false, 'F5: an inconclusive check is not charged', inTransit.verdict?.code)
const afterNonAnswers = await readBalances(chain, who)
expect(afterNonAnswers[PAYER] === beforeNonAnswers[PAYER] && afterNonAnswers[cfg.facilitatorAddress] === beforeNonAnswers[cfg.facilitatorAddress], 'F5: no money moved for the non-answers')
expect(payments.ledger.all().filter((r) => r.status === 'settled').length === 1, 'still exactly one settled payment')

// #3: a payer that keeps asking for answers that end up uncharged is refused, and no money moves.
// This runs while the payer's daily cap still has room, so only the free-work limit can be what refuses it.
const beforeBurst = await readBalances(chain, who)
let blockedAt = 0
let answeredFree = 0
for (let i = 1; i <= 8; i += 1) {
  const r = await buyer.validate(proof('tracking', '123456789012', 'FedEx'), `order-free-${i}`)
  if (r.verdict === null) {
    blockedAt = i
    break
  }
  if (r.paymentMade === false && r.verdict.retryable === true) answeredFree += 1
}
const afterBurst = await readBalances(chain, who)
log('burst.free_work', { blockedAt, answeredFree, serverRefusals })
expect(blockedAt >= 1 && blockedAt <= 6 && answeredFree >= 1, '#3: a payer asking for too many uncharged answers is refused', { blockedAt, answeredFree })
expect(serverRefusals.includes('TOO_MANY_UNCHARGED') && !serverRefusals.includes('CAP_PAYER_DAILY'), '#3: it was the free-work limit that refused it, not the spend cap', serverRefusals)
expect(afterBurst[PAYER] === beforeBurst[PAYER] && afterBurst[cfg.facilitatorAddress] === beforeBurst[cfg.facilitatorAddress], '#3: no money moved during the burst')
log('burst.waiting', { seconds: 62, why: 'the free-work window is 60 seconds; the payer must be allowed back before the next paid call' })
await new Promise<void>((resolve) => setTimeout(resolve, 62_000))

const second = await buyer.validate(proof('url', 'https://example.com/proof/42'), 'order-2')
expect(second.paymentMade && second.verdict?.verdict === 'pass', 'paid call 2 settled', second.settlement)
const paidBody = capturedPaid

const third = await buyer.validate(proof('ipfs', 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG'), 'order-3')
expect(third.verdict === null && live() === 2, 'third payment refused by the payer daily cap, nothing charged', third.isError)

// 3. Replay: present the already used signed payment again for a different proof.
if (paidBody !== null) {
  const forged = JSON.parse(paidBody) as { params: { arguments: { proof: string } } }
  forged.params.arguments.proof = proof('url', 'https://example.org/other')
  const replay = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(forged) })
  const replayText = await replay.text()
  expect(!replayText.includes('"verdict":"pass"') && live() === 2, 'replayed signed payment gets no verdict and no new payment')
}
await buyer.close()

// 4. Reconcile: what the sponsor paid versus what the buyer paid.
const after = await readBalances(chain, who)
const settled = payments.ledger.all().filter((r) => r.status === 'settled')
const sponsorFees = settled.reduce((sum, r) => sum + BigInt(r.accounting?.sponsorFeeMicro ?? '0'), 0n)
const buyerPaid = settled.reduce((sum, r) => sum + BigInt(r.accounting?.buyerPaidMicro ?? '0'), 0n)
const summary = {
  payments: settled.map((r) => ({ requestId: r.requestId, txHash: r.txHash, accounting: r.accounting })),
  totals: { buyerPaidMicro: buyerPaid, sponsorFeesMicro: sponsorFees, payerBalanceChange: after[PAYER] - before[PAYER], sponsorBalanceChange: after[cfg.facilitatorAddress] - before[cfg.facilitatorAddress] },
}
log('accounting.summary', summary)
expect(settled.length === 2 && settled.every((r) => r.accounting?.basis === 'summary-and-balances'), 'every payment reconciles: summary cost equals the sponsor balance change', settled.map((r) => r.accounting?.basis))
expect(buyerPaid === cfg.priceMicro * 2n && after[PAYER] - before[PAYER] === -buyerPaid, 'the buyer paid exactly the price and no fee')
expect(sponsorFees > 0n && after[cfg.facilitatorAddress] - before[cfg.facilitatorAddress] === -sponsorFees, 'the sponsor paid the fees')

writeFileSync(`${logFile}.summary.json`, JSON.stringify(summary, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2))
log('done', { failures, logFile, network: chainConfig.network })
server.close()
process.exit(failures === 0 ? 0 : 1)
