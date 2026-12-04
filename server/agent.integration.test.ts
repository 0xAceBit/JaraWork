/**
 * Run with: node --test server/agent.integration.test.ts   (needs `bun` on the PATH)
 *
 * Runs the REAL agent against a fake chain and a fake proof gate. It runs in an empty folder with no live settings and
 * no Circle keys, so it cannot move money or reach any real service. It proves three things:
 *   1. the agent reads the order and its proof from the right chain, asks the gate, and keeps going as usual;
 *   2. a gate that is down changes nothing about release;
 *   3. an agent pointed at the wrong chain refuses to act, loudly, instead of finding no orders (the original bug).
 */
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { encodeAbiParameters, toFunctionSelector } from 'viem'

const AGENT = join(fileURLToPath(new URL('.', import.meta.url)), 'agent.ts')
const CONTRACT = '0x52A34aD73fAe6Bd151F25F1BCDf13AA7781422d5'
const KEY: `0x${string}` = `0x${'4b'.repeat(32)}`
const SECRET = 'integration-secret-'.repeat(3)
const PROOF = JSON.stringify({ type: 'tracking', value: '1Z999AA10123456784', carrier: 'UPS', note: 'left at door' })
const sel = (sig: string): string => toFunctionSelector(sig)
/** One fixed "now" for the fake chain, so the test can state the exact claim time the agent must pass on. */
const NOW_S = Math.floor(Date.now() / 1000)
const CLAIMED_ISO = new Date((NOW_S - 300000) * 1000).toISOString()

function listen(handler: (req: IncomingMessage, body: string) => { status: number; body: unknown }): Promise<{ server: Server; url: string; requests: { headers: IncomingMessage['headers']; body: string }[] }> {
  const requests: { headers: IncomingMessage['headers']; body: string }[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => { body += c.toString() })
    req.on('end', () => {
      requests.push({ headers: req.headers, body })
      const r = handler(req, body)
      res.writeHead(r.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(r.body))
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests })))
}

/** A node that knows one delivered order, three days old, with a proof. `chainId` lets a test make it the wrong chain. */
function fakeChain(chainId: number): ReturnType<typeof listen> {
  const now = NOW_S
  const order = encodeAbiParameters(
    [{ type: 'tuple', components: [
      { name: 'orderId', type: 'string' }, { name: 'title', type: 'string' }, { name: 'description', type: 'string' }, { name: 'sourceMarketplace', type: 'string' },
      { name: 'amount', type: 'uint256' }, { name: 'buyer', type: 'address' }, { name: 'worker', type: 'address' }, { name: 'status', type: 'uint8' },
      { name: 'createdAt', type: 'uint256' }, { name: 'claimedAt', type: 'uint256' }, { name: 'completedAt', type: 'uint256' }, { name: 'deliveryProof', type: 'string' },
    ] }],
    [{ orderId: 'T-1', title: 't', description: 'd', sourceMarketplace: 'manual', amount: 200000n, buyer: `0x${'11'.repeat(20)}`, worker: `0x${'22'.repeat(20)}`, status: 2, createdAt: BigInt(now - 400000), claimedAt: BigInt(now - 300000), completedAt: BigInt(now - 259200), deliveryProof: PROOF }],
  )
  return listen((_req, raw) => {
    const { method, params, id } = JSON.parse(raw) as { method: string; params: unknown[]; id: number }
    const ok = (result: unknown): { status: number; body: unknown } => ({ status: 200, body: { jsonrpc: '2.0', id, result } })
    if (method === 'eth_chainId') return ok(`0x${chainId.toString(16)}`)
    if (method === 'eth_getCode') return ok(String(params[0]).toLowerCase() === CONTRACT.toLowerCase() ? '0x6080' : '0x')
    if (method === 'eth_call') {
      const data = String((params[0] as { data: string }).data)
      if (data.startsWith(sel('getDeliveredOrders()'))) return ok(encodeAbiParameters([{ type: 'bytes32[]' }], [[KEY]]))
      if (data.startsWith(sel('getOpenOrders()'))) return ok(encodeAbiParameters([{ type: 'bytes32[]' }], [[]]))
      if (data.startsWith(sel('getOrder(bytes32)'))) return ok(order)
    }
    return ok('0x')
  })
}

