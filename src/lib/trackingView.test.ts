import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseTrackingView, STATE_TEXT, TRACKING_STATES } from './trackingView.ts'

const good = {
  state: 'delivered', carrier: 'UPS', deliveredAt: '2026-12-02T14:03:00Z', live: true, source: '17TRACK', fetchedAt: '2026-12-03T10:00:00Z', note: 'ok',
  lastEvent: { at: '2026-12-02T14:03:00Z', text: 'Delivered, signed by recipient', place: 'LAGOS, NG' },
  events: [{ at: '2026-12-02T14:03:00Z', text: 'Delivered', place: null }, { at: null, text: 'Out for delivery', place: 'LAGOS' }],
}

void describe('parseTrackingView', () => {
  void it('keeps a good answer', () => {
    const view = parseTrackingView(good)
    assert.equal(view?.state, 'delivered')
    assert.equal(view?.carrier, 'UPS')
    assert.equal(view?.deliveredAt, '2026-12-02T14:03:00.000Z')
    assert.equal(view?.live, true)
    assert.equal(view?.events.length, 2)
    assert.equal(view?.lastEvent?.place, 'LAGOS, NG')
  })

  void it('refuses anything that is not a known state or not an object', () => {
    for (const bad of [null, undefined, 5, 'delivered', [], {}, { state: 'teleported' }, { state: 'DELIVERED' }, { state: 7 }]) assert.equal(parseTrackingView(bad), null, JSON.stringify(bad))
  })

  void it('cleans and caps text, caps the timeline, and drops unusable events and bad times', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ at: '2026-12-01T10:00:00Z', text: `step ${i}`, place: null }))
    const view = parseTrackingView({ ...good, carrier: `Evil\u0000${'C'.repeat(300)}`, note: `${'N'.repeat(500)}\u0007`, deliveredAt: 'not a date', fetchedAt: 12, lastEvent: { text: '' }, events: [...many, { text: '   ' }, null, 'x'] })
    assert.ok((view?.carrier ?? '').length <= 60 && !(view?.carrier ?? '').includes('\u0000'))
    assert.ok((view?.note ?? '').length <= 200)
    assert.equal(view?.deliveredAt, null)
    assert.equal(view?.fetchedAt, null)
    assert.equal(view?.lastEvent, null)
    assert.equal(view?.events.length, 8)
  })

  void it('does not trust "live" unless it is exactly true, and never passes extra fields on', () => {
    assert.equal(parseTrackingView({ ...good, live: 'true' })?.live, false)
    assert.equal(parseTrackingView({ ...good, live: 1 })?.live, false)
    assert.ok(!('secret' in (parseTrackingView({ ...good, secret: 'x' }) ?? {})))
  })

  void it('has plain wording for every state', () => {
    for (const state of TRACKING_STATES) {
      assert.ok(STATE_TEXT[state].label.length > 0, state)
      assert.ok(['good', 'info', 'bad', 'muted'].includes(STATE_TEXT[state].tone), state)
    }
  })
})
