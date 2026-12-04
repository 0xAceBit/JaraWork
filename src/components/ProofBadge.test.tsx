/**
 * Run with: bun test src/components/ProofBadge.test.tsx
 * Renders the real component and looks at the HTML the browser would receive. A proof is written by a stranger and
 * stored on-chain, so these tests use the strings an attacker would store.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { ProofBadge } from './ProofBadge'

const CID = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG'
const render = (p: Record<string, unknown>): string => renderToStaticMarkup(<ProofBadge raw={JSON.stringify(p)} />)
const hrefs = (html: string): string[] => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1] ?? '')
const carrierHrefs = (html: string): string[] => hrefs(html).filter((h) => !h.includes('#track-card'))

void describe('ProofBadge: a stored proof never becomes a dangerous link', () => {
  void it('turns a normal https link into a link that opens safely', () => {
    const html = render({ type: 'url', value: 'https://example.com/proof.png' })
    assert.deepEqual(hrefs(html), ['https://example.com/proof.png'])
    assert.match(html, /rel="noopener noreferrer nofollow"/)
  })

  void it('does not render script, data or relative addresses as links', () => {
    for (const value of ['javascript:alert(document.cookie)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:x', '//evil.example', 'https://user:pw@evil.example/']) {
      const html = render({ type: 'url', value })
      assert.deepEqual(hrefs(html), [], `${value} must not become a link`)
      assert.ok(!/javascript:/i.test(hrefs(html).join('')))
    }
  })

  void it('shows an unsafe link as plain text instead', () => {
    const html = render({ type: 'url', value: 'javascript:alert(1)' })
    assert.match(html, /Link not shown as a link/)
  })

  void it('links a valid IPFS identifier to the gateway, and nothing else', () => {
    assert.deepEqual(hrefs(render({ type: 'ipfs', value: CID })), [`https://ipfs.io/ipfs/${CID}`])
    assert.deepEqual(hrefs(render({ type: 'ipfs', value: `${CID}/../../etc` })), [])
    assert.deepEqual(hrefs(render({ type: 'ipfs', value: 'javascript:alert(1)' })), [])
  })
})

void describe('ProofBadge: tracking numbers and notes', () => {
  void it('adds a link to the carrier site for UPS and FedEx only (the JaraWork tracker link is tested below)', () => {
    assert.deepEqual(carrierHrefs(render({ type: 'tracking', value: '1Z999AA10123456784', carrier: 'UPS' })), ['https://www.ups.com/track?loc=en_US&amp;tracknum=1Z999AA10123456784'])
    assert.equal(carrierHrefs(render({ type: 'tracking', value: '123456789012', carrier: 'FedEx' })).length, 1)
    for (const carrier of ['USPS', 'DHL', 'Other', '']) assert.deepEqual(carrierHrefs(render({ type: 'tracking', value: '123456789012', carrier })), [], carrier)
  })

  void it('does not link a tracking number that is not a clean number', () => {
    assert.deepEqual(hrefs(render({ type: 'tracking', value: '1Z"><script>alert(1)</script>', carrier: 'UPS' })), [])
  })

  void it('shows the worker note as escaped text', () => {
    const html = render({ type: 'text', value: 'delivered to reception', note: '<img src=x onerror=alert(1)>' })
    assert.match(html, /Note: /)
    assert.ok(!html.includes('<img'), 'the note must not become markup')
    assert.match(html, /&lt;img/)
  })

  void it('shows nothing extra for an old plain-text proof', () => {
    const html = renderToStaticMarkup(<ProofBadge raw="delivered by hand to the front desk" />)
    assert.deepEqual(hrefs(html), [])
    assert.match(html, /delivered by hand/)
  })
})

void describe('ProofBadge: the link to the JaraWork tracker', () => {
  void it('shows it next to the carrier link, opening safely in a new tab', () => {
    const html = render({ type: 'tracking', value: '1Z999AA10123456784', carrier: 'UPS' })
    assert.match(html, /href="https:\/\/jarawork-agent\.onrender\.com\/\?number=1Z999AA10123456784&amp;carrier=UPS#track-card"/)
    assert.match(html, /JaraWork tracker/)
    assert.match(html, /Carrier site/)
    const tag = html.match(/<a[^>]*#track-card"[^>]*>/)?.[0] ?? ''
    assert.match(tag, /target="_blank"/)
    assert.match(tag, /rel="noopener noreferrer"/)
  })

  void it('is there for a carrier that has no page of its own, because the tracker can detect it', () => {
    const html = render({ type: 'tracking', value: 'RR123456789CN', carrier: 'Other' })
    assert.match(html, /JaraWork tracker/)
    assert.doesNotMatch(html, /Carrier site/)
  })

  void it('is missing for a number that is not clean, and for any other kind of proof', () => {
    assert.doesNotMatch(render({ type: 'tracking', value: '<img src=x onerror=alert(1)>', carrier: 'UPS' }), /JaraWork tracker/)
    assert.doesNotMatch(render({ type: 'url', value: 'https://example.com/proof' }), /JaraWork tracker/)
    assert.doesNotMatch(render({ type: 'text', value: 'left it with the neighbour' }), /JaraWork tracker/)
  })
})