const answer = { outcome: 'DEFER_TO_TIMER', code: 'SIMULATED_EVIDENCE', reason: 'Simulated evidence cannot release funds.', kind: 'tracking', simulated: true, evidenceHash: 'a'.repeat(64), paid: true, paymentTx: 'b'.repeat(64), checkedAt: '2026-11-30T12:00:00.000Z' }

async function freePort(): Promise<number> {
  const s = createServer()
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))
  const port = (s.address() as AddressInfo).port
  await new Promise<void>((resolve) => s.close(() => resolve()))
  return port
}

interface Run { agent: ChildProcess; log: () => string; port: number; stop: () => void }
async function startAgent(rpcUrl: string, gateUrl: string): Promise<Run> {
  const port = await freePort()
  let out = ''
  // An empty working folder and a minimal environment: nothing from the real project is loaded.
  const agent = spawn('bun', ['run', AGENT], {
    cwd: mkdtempSync(join(tmpdir(), 'agent-it-')),
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', PORT: String(port), AGENT_RPC_URL: rpcUrl, VITE_MAINNET_ESCROW_CONTRACT_ADDRESS: CONTRACT, VITE_MAINNET_AGENT_WALLET_ID: 'integration-test-wallet', VITE_USDC_ADDRESS: `0x${'33'.repeat(20)}`, AGENT_POLL_MS: '3600000', PROOF_GATE_MODE: 'shadow', PROOF_GATE_URL: gateUrl, PROOF_GATE_SECRET: SECRET },
  })
  agent.stdout?.on('data', (c: Buffer) => { out += c.toString() })
  agent.stderr?.on('data', (c: Buffer) => { out += c.toString() })
  return { agent, port, log: () => out, stop: () => { agent.kill('SIGKILL') } }
}

async function until(check: () => boolean | Promise<boolean>, ms = 25_000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    // While the agent is still starting, a request to it fails; that just means "not yet".
    if (await Promise.resolve(check()).catch(() => false)) return true
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  return false
}
const getJson = async (url: string): Promise<{ status: number; body: Record<string, unknown> }> => {
  const r = await fetch(url)
  return { status: r.status, body: (await r.json()) as Record<string, unknown> }
}
const statusOf = async (run: Run): Promise<Record<string, unknown>> => (await getJson(`http://127.0.0.1:${run.port}/api/agent/status`)).body

