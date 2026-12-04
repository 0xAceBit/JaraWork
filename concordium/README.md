# JaraWork Proof Validator (Concordium testnet)

An agent that checks the delivery proof a worker submits for an escrow order and answers pass or fail, with a short reason and a hash of the evidence it examined. It is paid per call over x402 in testnet CCD. It is registered in Concordium's Agent Registry with a valid badge, and a Node "buyer" verifies it from the registry before paying it. It is a module for the Concordium Trusted Agents hackathon and it runs on testnet only. It can be connected to the live JaraWork agent in **shadow mode**: the agent asks for a second opinion on each delivered order and records the answer, and **nothing about when or whether anyone is paid changes**. That connection is off by default (see "Connecting it to the live JaraWork agent"). The escrow itself stays in USDC on Arc.

Built with [Arc Studio](https://studio.arc.io)

Every statement here points at the file that implements it, a test, or a recorded log. A statement without one is not made. `npm test` fails if this README names a file, route, tool or setting that does not exist ([test/docs.test.ts](test/docs.test.ts)).

## Try it in 3 minutes, no account needed

The timed script with expected output is [docs/demo-video-script.md](docs/demo-video-script.md). The commands, run from this folder after `npm install`:

```
curl -s https://agent-registry-mcp.concordium.com/v1/badge-check/JyP9YR6Wk3YPaGx3e8zyu   # Concordium's own check: badge_valid true
node scripts/judge-demo.ts                                                                  # buyer verifies the validator from the registry, pays nothing
node scripts/verify-evidence.ts                                                             # asks the chain about every transaction cited in this repo
```

The service page, with a free format-only preview, is https://jarawork-agent.onrender.com. To run the paid flow yourself, see "Run it on Node".

## What it does

The tool is `validate_delivery_proof` ([src/service/mcp.ts](src/service/mcp.ts)). Its input is the proof string stored on the order: a JSON object with a `type` of `tracking`, `url`, `ipfs` or `text` ([src/service/envelope.ts](src/service/envelope.ts)). The logic is in [src/service/validate.ts](src/service/validate.ts).

| Proof | What is checked | Real or simulated | Code |
| --- | --- | --- | --- |
| tracking | Format rules: postal (UPU S10) numbers with their check digit, UPS-style numbers, common digit-only lengths. Then the carrier's delivery status. | Format is real. Carrier status is **live** (from 17TRACK) when `TRACKING_API_KEY` is set, and **simulated** from fixed fixtures when it is not. Every verdict says which. | [src/validator/tracking.ts](src/validator/tracking.ts), [src/tracking/](src/tracking/), [src/service/probes.ts](src/service/probes.ts) |
| url | https only, port 443, public host names. Then a guarded request confirms the address responds. | Real. A pass means the address responds, nothing more. | [src/validator/url.ts](src/validator/url.ts), [src/service/realProbes.ts](src/service/realProbes.ts) |
| ipfs | Content identifier structure (v0 and v1). Then retrieval through public gateways. | Real, but public gateways often answer 429, which is reported as unavailable. | [src/validator/ipfs.ts](src/validator/ipfs.ts), [src/service/realProbes.ts](src/service/realProbes.ts) |
| text | Never passes. | Real. | [src/service/validate.ts](src/service/validate.ts) |

The answer has `verdict` (pass or fail), `code`, `reason` (at most 200 characters, from fixed templates, never the raw proof), `retryable`, `simulated`, `checks`, `evidenceHash` (a SHA-256 over the evidence examined, see [src/service/evidence.ts](src/service/evidence.ts)), `proofSha256` and `orderRef` ([src/service/types.ts](src/service/types.ts)). The evidence hash shows a verdict is consistent with its evidence. It is not a signature.

**Payment.** The price defaults to 7,500,000 microCCD, which is 1.5 times the estimated sponsor fee ([src/payments/config.ts](src/payments/config.ts)). A caller is charged only for an answer: malformed input and inconclusive (retryable) results come back marked as errors, which cancels the payment ([src/payments/chargeability.ts](src/payments/chargeability.ts), [src/payments/paymentContext.ts](src/payments/paymentContext.ts)).

**The buyer** ([src/buyer/](src/buyer/)) acts for an escrow. Before it pays anything it runs [src/buyer/verifyValidator.ts](src/buyer/verifyValidator.ts): the badge parses, the agent exists in the trusted registry, it is active, its card hashes to the on-chain hash (the registry's check and the buyer's own fetch), the card lists the MCP endpoint being called, and the registry has a payee wallet. The payment policy ([src/payments/buyer.ts](src/payments/buyer.ts)) then pays only the wallet the registry returns, on the expected network, in CCD, within its caps. The verdict is accepted only if its proof hash, order reference and recomputed evidence hash match ([src/buyer/decide.ts](src/buyer/decide.ts)).

**The release decision** is `RELEASE_NOW`, `FLAG_FOR_REVIEW` or `DEFER_TO_TIMER`. Only a real carrier confirmation releases funds. A simulated confirmation releases only in demo mode. A link that responds or a file that exists defers, because that shows availability, not delivery ([src/buyer/releasePolicy.ts](src/buyer/releasePolicy.ts)). Today carrier status is simulated, so **nothing releases early outside demo mode**.

## How each Concordium component is used

| Component | What it is used for here | Code | Proof |
| --- | --- | --- | --- |
| Agent Registry (CIS-8004 contract on testnet, index 12802, subindex 0) | The validator is registered as token 1008 (address `JyP9YR6Wk3YPaGx3e8zyu`). The buyer trusts only this contract. | Contract id: `TESTNET_REGISTRY` in [src/registry/types.ts](src/registry/types.ts). Registration and re-pin: [scripts/registry/03-build-register.ts](scripts/registry/03-build-register.ts), [scripts/registry/04-sign-submit.ts](scripts/registry/04-sign-submit.ts), [scripts/registry/07-build-set-agent-uri.ts](scripts/registry/07-build-set-agent-uri.ts) | [trajectory/evidence.json](trajectory/evidence.json), checked by `node scripts/verify-evidence.ts` |
| Agent Card and Verified badge | The card lists the MCP endpoint and `x402Support`, and carries the badge. It is served byte for byte and its SHA-256 is pinned on chain. | [public/agent-card.json](public/agent-card.json), the `/.well-known/agent-card.json` route in [server.mjs](server.mjs), built by [scripts/registry/01-build-card.ts](scripts/registry/01-build-card.ts), [scripts/registry/06-build-badge.ts](scripts/registry/06-build-badge.ts), [scripts/registry/10-update-card.ts](scripts/registry/10-update-card.ts) | The registry's own check above. A test pins the card hash ([test/service.mcp.test.ts](test/service.mcp.test.ts)). |
| Concordium's hosted registry service (MCP) | Every registry read, and the builders that produce unsigned registry transactions. Reads used at run time: `parse_token_address`, `agent_by_token_address`, `agent_of`, `is_active`, `verify_agent_card`, `get_agent_wallet`. | [src/registry/hostedReader.ts](src/registry/hostedReader.ts), [src/buyer/registry.ts](src/buyer/registry.ts), [scripts/registry/lib.ts](scripts/registry/lib.ts) | Every request and response of the registration is in [trajectory/registry/transcript.jsonl](trajectory/registry/transcript.jsonl). |
| `agentWallet` | The buyer pays the wallet the registry returns, never one the card or the server names. A cleared wallet is refused. | [src/registry/resolvePayee.ts](src/registry/resolvePayee.ts), [src/buyer/verifyValidator.ts](src/buyer/verifyValidator.ts) | [test/resolvePayee.test.ts](test/resolvePayee.test.ts). The script that *sets* a wallet ([scripts/registry/08-set-agent-wallet.ts](scripts/registry/08-set-agent-wallet.ts)) exists but **has never been run on chain**. |
| x402 `exact` scheme, native CCD (`@x402/concordium` 2.30.0, `@x402/mcp` 2.30.0) | The paywall on the tool, the buyer's payment, and a facilitator that runs inside the service. | [src/payments/paymentContext.ts](src/payments/paymentContext.ts), [src/payments/facilitator.ts](src/payments/facilitator.ts), [src/payments/buyer.ts](src/payments/buyer.ts) | [trajectory/x402/e2e-2026-11-17T13-50-45-895Z.log](trajectory/x402/e2e-2026-11-17T13-50-45-895Z.log) and [trajectory/judge-demo-2026-11-17.txt](trajectory/judge-demo-2026-11-17.txt) |
| Sponsored transactions | The buyer signs a transfer and a separate sponsor account co-signs and pays the network fee. The fee paid by the sponsor versus the buyer is read from the chain. | [src/payments/accounting.ts](src/payments/accounting.ts) | `node scripts/verify-evidence.ts` prints the sponsor's fee and the buyer's fee (0) for each payment. |
| Concordium SDK over gRPC (`@concordium/web-sdk` 12.0.2) | Latest block (`/chain`), balances and transaction summaries for the fee record, and signing in the registration scripts. | [server.mjs](server.mjs), [src/payments/accounting.ts](src/payments/accounting.ts), [scripts/registry/04-sign-submit.ts](scripts/registry/04-sign-submit.ts) | [scripts/latest-block.ts](scripts/latest-block.ts) |

**Not used.** No code in this repository uses Concordium's zero-knowledge identity proofs, its protocol-level stablecoins, or any reputation or validation registry. The only asset paid is native CCD. Nothing runs on mainnet.

**Where the fee numbers come from.** The sponsor's fee moves with the chain: it was 4,991,315 microCCD on 2026-11-07 and 4,579,729 on 2026-11-17 ([trajectory/x402/](trajectory/x402/) and [trajectory/evidence.json](trajectory/evidence.json)). The price and caps are fixed settings, so they need re-checking when it moves.

## Run it on Node

Needs Node 22.18 or newer (`engines` in [package.json](package.json)). TypeScript runs directly, so there is no build step.

```
cd concordium
npm install
npm test             # offline tests, no network and no keys needed
npm run typecheck
```

Start the service. With no settings it starts **closed**: it serves the card, `/health` and the page, but `/mcp` answers 503 and `/x402/status` says why ([src/payments/config.ts](src/payments/config.ts)).

```
X402_MODE=free npm start        # free: anyone gets verdicts without paying; for local testing
```

Paid mode needs the sponsor account's key and an explicit choice about the ledger:

```
CCD_FACILITATOR_ADDRESS=<sponsor address> \
CCD_FACILITATOR_PRIVATE_KEY=<64 hex characters> \
X402_ALLOW_EPHEMERAL_LEDGER=true \
npm start
```

Put keys in `concordium/.env` (read at start, ignored by git), never in a command line you keep. Use testnet-only accounts.

**Run the full flow yourself.** `node scripts/judge-demo.ts --pay` runs four demo orders against the public service. It needs your own testnet account: put `CCD_PAYER_ADDRESS` and `CCD_PAYER_PRIVATE_KEY` in `concordium/.env` and get test CCD from the Concordium testnet faucet. It checks the key belongs to the address before paying anything. [scripts/x402-e2e.ts](scripts/x402-e2e.ts) runs the service in-process against testnet and makes two real payments of test CCD.

### Routes

| Route | What it does | Code |
| --- | --- | --- |
| `/` | Service page; JSON description for API clients | [server.mjs](server.mjs), [public/index.html](public/index.html) |
| `/mcp` | The MCP endpoint with `validate_delivery_proof` | [src/service/mcpHttp.ts](src/service/mcpHttp.ts) |
| `/demo/preview` | Free, offline format preview; never returns the paid verdict | [src/service/preview.ts](src/service/preview.ts) |
| `/x402/status` | Mode, price, payee, sponsor, whether the ledger is durable | [server.mjs](server.mjs) |
| `/.well-known/agent-card.json` | The Agent Card, exact bytes | [server.mjs](server.mjs) |
| `/og-image.svg` | Share-preview image | [server.mjs](server.mjs) |
| `/health` | Liveness | [server.mjs](server.mjs) |
| `/chain` | Latest Concordium testnet block, read live | [server.mjs](server.mjs) |
| `/gate/check` | Closed (404) unless a gate secret is set. With the secret: one decision about one delivery proof, for the live agent | [src/gate/gateHttp.ts](src/gate/gateHttp.ts) |
| `/track` | Free and public: the live status of one shipment, by tracking number. Cached, rate limited, and limited in how many new numbers it may add per day | [src/tracking/cache.ts](src/tracking/cache.ts), [server.mjs](server.mjs) |
| `/gate/track` | Closed (404) unless a gate secret is set. With the secret: the same lookup, for the live agent | [src/gate/gateHttp.ts](src/gate/gateHttp.ts) |

### Settings

Service ([server.mjs](server.mjs), [src/payments/config.ts](src/payments/config.ts)):

| Setting | Meaning (default) |
| --- | --- |
| `X402_MODE` | `free` serves verdicts without payment. Anything else, including unset, is paid and fails closed. |
| `CCD_FACILITATOR_ADDRESS` | Public address of the sponsor account (the demo sponsor). |
| `CCD_FACILITATOR_PRIVATE_KEY` | Sponsor signing key. `CCD_SPONSOR_PRIVATE_KEY` is read as a fallback. |
| `X402_ALLOW_EPHEMERAL_LEDGER` | `true` accepts that a restart erases the payment memory. |
| `X402_LEDGER_DURABLE` | `true` declares the ledger is on a persistent disk. The server checks this and refuses if the file is on the container's own filesystem or a RAM disk. |
| `X402_LEDGER_FILE` | Ledger path (`.data/payments.jsonl`). |
| `REGISTRY_TOKEN_ADDRESS` | Badge whose registry wallet gets paid (token 1008). |
| `PRICE_MICRO_CCD` | Price per call (7500000). |
| `ESTIMATED_SPONSOR_FEE_MICRO` | Fee estimate used for the budget (5000000). |
| `PAYER_DAILY_MAX_MICRO` | Per payer, per 24 hours (150000000). |
| `SPONSOR_DAILY_BUDGET_MICRO` | Estimated fees per 24 hours (250000000). |
| `X402_MAX_TIMEOUT_SECONDS` | How long a signed payment stays valid (60). |
| `X402_MAX_UNCHARGED_PER_MIN` | Uncharged answers one payer may get per minute (5). |
| `CCD_GRPC_HOST`, `CCD_GRPC_PORT` | Concordium node (`grpc.testnet.concordium.com`, 20000). |
| `LIVE_LINK_CHECKS` | `false` swaps the real link and IPFS checks for stubs. |
| `IPFS_GATEWAYS` | Comma-separated https gateways (`ipfs.io`, `dweb.link`, `w3s.link`). |
| `RATE_LIMIT_PER_MIN`, `RATE_LIMIT_GLOBAL_PER_MIN` | Unpaid `/mcp` calls, per client and overall (60, 3000). |
| `PAID_RATE_LIMIT_PER_MIN`, `PAID_RATE_LIMIT_GLOBAL_PER_MIN` | Payment-bearing calls (30, 240). |
| `PREVIEW_RATE_LIMIT_PER_MIN`, `PREVIEW_RATE_LIMIT_GLOBAL_PER_MIN` | The free preview, with its own budget (30, 300). |
| `PORT` | Listen port (3002). `CONCORDIUM_PORT` is read as a fallback. |
| `CCD_NETWORK` | A label shown in `/health`, `/chain` and the start-up line. It does **not** switch networks; the node address does. |
| `GATE_SHARED_SECRET` | Opens `/gate/check`. At least 32 characters; unset means the route does not exist. |
| `GATE_PAYER_ADDRESS`, `GATE_PAYER_PRIVATE_KEY` | The Concordium testnet account that pays for gate checks. The service refuses to open the gate unless the key belongs to the address. |
| `GATE_ALLOWED_FEE_PAYER` | The sponsor the gate's buyer will accept (defaults to `CCD_FACILITATOR_ADDRESS`). |
| `GATE_SERVICE_URL` | The validator endpoint to pay (defaults to the MCP endpoint listed on the Agent Card). |
| `GATE_BADGE` | The validator badge to verify (defaults to `REGISTRY_TOKEN_ADDRESS`). |
| `GATE_MAX_PER_PAYMENT_MICRO`, `GATE_DAILY_MAX_MICRO` | The gate buyer's payment caps (15000000, 150000000). |
| `GATE_DATA_DIR` | Where the gate keeps its memory of paid answers (`.data`). |
| `GATE_RATE_LIMIT_PER_MIN`, `GATE_RATE_LIMIT_GLOBAL_PER_MIN` | The gate's own request budget, per client and overall (30, 120). |
| `TRACKING_API_KEY` | A 17TRACK API key. Set: shipment status is live and verdicts on tracking numbers are not simulated. Unset: only built-in demo numbers work, and everything says so. |
| `TRACK_NEW_NUMBERS_PER_DAY` | How many brand-new tracking numbers the public page may look up per UTC day, to protect the free allowance (25). Numbers already held are free. |
| `TRACK_RATE_LIMIT_PER_MIN`, `TRACK_RATE_LIMIT_GLOBAL_PER_MIN` | Request budget of the public `/track` route, per client and overall (20, 120). |

Scripts only:

| Setting | Used by |
| --- | --- |
| `VALIDATOR_BADGE`, `SERVICE_URL`, `ALLOWED_FEE_PAYER` | [scripts/judge-demo.ts](scripts/judge-demo.ts) (defaults: our badge, our service, our sponsor) |
| `CCD_PAYER_ADDRESS`, `CCD_PAYER_PRIVATE_KEY` | [scripts/judge-demo.ts](scripts/judge-demo.ts), [scripts/x402-e2e.ts](scripts/x402-e2e.ts) |
| `CCD_OWNER_ADDRESS`, `CCD_OWNER_PRIVATE_KEY`, `CCD_PAYEE_PRIVATE_KEY`, `PUBLIC_BASE_URL` | the registry scripts in [scripts/registry/](scripts/registry/) |

## Safety rules enforced in code

| Rule | Code | Test or log |
| --- | --- | --- |
| The buyer pays only the wallet the registry returns. A server asking for another address is refused before anything is signed. | [src/payments/buyer.ts](src/payments/buyer.ts), [src/registry/resolvePayee.ts](src/registry/resolvePayee.ts) | [test/resolvePayee.test.ts](test/resolvePayee.test.ts), the hostile-buyer checks in the end-to-end log |
| One payment per request, and a replayed payment is refused. | [src/payments/ledger.ts](src/payments/ledger.ts) | [test/payments.ledger.test.ts](test/payments.ledger.test.ts) |
| A stored verdict goes only to the original payer, after the payment's signature verifies, once. | [src/payments/cachedReplay.ts](src/payments/cachedReplay.ts) | [test/payments.cached.test.ts](test/payments.cached.test.ts) |
| No charge for malformed input or an inconclusive answer. | [src/payments/chargeability.ts](src/payments/chargeability.ts) | the "not charged" checks in the end-to-end log |
| Spend caps: the buyer's rolling 24 hours survive restarts; the server caps each payer and the sponsor's budget. | [src/payments/spendLog.ts](src/payments/spendLog.ts), [src/payments/ledger.ts](src/payments/ledger.ts) | [test/spendLog.test.ts](test/spendLog.test.ts), [test/payments.ledger.test.ts](test/payments.ledger.test.ts) |
| A payer that keeps getting uncharged answers is refused. | [src/payments/freebies.ts](src/payments/freebies.ts) | [test/freebies.test.ts](test/freebies.test.ts), the end-to-end log |
| Separate rate budgets for unpaid calls, payment-bearing calls and the free preview. | [src/service/admission.ts](src/service/admission.ts) | [test/admission.test.ts](test/admission.test.ts) |
| Outbound checks reach only public addresses, connect to the address that was checked, re-check every redirect, stop after 5 seconds (links) or 12 seconds in total (IPFS), and run at most 8 at a time. | [src/service/realProbes.ts](src/service/realProbes.ts) | [test/realProbes.test.ts](test/realProbes.test.ts) |
| An unconfigured paid service is closed, and a "durable ledger" claim is checked. | [src/payments/config.ts](src/payments/config.ts) | [test/payments.config.test.ts](test/payments.config.test.ts) |
| The demo order store cannot be pointed at a real escrow: it refuses to start if any mainnet setting is present. | [src/buyer/orderStore.ts](src/buyer/orderStore.ts) | [test/buyer.decide.test.ts](test/buyer.decide.test.ts) |
| The gate answers only callers that hold a secret (compared in constant time), asks one check at a time, and remembers only answers that were paid for, so asking again never pays twice. | [src/gate/gateHttp.ts](src/gate/gateHttp.ts), [src/gate/gate.ts](src/gate/gate.ts) | [test/gate.test.ts](test/gate.test.ts), [test/gate.http.test.ts](test/gate.http.test.ts), [trajectory/gate-live-2026-11-30.txt](trajectory/gate-live-2026-11-30.txt) |
| The gate does not pay to check a parcel that live tracking shows was delivered before the order was claimed, and never decides this from demo data, a failed lookup or anything unclear. | [src/gate/gate.ts](src/gate/gate.ts) | [test/gate.precheck.test.ts](test/gate.precheck.test.ts) |
| The live agent's proof-gate client is shadow only: it never throws into the release loop, believes nothing the gate says without checking it, asks once per order, and pauses for an hour if the gate refuses its secret. | [server/proofGate.ts](../server/proofGate.ts) | [server/proofGate.test.ts](../server/proofGate.test.ts), [server/agent.integration.test.ts](../server/agent.integration.test.ts) |

## Live shipment tracking

**What it is.** A way to see where a parcel really is from its tracking number. It asks 17TRACK, a service that reads the carriers, and shows a plain status. It is read-only and never touches a payment.

**Where you see it.**

- On this service's page: a "Track a shipment" card. Free and public.
- On jarawork.online: a "Live status" button on any order whose delivery proof is a tracking number. It asks only when pressed ([src/components/LiveTracking.tsx](../src/components/LiveTracking.tsx)).
- By link: opening this page as `/?number=1Z999AA10123456784&carrier=UPS` fills in the card and runs the lookup. The number is held to the same rules as typed input, and only UPS, FedEx and USPS are accepted as a carrier. The live app uses this for its "JaraWork tracker" link.
- In every paid verdict: the carrier check uses the same lookup, and the verdict says `simulated: false` when the answer was live.

**How a lookup works.** The client ([src/tracking/seventeenTrack.ts](src/tracking/seventeenTrack.ts)) asks 17TRACK about the number. If it does not know it yet, the number is registered once, which uses one unit of the free allowance, and asked again. Results usually appear within seconds and sometimes take minutes, so "no carrier record yet" is a normal answer for a new parcel. The page then re-checks a few times.

**What protects the free allowance.**

- Answers are remembered: a delivered parcel for a day, a moving one for 15 minutes, a pending one for a minute ([src/tracking/cache.ts](src/tracking/cache.ts)).
- The public page may add only a limited number of new numbers per day. When it runs out it says so.
- The live app never lets the browser supply a number. It sends an order key, and the agent reads the tracking number from that order on the chain ([server/orderTracking.ts](../server/orderTracking.ts)).
- Every route is rate limited, and the one the agent uses needs the shared secret.

**Without a key**, the page and the validator use clearly labelled demo data, and verdicts stay simulated.

**Settings** are in the table above (`TRACKING_API_KEY` and the three `TRACK_` settings). The live app needs no new setting: it reuses `PROOF_GATE_URL` and `PROOF_GATE_SECRET`, and the "Live status" button works whether or not the proof gate itself is on.

**Ruling out an old parcel.** When the live agent asks the gate about an order, it also sends the time the order was claimed. If live tracking says the parcel was delivered before that time, the gate flags the order for review and does not pay the validator, because that parcel cannot be the delivery for this order (code `DELIVERED_BEFORE_ORDER`, [src/gate/gate.ts](src/gate/gate.ts)). It uses live data only, never demo data, and when anything is unclear it carries on and asks the validator as usual. In shadow mode this is advice for the administrator and changes nothing about payment.

**Checked in production on 2026-12-03.** A real lookup through the public route, a repeat that was served from memory, and the live app's status for a real order all worked ([trajectory/live-tracking-2026-12-03.txt](trajectory/live-tracking-2026-12-03.txt)). That file also lists what is not yet shown: a delivered parcel, and a paid verdict that used the live lookup.

**Honest limits.**

- 17TRACK's documentation (read on 2026-12-03) gives new accounts a one-time allowance of 200 tracking numbers. Beyond that a paid plan is needed.
- A delivered status shows that a parcel with that number was delivered, not that it is this order's parcel. The gate catches the simplest misuse (see "Ruling out an old parcel" below), but it cannot tell whose parcel it is.
- Some carriers need a postal code or phone number as well. Those show "Needs more information".
- UPS's documentation example number `1Z999AA10123456784` is not a real parcel. With a live key it shows "no carrier record yet".
- 17TRACK sees the tracking numbers that are looked up.
- The cache and the daily count live in memory and reset when the service restarts.

## Connecting it to the live JaraWork agent (shadow mode)

**What it is.** For every order a worker has delivered, the live agent ([server/agent.ts](../server/agent.ts)) sends the order key and the delivery proof to this service's gate. The gate verifies the validator, pays it for one check in testnet CCD, and returns a decision. The agent writes the decision down. That is all it does with it.

**What it never does.**

- It never releases, refunds, delays or blocks a payment. The agent does not read the recorded decision when it decides anything, and the 24-hour timer stays the only thing that releases funds.
- A gate that is slow, down or wrong changes nothing: the call is made in the background with a time limit, and every failure is ignored ([server/proofGate.ts](../server/proofGate.ts)).
- It sends no message to a worker or a seller, and it touches neither the escrow contract nor any USDC flow.

**Two currencies, kept separate.**

| What | Currency | Network | Real money? |
| --- | --- | --- | --- |
| Escrow, worker pay, refunds (the live agent, unchanged) | USDC | Arc mainnet | Yes |
| Proof checks (this connection) | CCD, from a separate account | Concordium testnet | No, test coins |

**How one check flows.**

1. The agent reads a delivered order from the chain, including its proof, and passes it to its proof-gate client.
2. The client calls `POST /gate/check` here with the shared secret ([src/gate/gateHttp.ts](src/gate/gateHttp.ts)).
3. The gate runs the same buyer as the rest of this module: verify the validator from the registry, pay it over x402, check the verdict, decide ([src/gate/gate.ts](src/gate/gate.ts)).
4. The client checks the answer field by field and stores it for display. A paid answer is remembered by the gate, so asking again about the same order is free and identical.

**What people see.**

- Workers and sellers: no change to payment or timing. They do get the safer proof display that shipped with this change: links open only when the address is safe, the worker's note is shown as plain text, and UPS and FedEx numbers link to the carrier ([src/lib/proof.ts](../src/lib/proof.ts), [src/components/ProofBadge.tsx](../src/components/ProofBadge.tsx)).
- The administrator: a "Validator check" line on a disputed order, and a "Proof validator" row in the agent tab ([src/components/ValidatorCheck.tsx](../src/components/ValidatorCheck.tsx)). It is labelled advisory.
- `GET /api/proof-check/<order key>` on the live app returns the recorded check. It is read-only, but **the agent has no login**, so anyone who knows an order key can read it. It only reflects what the order's public proof already shows.

**It has run once for real.** On 2026-12-03 a worker delivered a real order, and 14 seconds later the live agent had asked the gate, which paid the validator 7.5 test CCD and returned `DEFER_TO_TIMER (SIMULATED_EVIDENCE)`. The payment is confirmed on the Concordium chain, and the order was left to the normal 24-hour timer ([trajectory/shadow-first-check-2026-12-03.txt](trajectory/shadow-first-check-2026-12-03.txt)).

**Settings on the live app.** Everything is off unless `PROOF_GATE_MODE=shadow`.

| Setting | Meaning (default) |
| --- | --- |
| `PROOF_GATE_MODE` | `off` or `shadow` (off). Anything else is treated as off and logged. |
| `PROOF_GATE_URL` | Base address of this service, for example the Render address, without a trailing slash. |
| `PROOF_GATE_SECRET` | The same value as `GATE_SHARED_SECRET` on this service. Never logged. |
| `AGENT_BLOCKCHAIN` | `ARC` is mainnet (the default); `ARC-TESTNET` is the testnet. |
| `AGENT_RPC_URL` | Optional. A comma-separated list of chain addresses that replaces the built-in mainnet list. |

**Turning it on, and off.** Set up the gate on this service first (`GATE_*` in Settings above), then deploy the live app, then set `PROOF_GATE_MODE`, `PROOF_GATE_URL` and `PROOF_GATE_SECRET` on the live app. To switch it off, set `PROOF_GATE_MODE=off` or remove it. Nothing else needs to change. `/api/agent/status` shows `proofGate` (`mode`, `active`, `recorded`) so you can see it is on.

**The chain fix that shipped with it.** The live agent used to read its orders from the Arc *testnet* while the contract is on *mainnet*. Every list came back empty, so automatic release and refund silently never ran, and three small orders went overdue (one delivered, two open). The agent now chooses its chain addresses from `AGENT_BLOCKCHAIN`, fails over between four mainnet addresses, and before any automatic release or refund proves it is on the right chain and that the contract exists there ([server/rpc.ts](../server/rpc.ts)). If it cannot prove that, it pauses and shows a warning in the agent tab. A failed automatic action also waits ten minutes before that order is retried. The first cycle after the deploy on 2026-12-01 settled those three overdue orders (0.20 USDC released to a worker, 0.06 USDC refunded to buyers), which the owner had approved. All three transactions succeeded on the chain ([trajectory/agent-chain-fix-2026-12-01.txt](trajectory/agent-chain-fix-2026-12-01.txt)). Tests: [server/rpc.test.ts](../server/rpc.test.ts) and [server/agent.integration.test.ts](../server/agent.integration.test.ts), which runs the real agent against a fake chain and a fake gate. The integration test fails 3 of 3 against the old agent and passes 3 of 3 against the new one.

**Honest limits.**

- An order whose parcel is not delivered yet gets no paid check. The validator answers "not delivered yet" and does not charge for that. The agent asks again after 5 minutes, 20 minutes, 1, 3, 6 and 12 hours (seven asks at most, all free), and then leaves the order to the normal timer. A parcel that never shows as delivered, such as UPS's example number, is never paid for.
- Carrier delivery status is live only when `TRACKING_API_KEY` is set on the validator service, and simulated otherwise. Shadow mode never releases early either way.
- The gate's memory of paid answers and the agent's recorded checks are lost on a restart. After a restart the gate may pay for the same order once more, which costs test CCD only.
- The gate pays from a testnet account. The CCD price of a check (7.5) now sits close to the sponsor's fee (about 5.8 on 2026-12-03), so the margin is thin.
- The read-only result route is public, because the agent has no login.

## Path to production

This is what stands between the demo and a real deployment, most important first. Each item says what the code does today.

1. **Real delivery evidence.** With a 17TRACK key the carrier status is live ([src/tracking/](src/tracking/)). Needed for production: a paid plan, since the free allowance is small; a stronger way to prove the number belongs to this order, because a delivered parcel with that number does not show it is this order's parcel (only a delivery dated before the order was claimed is rejected); and a plan for carriers that need a postal code or phone number. The release policy still never releases early outside demo mode ([src/buyer/releasePolicy.ts](src/buyer/releasePolicy.ts)).
2. **Durable payment memory.** The ledger is one local file read by one process ([src/payments/ledger.ts](src/payments/ledger.ts)). The public service reports `ledgerDurable: false` at `/x402/status`, so a restart resets replay protection and the payer caps. Needed: a persistent disk with `X402_LEDGER_DURABLE=true`, or a database; more than one instance is not supported.
3. **Key custody.** The sponsor key is an environment variable ([src/payments/config.ts](src/payments/config.ts)), and the agent owner is also the payee ([trajectory/evidence.json](trajectory/evidence.json)). Needed: a managed secrets store, separate owner, payee and sponsor keys, and rotation.
4. **Trust in verdicts.** A verdict is unsigned and the evidence hash only proves consistency ([src/buyer/decide.ts](src/buyer/decide.ts)). A validator can still be wrong or dishonest. Needed: signed verdicts and more than one independent validator.
5. **Registry trust.** Every registry read goes through Concordium's hosted service ([src/registry/hostedReader.ts](src/registry/hostedReader.ts)). Needed: read the registry contract through your own node.
6. **Proof reuse.** The validator never sees the order ([src/service/validate.ts](src/service/validate.ts)), so one valid proof could back many orders. Needed: bind a proof to an order and detect reuse.
7. **Disputes and reputation.** Nothing in this repository handles either. A flagged order only changes a stub store ([src/buyer/orderStore.ts](src/buyer/orderStore.ts)). Needed: a review and appeal flow, a refund rule, and a record of how often each validator is right.
8. **Mainnet.** Every constant is testnet: the registry contract in [src/registry/types.ts](src/registry/types.ts) and the network id used by [src/payments/config.ts](src/payments/config.ts). The price is a fixed amount of CCD while the sponsor's fee moves. Needed: mainnet ids and endpoints, pricing tied to a stable unit, and an independent security review before any real funds.
9. **Arc and Concordium reconciliation.** In shadow mode the live agent records, next to each order key, the verdict and the Concordium payment that bought it. That is an audit link, not a settlement: nothing moves between chains. Today those records live in the agent's memory and the gate's local file, so they are lost on a restart. Needed: a durable record, a plan for holding CCD (or paying validators in USDC on Arc instead), and a rule for what happens when one side succeeds and the other fails.
10. **Request limits.** The per-client rate-limit key comes from a header a caller can fake ([src/service/rateLimit.ts](src/service/rateLimit.ts)); the overall limits are the backstop. Needed: protection at the network edge.

Finding-level detail, including what was fixed and what is still open, is in [docs/09-judge-review.md](docs/09-judge-review.md) and [docs/10-second-review.md](docs/10-second-review.md).

## Evidence

| What | Where | How to check it |
| --- | --- | --- |
| Registration, the latest card re-pin and four demo payments, each with its sender, recipient, amount and who paid the fee | [trajectory/evidence.json](trajectory/evidence.json) | `node scripts/verify-evidence.ts` asks the chain and compares |
| The badge is valid and the card hash equals the chain | The registry's own check | `curl -s https://agent-registry-mcp.concordium.com/v1/badge-check/JyP9YR6Wk3YPaGx3e8zyu` |
| A recorded paid run of four orders, with the decisions and who paid what | [trajectory/judge-demo-2026-11-17.txt](trajectory/judge-demo-2026-11-17.txt) | Read it, or rerun with `--pay` |
| The end-to-end run against testnet, including the attacks it refuses | [trajectory/x402/e2e-2026-11-17T13-50-45-895Z.log](trajectory/x402/e2e-2026-11-17T13-50-45-895Z.log) | Rerun [scripts/x402-e2e.ts](scripts/x402-e2e.ts) |
| Every registry request and response from the registration | [trajectory/registry/transcript.jsonl](trajectory/registry/transcript.jsonl) | Read it |
| Live shipment tracking checked in production: a real 17TRACK lookup, a free repeat, and the live app's status for a real order | [trajectory/live-tracking-2026-12-03.txt](trajectory/live-tracking-2026-12-03.txt) | Read it, or ask the same addresses; it also says what is not yet shown |
| The first real shadow check: a delivered Arc order, asked about 14 seconds later, paid in CCD and left to the timer | [trajectory/shadow-first-check-2026-12-03.txt](trajectory/shadow-first-check-2026-12-03.txt) | The payment is in `trajectory/evidence.json`; `node scripts/verify-evidence.ts` checks it |
| A local gate paying the public validator for three real orders, a free repeat, and two refused unauthorised calls | [trajectory/gate-live-2026-11-30.txt](trajectory/gate-live-2026-11-30.txt) | The three payments are in `trajectory/evidence.json`; `node scripts/verify-evidence.ts` checks them |
| What was done in each working session, including the mistakes | [trajectory/](trajectory/) (`run-01.md` onward) | Read it |

The earlier end-to-end logs in [trajectory/x402/](trajectory/x402/) are kept on purpose: several of them contain failed runs and the bugs they exposed.

## Repository map

| Path | Contents |
| --- | --- |
| [server.mjs](server.mjs) | The HTTP service and its routes |
| [src/service/](src/service/) | The validator: tool, checks, evidence hash, link and IPFS probes, rate budgets |
| [src/validator/](src/validator/) | Format rules for tracking numbers, links and IPFS identifiers |
| [src/payments/](src/payments/) | x402 paywall, facilitator, ledger, fee accounting, the buyer's payment policy |
| [src/buyer/](src/buyer/) | Validator verification and the release decision |
| [src/gate/](src/gate/) | The gate the live agent calls: one decision per delivery proof, secret-guarded |
| [src/tracking/](src/tracking/) | Shipment tracking: the 17TRACK client, the cache and daily allowance, the demo fallback, and the adapter the validator uses |
| [src/registry/](src/registry/) | Registry reads and the payee lookup |
| [scripts/](scripts/) | Judge demo, evidence check, end-to-end run, and the registration steps in `scripts/registry/` |
| [test/](test/) | Offline tests |
| [public/](public/) | The service page, the Agent Card and the share image |
| [docs/](docs/) | [architecture.md](docs/architecture.md), [demo-video-script.md](docs/demo-video-script.md), [submission-checklist.md](docs/submission-checklist.md), the two reviews, and planning notes written before the work that may differ from what was built (`01` to `08`, [integration-map.md](docs/integration-map.md)) |
