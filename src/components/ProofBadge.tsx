import { Link2, Hash, Package, FileText, CheckCircle } from 'lucide-react'
import { LiveTracking } from './LiveTracking'
import { VALIDATOR_URL } from '../lib/validatorUrl'
import { ipfsCid, ipfsGatewayUrl, parseDeliveryProof, safeLinkHref, trackerPageUrl, trackingUrl, type ProofType } from '../lib/proof'

const PROOF_ICONS: Record<ProofType, React.ReactNode> = {
  tracking: <Package size={11} />,
  url:      <Link2 size={11} />,
  ipfs:     <Hash size={11} />,
  text:     <FileText size={11} />,
}

const PROOF_TYPE_LABELS: Record<ProofType, string> = {
  tracking: 'Tracking',
  url:      'Link',
  ipfs:     'IPFS',
  text:     'Note',
}

/** Host and path of a link, shortened for a small card. The ellipsis appears only when something was cut. */
function shortLink(href: string): string {
  try {
    const u = new URL(href)
    const rest = `${u.pathname}${u.search}`
    const text = u.host + (rest === '/' ? '' : rest)
    return text.length > 40 ? `${text.slice(0, 39)}…` : text
  } catch {
    return href.slice(0, 40)
  }
}

function ProofNote({ note }: { note?: string }) {
  if (!note) return null
  // Plain text only: the note is written by a stranger, so it is never rendered as markup or as a link.
  return (
    <div className="text-xs" style={{ color: 'var(--muted)' }}>
      Note: {note.slice(0, 120)}{note.length > 120 ? '…' : ''}
    </div>
  )
}

// A proof is stored on-chain, so it can contain anything. Every link below goes through the checks in
// src/lib/proof.ts; a value that fails them is shown as plain text and is never clickable.
export function ProofBadge({ raw, orderKey }: { raw: string; orderKey?: string }) {
  const proof = parseDeliveryProof(raw)
  if (!proof) return (
    <div className="flex items-center gap-1.5">
      <CheckCircle size={11} style={{ color: 'var(--success)' }} />
      <span className="truncate">{raw.slice(0, 42)}{raw.length > 42 ? '…' : ''}</span>
    </div>
  )

  const icon  = PROOF_ICONS[proof.type]
  const label = PROOF_TYPE_LABELS[proof.type]
  const note  = <ProofNote note={proof.note} />

  if (proof.type === 'url') {
    const href = safeLinkHref(proof.value)
    return (
      <div className="flex flex-col gap-0.5">
        <div className="flex items-center gap-1.5">
          <CheckCircle size={11} style={{ color: 'var(--success)', flexShrink: 0 }} />
          <span style={{ color: 'var(--success)', flexShrink: 0 }}>{icon}</span>
          {href ? (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="truncate underline"
              style={{ color: 'var(--accent)' }}
              onClick={e => e.stopPropagation()}
            >
              {shortLink(href)}
            </a>
          ) : (
            <span className="truncate" style={{ color: 'var(--muted)' }} title="This address is not a safe link, so it is not clickable">
              Link not shown as a link: {proof.value.slice(0, 30)}
            </span>
          )}
        </div>
        {note}
      </div>
    )
  }

  if (proof.type === 'ipfs') {
    const cid = ipfsCid(proof.value)
    return (
      <div className="flex flex-col gap-0.5">
        <div className="flex items-center gap-1.5">
          <CheckCircle size={11} style={{ color: 'var(--success)', flexShrink: 0 }} />
          <span style={{ color: 'var(--success)', flexShrink: 0 }}>{icon}</span>
          {cid ? (
            <a
              href={ipfsGatewayUrl(cid)}
              target="_blank"
              rel="noopener noreferrer"
              className="mono truncate underline"
              style={{ color: 'var(--accent)' }}
              onClick={e => e.stopPropagation()}
            >
              {cid.slice(0, 16)}…{cid.slice(-6)}
            </a>
          ) : (
            <span className="mono truncate" style={{ color: 'var(--muted)' }}>Not a valid IPFS identifier: {proof.value.slice(0, 24)}</span>
          )}
        </div>
        {note}
      </div>
    )
  }

  // Tracking + text
  const trackHref = proof.type === 'tracking' ? trackingUrl(proof.carrier, proof.value) : null
  const trackerHref = proof.type === 'tracking' ? trackerPageUrl(VALIDATOR_URL, proof.carrier, proof.value) : null
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex flex-wrap items-start gap-x-1.5 gap-y-0.5">
        <CheckCircle size={11} style={{ color: 'var(--success)', flexShrink: 0, marginTop: 1 }} />
        <span className="font-semibold shrink-0" style={{ color: 'var(--success)' }}>{label}:</span>
        <span className="mono truncate" style={{ color: 'var(--ink-2)' }}>
          {proof.value}{proof.carrier && proof.carrier !== 'Other' ? ` (${proof.carrier})` : ''}
        </span>
        {trackHref && (
          <a
            href={trackHref}
            target="_blank"
            rel="noopener noreferrer"
            className="shrink-0 underline"
            style={{ color: 'var(--accent)' }}
            onClick={e => e.stopPropagation()}
          >
            Carrier site
          </a>
        )}
        {trackerHref && (
          <a
            href={trackerHref}
            target="_blank"
            rel="noopener noreferrer"
            className="shrink-0 underline"
            style={{ color: 'var(--accent)' }}
            onClick={e => e.stopPropagation()}
          >
            JaraWork tracker
          </a>
        )}
      </div>
      {proof.type === 'tracking' && orderKey ? <LiveTracking orderKey={orderKey} /> : null}
      {note}
    </div>
  )
}
