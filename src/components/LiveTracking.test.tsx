import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { LiveTracking, TrackingResult } from './LiveTracking'
import { ProofBadge } from './ProofBadge'
import { parseTrackingView, TRACKING_STATES } from '../lib/trackingView'

const KEY = `0x${'ab'.repeat(32)}`
const proof = (type: string, value: string, carrier = '') => JSON.stringify({ type, value, carrier, note: '' })
const base = { state: 'delivered', carrier: 'UPS', deliveredAt: '2026-12-02T14:03:00Z', live: true, source: '17TRACK', fetchedAt: null, note: null, events: [], lastEvent: { at: '2026-12-02T14:03:00Z', text: 'Delivered, signed by recipient', place: 'LAGOS, NG' } }
const view = (over: Record<string, unknown> = {}) => {
  const v = parseTrackingView({ ...base, ...over })
  assert.ok(v !== null)
  return v
}

void describe('the live tracking result', () => {
  void it('shows the status, whether it is live, the carrier and the last event', () => {
    const html = renderToStaticMarkup(<TrackingResult view={view()} />)
    assert.match(html, /Delivered/)
    assert.match(html, /Live data, 17TRACK/)
    assert.match(html, /UPS/)
    assert.match(html, /Delivered, signed by recipient/)
    assert.match(html, /LAGOS, NG/)
  })

  void it('labels demo data as demo data', () => {
    const html = renderToStaticMarkup(<TrackingResult view={view({ live: false, source: 'simulated' })} />)
    assert.match(html, /Demo data, not a live lookup/)
    assert.doesNotMatch(html, /Live data/)
  })

  void it('has wording for every possible state', () => {
    for (const state of TRACKING_STATES) assert.ok(renderToStaticMarkup(<TrackingResult view={view({ state })} />).length > 40, state)
  })

  void it('treats everything from upstream as text: no markup, no links', () => {
    const evil = '<img src=x onerror=alert(1)><a href="javascript:alert(2)">x</a>'
    const html = renderToStaticMarkup(<TrackingResult view={view({ carrier: evil, note: evil, lastEvent: { at: null, text: evil, place: evil } })} />)
    assert.doesNotMatch(html, /<img/i)
    assert.doesNotMatch(html, /<a[\s>]/i)
    assert.doesNotMatch(html, /<[^>]*\bhref=/i, 'no real tag carries a link')
    assert.match(html, /&lt;img/)
  })
})

void describe('the Live status button', () => {
  void it('starts as a button and spends nothing until it is pressed', () => {
    const html = renderToStaticMarkup(<LiveTracking orderKey={KEY} />)
    assert.match(html, /<button[^>]*type="button"/)
    assert.match(html, /Live status/)
    assert.doesNotMatch(html, /Checking/)
  })
})

void describe('where the button appears', () => {
  void it('only on a tracking number, and only when the order key is known', () => {
    assert.match(renderToStaticMarkup(<ProofBadge raw={proof('tracking', '1Z999AA10123456784', 'UPS')} orderKey={KEY} />), /Live status/)
    assert.doesNotMatch(renderToStaticMarkup(<ProofBadge raw={proof('tracking', '1Z999AA10123456784', 'UPS')} />), /Live status/)
    assert.doesNotMatch(renderToStaticMarkup(<ProofBadge raw={proof('url', 'https://example.com/x')} orderKey={KEY} />), /Live status/)
    assert.doesNotMatch(renderToStaticMarkup(<ProofBadge raw={proof('text', 'left it with the neighbour')} orderKey={KEY} />), /Live status/)
    assert.doesNotMatch(renderToStaticMarkup(<ProofBadge raw="delivered to the front door" orderKey={KEY} />), /Live status/)
  })

  void it('keeps the carrier link, now labelled for what it is', () => {
    const html = renderToStaticMarkup(<ProofBadge raw={proof('tracking', '1Z999AA10123456784', 'UPS')} orderKey={KEY} />)
    assert.match(html, /Carrier site/)
    assert.match(html, /ups\.com/)
  })
})