void describe('the real agent against a fake chain', () => {
  void it('finds the order and its proof, asks the gate in the background, and still tries its normal release', async () => {
    const chain = await fakeChain(5042)
    const gate = await listen(() => ({ status: 200, body: answer }))
    const run = await startAgent(chain.url, gate.url)
    try {
      assert.ok(await until(() => run.log().includes('Chain check passed')), `no chain check: ${run.log().slice(-300)}`)
      assert.ok(await until(() => gate.requests.length >= 1), 'the gate was never asked')
      assert.equal(gate.requests.length, 1, 'asked exactly once')
      assert.equal(gate.requests[0]?.headers.authorization, `Bearer ${SECRET}`)
      assert.deepEqual(JSON.parse(gate.requests[0]?.body ?? '{}'), { orderKey: KEY, proof: PROOF, notBefore: CLAIMED_ISO }, 'the proof and the claim time sent are the ones read from the chain')

      assert.ok(await until(async () => (await getJson(`http://127.0.0.1:${run.port}/api/proof-check/${KEY}`)).status === 200), 'the answer was not recorded')
      const rec = (await getJson(`http://127.0.0.1:${run.port}/api/proof-check/${KEY}`)).body
      assert.equal(rec.outcome, 'DEFER_TO_TIMER')
      assert.equal(rec.paid, true)

      const status = await statusOf(run)
      assert.deepEqual(status.chain, { expectedChainId: 5042, verified: true })
      assert.equal((status.proofGate as { recorded: number }).recorded, 1)
      // What the agent reports it is watching: it scanned the chain just now and found the one delivered order.
      const watch = status.watch as { lastScanAt: number | null; delivered: number; open: number }
      assert.equal(watch.delivered, 1)
      assert.equal(watch.open, 0)
      assert.ok(typeof watch.lastScanAt === 'number' && Math.abs(Date.now() - watch.lastScanAt) < 60_000, 'the scan time is recent')

      // The normal path is untouched: the order is 3 days old, so the agent tries to release it. It cannot (the test has
      // no Circle keys), which is the point: the attempt is made exactly as before, whatever the gate said.
      assert.ok(await until(() => run.log().includes('Auto-release failed')), `the agent never tried to release: ${run.log().slice(-400)}`)
      assert.ok(!run.log().includes(SECRET), 'the secret is never logged')
    } finally {
      run.stop(); chain.server.close(); gate.server.close()
    }
  })

  void it('is not affected at all by a gate that is down', async () => {
    const chain = await fakeChain(5042)
    const gate = await listen(() => ({ status: 503, body: { error: 'down' } }))
    const run = await startAgent(chain.url, gate.url)
    try {
      assert.ok(await until(() => gate.requests.length >= 1))
      assert.ok(await until(() => run.log().includes('Auto-release failed')), 'release is still attempted')
      assert.equal((await getJson(`http://127.0.0.1:${run.port}/api/proof-check/${KEY}`)).status, 404, 'nothing recorded')
      assert.equal((await getJson(`http://127.0.0.1:${run.port}/api/health`)).status, 200, 'the agent is healthy')
    } finally {
      run.stop(); chain.server.close(); gate.server.close()
    }
  })

  void it('serves live shipment status for an order: reads its tracking number from the chain, asks the validator, and remembers the answer', async () => {
    const chain = await fakeChain(5042)
    const status = { number: 'X', state: 'delivered', carrier: 'UPS', deliveredAt: '2026-12-02T14:03:00Z', lastEvent: { at: '2026-12-02T14:03:00Z', text: 'Delivered', place: 'LAGOS' }, events: [], live: true, source: '17TRACK', fetchedAt: '2026-12-03T10:00:00Z', secretField: 'must not pass' }
    const gate = await listen((req) => ({ status: 200, body: req.url === '/gate/track' ? status : answer }))
    const run = await startAgent(chain.url, gate.url)
    const url = `http://127.0.0.1:${run.port}/api/order-tracking`
    try {
      assert.ok(await until(() => run.log().includes('Chain check passed')), `no chain check: ${run.log().slice(-300)}`)
      assert.equal((await getJson(`${url}/not-a-key`)).status, 400)
      const first = await getJson(`${url}/${KEY}`)
      assert.equal(first.status, 200)
      assert.equal(first.body.state, 'delivered')
      assert.equal(first.body.live, true)
      assert.ok(!('secretField' in first.body), 'only known fields are passed on')
      const asked = gate.requests.filter((r) => r.body.includes('1Z999AA10123456784') && !r.body.includes('orderKey'))
      assert.equal(asked.length, 1)
      assert.equal(asked[0]?.headers.authorization, `Bearer ${SECRET}`)
      assert.deepEqual(JSON.parse(asked[0]?.body ?? '{}'), { number: '1Z999AA10123456784', carrier: 'UPS' }, 'the number is the one on the order, not one the browser sent')
      assert.equal((await getJson(`${url}/${KEY}`)).status, 200)
      assert.equal(gate.requests.filter((r) => !r.body.includes('orderKey')).length, 1, 'the second ask was served from memory')
      const live = (await statusOf(run)).liveTracking as { enabled: boolean; served: number }
      assert.deepEqual({ enabled: live.enabled, served: live.served }, { enabled: true, served: 2 }, 'both answered lookups are counted')
      assert.ok(!JSON.stringify(first.body).includes(SECRET) && !run.log().includes(SECRET))
    } finally {
      run.stop(); chain.server.close(); gate.server.close()
    }
  })

  void it('refuses to act, loudly, when it is pointed at the wrong chain (the original bug)', async () => {
    const chain = await fakeChain(5042002)
    const gate = await listen(() => ({ status: 200, body: answer }))
    const run = await startAgent(chain.url, gate.url)
    try {
      assert.ok(await until(async () => ((await statusOf(run)).actions as { message: string }[] | undefined)?.some((a) => a.message.includes('Chain check failed')) === true), `no warning: ${run.log().slice(-300)}`)
      assert.deepEqual((await statusOf(run)).chain, { expectedChainId: 5042, verified: false })
      await new Promise((resolve) => setTimeout(resolve, 1500))
      assert.equal(gate.requests.length, 0, 'it did not even ask the gate')
      assert.ok(!run.log().includes('Auto-release failed'), 'it did not try to release anything')
    } finally {
      run.stop(); chain.server.close(); gate.server.close()
    }
  })
})
