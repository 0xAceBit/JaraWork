/**
 * Run with: node --test src/lib/proof.test.ts
 * A delivery proof is untrusted text stored on-chain, so the main job of these tests is to make sure nothing
 * a stranger can store ever becomes a dangerous link, and that the form agrees with the proof validator.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  MAX_PROOF_CHARS,
  ipfsCid,
  parseDeliveryProof,
  safeLinkHref,
  serializeProof,
  trackerPageUrl,
  trackingUrl,
  validateIpfs,
  validateLink,
  validateProof,
  validateTracking,
} from './proof.ts'

const CID_V0 = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG'
const CID_V1 = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'

void describe('safeLinkHref: a stored value must never become a dangerous link', () => {
  void it('accepts ordinary http and https links and returns the normalised address', () => {
    assert.equal(safeLinkHref('https://example.com/proof'), 'https://example.com/proof')
    assert.equal(safeLinkHref('http://example.com/a?b=1'), 'http://example.com/a?b=1')
  })

  void it('rejects script and data links in every spelling', () => {
    for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', ' javascript:alert(1)', 'jav\tascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)', 'file:///etc/passwd', 'blob:https://example.com/x', 'ftp://example.com/x']) {
      assert.equal(safeLinkHref(bad), null, bad)
    }
  })

  void it('rejects relative, empty, spaced, credentialed and oversized values', () => {
    for (const bad of ['', '//evil.example/x', '/path', 'example.com', 'https://', 'https://exa mple.com', 'https://user:pw@evil.example/', 'https://user@evil.example/', 'https://example.com/\u0000', `https://example.com/${'a'.repeat(2100)}`]) {
      assert.equal(safeLinkHref(bad), null, JSON.stringify(bad).slice(0, 40))
    }
  })
})

void describe('ipfsCid and trackingUrl', () => {
  void it('extracts a bare content identifier from the accepted spellings', () => {
    assert.equal(ipfsCid(CID_V0), CID_V0)
    assert.equal(ipfsCid(`ipfs://${CID_V0}`), CID_V0)
    assert.equal(ipfsCid(`/ipfs/${CID_V1}`), CID_V1)
  })

  void it('rejects anything that is not exactly an identifier, so nothing can be smuggled into the gateway address', () => {
    for (const bad of [`${CID_V0}/../../x`, `${CID_V0}?a=1`, `${CID_V0}#x`, `https://ipfs.io/ipfs/${CID_V0}`, 'Qm123', CID_V0.toLowerCase(), '', `${CID_V1}A`]) assert.equal(ipfsCid(bad), null, bad)
  })

  void it('links only UPS and FedEx, and only for a clean number', () => {
    assert.equal(trackingUrl('UPS', '1Z999AA10123456784'), 'https://www.ups.com/track?loc=en_US&tracknum=1Z999AA10123456784')
    assert.equal(trackingUrl('FedEx', '1234 5678 9012'), 'https://www.fedex.com/fedextrack/?trknbr=123456789012')
    for (const carrier of ['USPS', 'DHL', 'Other', undefined]) assert.equal(trackingUrl(carrier, '1Z999AA10123456784'), null)
    for (const bad of ['1Z999AA1012345"><script>', '12345&evil=1', '1Z99', 'a'.repeat(41), '1234567890/../x']) assert.equal(trackingUrl('UPS', bad), null, bad)
  })
})

void describe('parseDeliveryProof', () => {
  void it('round-trips every type', () => {
    for (const p of [{ type: 'tracking', value: '1Z999AA10123456784', carrier: 'UPS', note: 'left at door' }, { type: 'url', value: 'https://example.com/x' }, { type: 'ipfs', value: CID_V0 }, { type: 'text', value: 'delivered, ref 8821' }] as const) {
      const back = parseDeliveryProof(serializeProof(p))
      assert.equal(back?.type, p.type)
      assert.equal(back?.value, p.value)
    }
  })

  void it('treats plain text and non-object JSON as an old free-form proof', () => {
    for (const raw of ['delivered by hand', '123', '"quoted"', 'null', '[1,2]x']) assert.deepEqual(parseDeliveryProof(raw), { type: 'text', value: raw }, raw)
  })

  void it('refuses a proof with an unknown type or no value', () => {
    for (const raw of ['{"type":"banana","value":"x"}', '{"type":"url"}', '{"value":"x"}', '{"type":"url","value":5}', '[]']) assert.equal(parseDeliveryProof(raw), null, raw)
  })

  void it('returns nothing for an empty proof', () => assert.equal(parseDeliveryProof(''), null))
})

void describe('the form agrees with the proof validator', () => {
  // Each row is (carrier, value, valid). The validator accepts the same numbers: UPS 1Z..., postal S10 with a
  // correct check digit, and the digit-only lengths it knows. It rejects placeholders and bad check digits.
  const rows: [string, string, boolean][] = [
    ['UPS', '1Z999AA10123456784', true],
    ['UPS', '1z999aa1 0123 456784', true],
    ['UPS', '123456789012', false],
    ['FedEx', '123456789012', true],
    ['FedEx', '123456789012345', true],
    ['FedEx', '1Z999AA10123456784', false],
    ['USPS', '9400111899223197428490', true],
    ['USPS', 'RR123456785US', true],
    ['USPS', 'RR123456784US', false],
    ['DHL', '1234567890', true],
    ['DHL', '12345678901', false],
    ['Other', 'RR123456785US', true],
    ['Other', 'RR123456784US', false],
    ['Other', '111111111111', false],
    ['UPS', '', false],
    ['Other', 'abc', false],
  ]
  for (const [carrier, value, valid] of rows) {
    void it(`${carrier} ${JSON.stringify(value)} is ${valid ? 'accepted' : 'refused'}`, () => assert.equal(validateTracking(value, carrier).valid, valid))
  }

  void it('says so plainly when a local carrier format cannot be checked', () => {
    const r = validateTracking('GIG-8821-NG-77', 'Other')
    assert.equal(r.valid, true)
    assert.match(r.hint, /can't be checked/)
  })

  void it('requires https links, with no credentials', () => {
    assert.equal(validateLink('https://example.com/x').valid, true)
    for (const bad of ['http://example.com/x', 'javascript:alert(1)', 'https://u:p@example.com/', 'example.com', '']) assert.equal(validateLink(bad).valid, false, bad)
  })

  void it('checks identifiers', () => {
    assert.equal(validateIpfs(CID_V0).valid, true)
    assert.equal(validateIpfs('Qm123').valid, false)
  })
})

void describe('the on-chain size limit', () => {
  void it('counts the wrapper and the note, not just the value', () => {
    const ok = validateProof({ type: 'url', value: 'https://example.com/x', note: 'ok' })
    assert.equal(ok.valid, true)
    assert.match(ok.hint, new RegExp(`/${MAX_PROOF_CHARS} characters`))
    const longNote = validateProof({ type: 'url', value: 'https://example.com/x', note: 'n'.repeat(MAX_PROOF_CHARS) })
    assert.equal(longNote.valid, false)
    assert.match(longNote.hint, /Too long to store/)
    const longLink = validateProof({ type: 'url', value: `https://example.com/${'a'.repeat(600)}` })
    assert.equal(longLink.valid, false)
  })
})

void describe('trackerPageUrl: the link to JaraWork\'s own tracker', () => {
  const BASE = 'https://validator.example'

  void it('opens the tracker on the parcel, with the carrier when it is one the page offers', () => {
    assert.equal(trackerPageUrl(BASE, 'UPS', '1Z 999AA1 0123456784'), 'https://validator.example/?number=1Z999AA10123456784&carrier=UPS#track-card')
    assert.equal(trackerPageUrl(`${BASE}/`, 'FedEx', '123456789012'), 'https://validator.example/?number=123456789012&carrier=FedEx#track-card')
    assert.equal(trackerPageUrl(BASE, 'USPS', '9400111899223197428490'), 'https://validator.example/?number=9400111899223197428490&carrier=USPS#track-card')
  })

  void it('leaves the carrier out for any other carrier and lets the tracker detect it', () => {
    for (const carrier of ['DHL', 'Other', '', undefined, '<script>']) {
      assert.equal(trackerPageUrl(BASE, carrier, 'RR123456789CN'), 'https://validator.example/?number=RR123456789CN#track-card')
    }
  })

  void it('gives no link for a number that is not a clean tracking number', () => {
    for (const value of ['', 'abc', '<img src=x onerror=alert(1)>', 'javascript:alert(1)', 'A'.repeat(41), '1Z999 AA1/../x']) {
      assert.equal(trackerPageUrl(BASE, 'UPS', value), null, value)
    }
  })

  void it('gives no link unless the base is a plain https address', () => {
    for (const base of ['', 'not a url', 'http://validator.example', 'javascript:alert(1)', 'https://user:pw@validator.example', 'https://validator.example/path', 'https://validator.example/?x=1', 'https://validator.example/#frag', 'data:text/html,hi']) {
      assert.equal(trackerPageUrl(base, 'UPS', '1Z999AA10123456784'), null, base)
    }
  })
})
