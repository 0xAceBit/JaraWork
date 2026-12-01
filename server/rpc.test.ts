/**
 * Run with: node --test server/rpc.test.ts
 * These tests include the bug that cost weeks of silent inactivity: an agent configured for mainnet that was
 * reading a testnet node, where its contract does not exist.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createRpcClient, expectedChainId, MAINNET_RPC_URLS, rpcUrlsFor } from './rpc.ts'

const CONTRACT = '0x52A34aD73fAe6Bd151F25F1BCDf13AA7781422d5'
const hex = (n: number): string => `0x${n.toString(16)}`

type Node = { chainId: number; code?: string } | 'down' | 'http500' | 'hang'
/** A fake network: each address is a node with a chain id and (optionally) code at the contract. */
function fakeNetwork(nodes: Record<string, Node>): { fetchFn: typeof fetch; hits: string[] } {
  const hits: string[] = []
  const fetchFn = ((url: string, init?: RequestInit): Promise<Response> => {
    hits.push(new URL(url).host)
    const node = nodes[url]
    if (node === undefined || node === 'down') return Promise.reject(new Error('connection refused'))
    if (node === 'http500') return Promise.resolve(new Response('error', { status: 500 }))
    if (node === 'hang') return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('timed out'))))
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: unknown[] }
    const ok = (result: unknown): Response => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }))
    if (method === 'eth_chainId') return Promise.resolve(ok(hex(node.chainId)))
    if (method === 'eth_getCode') return Promise.resolve(ok(String(params[0]) === CONTRACT ? (node.code ?? '0x') : '0x'))
    if (method === 'eth_call') return Promise.resolve(ok('0xabc'))
    return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: 'method not found' } })))
  }) as typeof fetch
  return { fetchFn, hits }
}

void describe('which addresses the agent uses', () => {
  void it('uses the mainnet list by default, and never the testnet', () => {
    const urls = rpcUrlsFor('ARC', undefined, () => 'https://testnet.example')
    assert.deepEqual(urls, [...MAINNET_RPC_URLS])
    assert.ok(!urls.some((u) => u.includes('testnet')))
    assert.notEqual(urls, MAINNET_RPC_URLS, 'a copy, so nothing can modify the shared list')
  })

  void it('uses the testnet address only when the testnet is asked for', () => {
    assert.deepEqual(rpcUrlsFor('ARC-TESTNET', undefined, () => 'https://testnet.example'), ['https://testnet.example'])
  })

  void it('lets an explicit address list win, ignoring blanks and spaces', () => {
    assert.deepEqual(rpcUrlsFor('ARC', ' https://a.example , ,https://b.example ', () => 'x'), ['https://a.example', 'https://b.example'])
    assert.deepEqual(rpcUrlsFor('ARC', '   ', () => 'x'), [...MAINNET_RPC_URLS])
  })

  void it('expects chain 5042 for mainnet and 5042002 for testnet', () => {
    assert.equal(expectedChainId('ARC'), 5042)
    assert.equal(expectedChainId('ARC-TESTNET'), 5042002)
    assert.equal(expectedChainId('anything else'), 5042, 'the safe default is mainnet')
  })
})

void describe('calls and failover', () => {
  void it('answers from the first node and remembers which one worked', async () => {
    const net = fakeNetwork({ 'https://a.example': { chainId: 5042 }, 'https://b.example': { chainId: 5042 } })
    const rpc = createRpcClient({ urls: ['https://a.example', 'https://b.example'], expectedChainId: 5042, fetchFn: net.fetchFn })
    assert.equal(await rpc.call('eth_call', []), '0xabc')
    assert.deepEqual(net.hits, ['a.example'])
  })

  void it('moves to the next node when one is down, errors, or hangs, and then prefers the one that worked', async () => {
    const net = fakeNetwork({ 'https://a.example': 'down', 'https://b.example': 'http500', 'https://c.example': 'hang', 'https://d.example': { chainId: 5042 } })
    const rpc = createRpcClient({ urls: ['https://a.example', 'https://b.example', 'https://c.example', 'https://d.example'], expectedChainId: 5042, fetchFn: net.fetchFn, timeoutMs: 30 })
    assert.equal(await rpc.call('eth_call', []), '0xabc')
    net.hits.length = 0
    await rpc.call('eth_call', [])
    assert.deepEqual(net.hits, ['d.example'], 'the working node is tried first next time')
  })

  void it('does not hide a real error from a working node by trying others', async () => {
    const net = fakeNetwork({ 'https://a.example': { chainId: 5042 }, 'https://b.example': { chainId: 5042 } })
    const rpc = createRpcClient({ urls: ['https://a.example', 'https://b.example'], expectedChainId: 5042, fetchFn: net.fetchFn })
    await assert.rejects(() => rpc.call('eth_nonsense', []), /method not found/)
    assert.deepEqual(net.hits, ['a.example'])
  })

  void it('throws when every node is unreachable', async () => {
    const rpc = createRpcClient({ urls: ['https://a.example', 'https://b.example'], expectedChainId: 5042, fetchFn: fakeNetwork({}).fetchFn })
    await assert.rejects(() => rpc.call('eth_call', []))
  })
})

void describe('the self-check that would have caught the wrong-chain bug', () => {
  void it('passes on the right chain when the contract exists there', async () => {
    const net = fakeNetwork({ 'https://a.example': { chainId: 5042, code: '0x6080' } })
    const r = await createRpcClient({ urls: ['https://a.example'], expectedChainId: 5042, fetchFn: net.fetchFn }).verify(CONTRACT)
    assert.equal(r.ok, true)
    assert.equal(r.chainId, 5042)
    assert.equal(r.contractFound, true)
  })

  void it('FAILS when the agent is pointed at the testnet but its contract is on mainnet (the original bug)', async () => {
    const net = fakeNetwork({ 'https://testnet.example': { chainId: 5042002 } })
    const r = await createRpcClient({ urls: ['https://testnet.example'], expectedChainId: 5042, fetchFn: net.fetchFn }).verify(CONTRACT)
    assert.equal(r.ok, false)
    assert.equal(r.chainId, 5042002)
    assert.match(r.problem ?? '', /chain 5042002, but chain 5042 is expected/)
  })

  void it('fails when the chain is right but the contract is not there', async () => {
    const net = fakeNetwork({ 'https://a.example': { chainId: 5042 } })
    const r = await createRpcClient({ urls: ['https://a.example'], expectedChainId: 5042, fetchFn: net.fetchFn }).verify(CONTRACT)
    assert.equal(r.ok, false)
    assert.equal(r.contractFound, false)
    assert.match(r.problem ?? '', /no contract at/)
  })

  void it('skips a wrong-chain node and passes on the next right one', async () => {
    const net = fakeNetwork({ 'https://wrong.example': { chainId: 5042002 }, 'https://right.example': { chainId: 5042, code: '0x6080' } })
    const r = await createRpcClient({ urls: ['https://wrong.example', 'https://right.example'], expectedChainId: 5042, fetchFn: net.fetchFn }).verify(CONTRACT)
    assert.equal(r.ok, true)
    assert.equal(r.url, 'https://right.example')
  })

  void it('reports a clear problem when no node answers', async () => {
    const r = await createRpcClient({ urls: ['https://a.example'], expectedChainId: 5042, fetchFn: fakeNetwork({}).fetchFn }).verify(CONTRACT)
    assert.equal(r.ok, false)
    assert.match(r.problem ?? '', /did not answer/)
  })
})
