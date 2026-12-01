/** Run with: node --test src/lib/proofCheck.test.ts */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { describeProofCheck } from './proofCheck.ts'

const rec = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ outcome: 'FLAG_FOR_REVIEW', reason: 'The postal check digit is wrong.', simulated: false, evidenceHash: 'a'.repeat(64), ...over })

void describe('describeProofCheck', () => {
  void it('describes each outcome plainly and always says it is advisory', () => {
    const flagged = describeProofCheck(rec())
    assert.equal(flagged?.label, 'Needs a human look')
    assert.equal(flagged?.tone, 'review')
    assert.match(flagged?.detail ?? '', /Advisory only: it has no effect on payment/)
    assert.equal(describeProofCheck(rec({ outcome: 'RELEASE_NOW' }))?.tone, 'ok')
    assert.equal(describeProofCheck(rec({ outcome: 'DEFER_TO_TIMER' }))?.tone, 'neutral')
  })

  void it('warns when the evidence was simulated', () => {
    assert.match(describeProofCheck(rec({ simulated: true }))?.detail ?? '', /simulated, so this is not evidence of delivery/)
    assert.doesNotMatch(describeProofCheck(rec())?.detail ?? '', /simulated/)
  })

  void it('shows a short evidence reference only when the hash is real', () => {
    assert.equal(describeProofCheck(rec())?.evidence, 'a'.repeat(12))
    assert.equal(describeProofCheck(rec({ evidenceHash: 'nope' }))?.evidence, undefined)
  })

  void it('cleans and shortens text, and never returns markup-bearing structure', () => {
    const v = describeProofCheck(rec({ reason: `<b>x</b>\u0000\u0007${'y'.repeat(900)}` }))
    assert.ok((v?.detail.length ?? 0) < 700)
    // eslint-disable-next-line no-control-regex
    assert.ok(!/[\u0000-\u001f\u007f]/.test(v?.detail ?? ''))
    assert.equal(typeof v?.detail, 'string')
  })

  void it('shows nothing for anything that is not a real record', () => {
    for (const bad of [null, undefined, 5, 'x', [], {}, rec({ outcome: 'PAY_EVERYONE' }), rec({ reason: '' }), rec({ reason: 5 })]) assert.equal(describeProofCheck(bad), null)
  })
})
