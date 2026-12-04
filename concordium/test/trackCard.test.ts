import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const page = readFileSync(join(here, '..', 'public', 'index.html'), 'utf8')
const script = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? '').find((s) => s.includes("'t-go'")) ?? ''

class FakeEl {
  tag: string
  className = ''
  value = ''
  children: (FakeEl | { text: string })[] = []
  private own = ''
  handlers: Record<string, ((e: unknown) => void)[]> = {}
  constructor(tag: string) { this.tag = tag }
  get textContent(): string { return this.own }
  set textContent(v: string) { this.own = v; this.children = [] }
  get firstChild(): FakeEl | { text: string } | null { return this.children[0] ?? null }
  appendChild(c: FakeEl | { text: string }): void { this.children.push(c) }
  removeChild(c: FakeEl | { text: string }): void { this.children = this.children.filter((x) => x !== c) }
  addEventListener(name: string, fn: (e: unknown) => void): void { (this.handlers[name] ??= []).push(fn) }
  fire(name: string, event: unknown = {}): void { for (const fn of this.handlers[name] ?? []) fn(event) }
}
const flat = (n: FakeEl | { text: string }): string => ('text' in n ? n.text : [n.textContent, ...n.children.map(flat)].join(' '))

interface Reply { status?: number; body?: unknown; throws?: boolean }

function run(replies: Reply[], search = '') {
  const els: Record<string, FakeEl> = {}
  for (const id of ['t-out', 't-number', 't-carrier', 't-go', 't-demo']) els[id] = new FakeEl('x')
  const created: FakeEl[] = []
  const urls: string[] = []
  const timers: (() => void)[] = []
  const sandbox = {
    document: {
      getElementById: (id: string) => els[id],
      createElement: (tag: string) => { const e = new FakeEl(tag); created.push(e); return e },
      createTextNode: (text: string) => ({ text }),
    },
    fetch: (url: string) => {
      urls.push(url)
      const r = replies[urls.length - 1] ?? { status: 500 }
      if (r.throws) return Promise.reject(new Error('down'))
      return Promise.resolve({ status: r.status ?? 200, ok: (r.status ?? 200) < 400, json: () => Promise.resolve(r.body) })
    },
    setTimeout: (fn: () => void) => { timers.push(fn); return timers.length },
    clearTimeout: () => undefined,
    window: { location: { search } },
    URLSearchParams, encodeURIComponent, Date, Array, String, isNaN,
  }
  vm.runInNewContext(script, sandbox)
  const settle = () => new Promise<void>((r) => setImmediate(r))
  return { els, created, urls, timers, settle, out: () => flat(els['t-out']) }
}

const info = (over: Record<string, unknown> = {}) => ({ number: 'X', state: 'delivered', carrier: 'UPS', deliveredAt: '2026-12-02T14:03:00Z', lastEvent: { at: '2026-12-02T14:03:00Z', text: 'Delivered, signed by recipient', place: 'LAGOS, NG' }, events: [], live: true, source: '17TRACK', fetchedAt: 'x', ...over })
const press = async (h: ReturnType<typeof run>, number: string, carrier = '') => {
  ;(h.els['t-number']).value = number
  ;(h.els['t-carrier']).value = carrier
  ;(h.els['t-go']).fire('click')
  await h.settle(); await h.settle()
}

