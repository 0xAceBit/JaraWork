/**
 * Chain access for the agent: which RPC addresses to use for the configured network, failover between them, and a
 * self-check that proves the agent is looking at the right chain.
 *
 * Why the self-check exists: the agent once read orders from the wrong network (testnet) while its contract was on
 * mainnet. Every read came back empty, so auto-release and auto-refund silently did nothing for weeks. The agent now
 * refuses to act until verify() confirms both the chain id and that the contract exists there, and it says so loudly.
 */

export const CHAIN_IDS = { ARC: 5042, 'ARC-TESTNET': 5042002 } as const

/** Public mainnet addresses that answered with chain id 5042 when checked on 2026-11-30, in order of preference. */
export const MAINNET_RPC_URLS: readonly string[] = [
  'https://rpc.mainnet.arc.io',
  'https://rpc.quicknode.mainnet.arc.io',
  'https://rpc.drpc.mainnet.arc.io',
  'https://rpc.blockdaemon.mainnet.arc.io',
]

/** Which addresses to use. An explicit AGENT_RPC_URL (comma separated) always wins; otherwise the network decides. */
export function rpcUrlsFor(blockchain: string, override: string | undefined, testnetUrl: () => string): string[] {
  const explicit = (override ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '')
  if (explicit.length > 0) return explicit
  if (blockchain === 'ARC-TESTNET') return [testnetUrl()]
  return [...MAINNET_RPC_URLS]
}

export function expectedChainId(blockchain: string): number {
  return blockchain === 'ARC-TESTNET' ? CHAIN_IDS['ARC-TESTNET'] : CHAIN_IDS.ARC
}

export interface RpcCheck {
  ok: boolean
  chainId: number | null
  contractFound: boolean
  /** The address that passed, if any. */
  url: string | null
  problem?: string
}

export interface RpcClientOptions {
  urls: string[]
  expectedChainId: number
  fetchFn?: typeof fetch
  timeoutMs?: number
  log?: (message: string) => void
}

export interface RpcClient {
  call(method: string, params: unknown[]): Promise<unknown>
  verify(contractAddress: string): Promise<RpcCheck>
}

class RpcError extends Error {}

export function createRpcClient(options: RpcClientOptions): RpcClient {
  const fetchFn = options.fetchFn ?? fetch
  const timeoutMs = options.timeoutMs ?? 15_000
  const log = options.log ?? ((): void => undefined)
  // The address that worked last is tried first.
  let preferred = 0

  async function callOne(url: string, method: string, params: unknown[]): Promise<unknown> {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const json = (await res.json()) as { result?: unknown; error?: { message: string } }
    // A node that answers with a JSON-RPC error is working: the question was wrong, so do not try the next node.
    if (json.error) throw new RpcError(`RPC error: ${json.error.message}`)
    return json.result
  }

  async function call(method: string, params: unknown[]): Promise<unknown> {
    let lastError: unknown = new Error('no RPC address configured')
    for (let i = 0; i < options.urls.length; i += 1) {
      const index = (preferred + i) % options.urls.length
      const url = options.urls[index] as string
      try {
        const result = await callOne(url, method, params)
        preferred = index
        return result
      } catch (error) {
        if (error instanceof RpcError) throw error
        lastError = error
        log(`RPC address ${new URL(url).host} did not answer (${String(error).slice(0, 80)}); trying the next one.`)
      }
    }
    throw lastError
  }

  async function verify(contractAddress: string): Promise<RpcCheck> {
    let problem = 'no RPC address configured'
    let seenChain: number | null = null
    for (const url of options.urls) {
      try {
        const chainId = parseInt(String(await callOne(url, 'eth_chainId', [])), 16)
        seenChain = chainId
        if (chainId !== options.expectedChainId) {
          problem = `${new URL(url).host} is chain ${chainId}, but chain ${options.expectedChainId} is expected`
          continue
        }
        const code = String(await callOne(url, 'eth_getCode', [contractAddress, 'latest']))
        if (code === '0x' || code.length <= 2) {
          problem = `there is no contract at ${contractAddress} on chain ${chainId}`
          return { ok: false, chainId, contractFound: false, url, problem }
        }
        return { ok: true, chainId, contractFound: true, url }
      } catch (error) {
        problem = `${new URL(url).host} did not answer (${String(error).slice(0, 60)})`
      }
    }
    return { ok: false, chainId: seenChain, contractFound: false, url: null, problem }
  }

  return { call, verify }
}
