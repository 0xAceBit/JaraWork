/**
 * The service page shows a live status. It must not call a service "Unreachable" because one request failed:
 * a free-tier host can take about a minute to wake, and the two checks can fail independently.
 * These tests run the page's real script against a fake browser.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const page = readFileSync(join(root, 'public', 'index.html'), 'utf8')
const statusScript = /<script>([\s\S]*?)<\/script>/.exec(page)?.[1] ?? ''

interface El { className: string; textContent: string }
type Reply = { ok: boolean; body: unknown } | 'fail'

/** Runs the status script. `replies` maps a path to the answers for each successive attempt (the last one repeats). */
async function run(replies: Record<string, Reply[]>): Promise<{ health: El; net: El; block: El; classesSeen: string[] }> {
  const els: Record<string, El> = { 'd-health': { className: 'dot', textContent: '' }, 'v-health': { className: '', textContent: 'checking...' }, 'v-net': { className: '', textContent: '-' }, 'v-block': { className: '', textContent: 'checking...' } }
  const classesSeen: string[] = []
  const calls: Record<string, number> = {}
  const sandbox = {
    document: { getElementById: (id: string): El => els[id] as El },
    fetch: (url: string): Promise<{ ok: boolean; json: () => Promise<unknown> }> => {
      const list = replies[url] ?? ['fail']
      const n = calls[url] ?? 0
      calls[url] = n + 1
      const reply = list[Math.min(n, list.length - 1)] ?? 'fail'
      if (reply === 'fail') return Promise.reject(new Error('network'))
      return Promise.resolve({ ok: reply.ok, json: () => Promise.resolve(reply.body) })
    },
    setTimeout: (fn: () => void): number => {
      queueMicrotask(fn)
      return 0
    },
    clearTimeout: (): void => undefined,
    AbortController,
    Promise,
    String,
  }
  const original = els['d-health'] as El
  let current = original.className
  Object.defineProperty(original, 'className', { get: () => current, set: (v: string) => { current = v; classesSeen.push(v) } })
  await (vm.runInNewContext(statusScript, sandbox) as Promise<void>)
  return { health: els['v-health'] as El, net: els['v-net'] as El, block: els['v-block'] as El, classesSeen }
}

const OK = (body: unknown): Reply => ({ ok: true, body })

void describe('status panel', () => {
  void it('shows Running with the network and block when both checks answer', async () => {
    const r = await run({ '/health': [OK({ network: 'testnet' })], '/chain': [OK({ lastFinalizedBlockHeight: '51494801' })] })
    assert.equal(r.health.textContent, 'Running')
    assert.equal(r.net.textContent, 'testnet')
    assert.equal(r.block.textContent, '51494801')
    assert.equal(r.classesSeen.at(-1), 'dot ok')
  })

  void it('does not say Unreachable when /health fails but /chain answers (the case in the screenshot)', async () => {
    const r = await run({ '/health': ['fail'], '/chain': [OK({ lastFinalizedBlockHeight: '51494801', network: 'testnet' })] })
    assert.equal(r.health.textContent, 'Running')
    assert.equal(r.block.textContent, '51494801')
    assert.equal(r.net.textContent, 'testnet')
  })

  void it('retries while the host wakes, shows a waking state, and ends on Running', async () => {
    const r = await run({ '/health': ['fail', 'fail', OK({ network: 'testnet' })], '/chain': ['fail', 'fail', OK({ lastFinalizedBlockHeight: '7' })] })
    assert.ok(r.classesSeen.includes('dot warn'), 'an amber waking state was shown')
    assert.equal(r.health.textContent, 'Running')
    assert.equal(r.block.textContent, '7')
  })

  void it('treats an error status as a failure and retries', async () => {
    const r = await run({ '/health': [{ ok: false, body: {} }, OK({ network: 'testnet' })], '/chain': [OK({ lastFinalizedBlockHeight: '9' })] })
    assert.equal(r.health.textContent, 'Running')
  })

  void it('says Unreachable only when both checks keep failing', async () => {
    const r = await run({ '/health': ['fail'], '/chain': ['fail'] })
    assert.equal(r.health.textContent, 'Unreachable')
    assert.equal(r.block.textContent, 'unavailable')
    assert.equal(r.classesSeen.at(-1), 'dot bad')
  })
})