void describe('the Track a shipment card', () => {
  void it('found the script', () => { assert.ok(script.includes('/track?number=')) })

  void it('shows a live delivered parcel: status, source, carrier, time, last event', async () => {
    const h = run([{ body: info() }])
    await press(h, '1Z999AA10123456784', 'UPS')
    assert.match(h.out(), /Delivered/)
    assert.match(h.out(), /Live data, 17TRACK/)
    assert.match(h.out(), /UPS/)
    assert.match(h.out(), /delivered/i)
    assert.match(h.out(), /Delivered, signed by recipient/)
    assert.match(h.out(), /LAGOS, NG/)
  })

  void it('builds the request from the trimmed number and the chosen carrier', async () => {
    const h = run([{ body: info() }])
    await press(h, '  1Z 999  ', 'FedEx')
    assert.deepEqual(h.urls, ['/track?number=1Z%20999&carrier=FedEx'])
  })

  void it('labels demo data as demo data', async () => {
    const h = run([{ body: info({ live: false, source: 'simulated', note: 'Demo data. Live tracking is not switched on.' }) }])
    await press(h, '1Z999AA10123456784')
    assert.match(h.out(), /Demo data, not a live lookup/)
    assert.doesNotMatch(h.out(), /Live data/)
  })

  void it('shows a timeline of at most five events', async () => {
    const events = Array.from({ length: 9 }, (_, i) => ({ at: `2026-12-0${(i % 9) + 1}T10:00:00Z`, text: `step ${i}`, place: null }))
    const h = run([{ body: info({ state: 'in_transit', deliveredAt: null, events }) }])
    await press(h, 'RR123456789CN')
    const steps = h.out().match(/step \d/g) ?? []
    assert.ok(steps.length >= 5 && steps.length <= 6, `timeline length ${steps.length}`)
    assert.doesNotMatch(h.out(), /step 8/)
  })

  void it('waits for a carrier with no record yet, re-checks, and then shows the answer', async () => {
    const h = run([{ body: info({ state: 'pending', deliveredAt: null, lastEvent: null, note: 'The carrier has no record yet.' }) }, { body: info() }])
    await press(h, 'RR123456789CN')
    assert.match(h.out(), /No carrier record yet/)
    assert.match(h.out(), /Waiting for the carrier/)
    assert.equal(h.timers.length, 1)
    h.timers[0]?.()
    await h.settle(); await h.settle()
    assert.equal(h.urls.length, 2)
    assert.match(h.out(), /Delivered/)
    assert.doesNotMatch(h.out(), /Waiting for the carrier/)
  })

  void it('stops re-checking after three tries, so it never loops', async () => {
    const pending = { body: info({ state: 'pending', deliveredAt: null, lastEvent: null }) }
    const h = run([pending, pending, pending, pending, pending])
    await press(h, 'RR123456789CN')
    for (let i = 0; i < 6; i += 1) { h.timers.shift()?.(); await h.settle(); await h.settle() }
    assert.equal(h.urls.length, 4, 'one ask and three re-checks')
    assert.doesNotMatch(h.out(), /Waiting for the carrier/)
  })

  void it('says something clear for every kind of failure', async () => {
    const cases: [Reply, RegExp][] = [
      [{ status: 400, body: {} }, /does not look like a tracking number/],
      [{ status: 429, body: {} }, /Too many lookups/],
      [{ status: 500, body: {} }, /did not answer/],
      [{ throws: true }, /did not answer/],
    ]
    for (const [reply, message] of cases) {
      const h = run([reply])
      await press(h, 'RR123456789CN')
      assert.match(h.out(), message)
    }
  })

  void it('does nothing without a number', async () => {
    const h = run([])
    await press(h, '   ')
    assert.match(h.out(), /Enter a tracking number first/)
    assert.equal(h.urls.length, 0)
  })

  void it('treats whatever the provider says as plain text, never as markup', async () => {
    const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>'
    const h = run([{ body: info({ carrier: evil, note: evil, lastEvent: { at: null, text: evil, place: evil }, events: [{ at: null, text: evil, place: null }, { at: null, text: evil, place: null }] }) }])
    await press(h, 'RR123456789CN')
    assert.ok(h.out().includes(evil), 'shown as text')
    assert.deepEqual([...new Set(h.created.map((e) => e.tag))].sort(), ['b', 'div', 'li', 'span', 'ul'], 'only harmless elements were ever created')
  })

  void it('the demo link fills in the demo number and looks it up; Enter also searches', async () => {
    const h = run([{ body: info({ live: false, source: 'simulated' }) }, { body: info() }])
    ;(h.els['t-demo']).fire('click', { preventDefault: () => undefined })
    await h.settle(); await h.settle()
    assert.equal((h.els['t-number']).value, '1Z999AA10123456784')
    assert.deepEqual(h.urls, ['/track?number=1Z999AA10123456784&carrier=UPS'])
    ;(h.els['t-number']).fire('keydown', { key: 'Enter' })
    await h.settle(); await h.settle()
    assert.equal(h.urls.length, 2)
  })
})

void describe('opening the page from a link', () => {
  void it('fills in the card and runs the lookup for a valid number and carrier', async () => {
    const h = run([{ body: info() }], '?number=1Z999AA10123456784&carrier=UPS')
    await h.settle(); await h.settle()
    assert.equal(h.els['t-number'].value, '1Z999AA10123456784')
    assert.equal(h.els['t-carrier'].value, 'UPS')
    assert.deepEqual(h.urls, ['/track?number=1Z999AA10123456784&carrier=UPS'])
    assert.match(h.out(), /Delivered/)
  })

  void it('ignores a carrier that is not one of the choices, and still looks the number up', async () => {
    const h = run([{ body: info() }], '?number=RR123456789CN&carrier=%3Cscript%3E')
    await h.settle(); await h.settle()
    assert.equal(h.els['t-carrier'].value, '')
    assert.deepEqual(h.urls, ['/track?number=RR123456789CN&carrier='])
  })

  void it('does nothing for a missing, too short or hostile number', async () => {
    for (const search of ['', '?number=', '?number=abc', '?number=%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E', `?number=${'A'.repeat(41)}`, '?carrier=UPS']) {
      const h = run([{ body: info() }], search)
      await h.settle()
      assert.deepEqual(h.urls, [], search)
      assert.equal(h.els['t-number'].value, '', search)
    }
  })

  void it('strips spaces and dashes from a pasted number, like typed input', async () => {
    const h = run([{ body: info() }], '?number=1Z%20999-AA1')
    await h.settle()
    assert.deepEqual(h.urls, ['/track?number=1Z999AA1&carrier='])
  })
})

void describe('the page wording', () => {
  void it('carries no demo or work-in-progress wording', () => {
    assert.doesNotMatch(page, /Hackathon demo/i)
    assert.doesNotMatch(page, /work-in-progress/i)
    assert.match(page, /Testnet only\. Operated by Ace Corporation\./)
  })
})
