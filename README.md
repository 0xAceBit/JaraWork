# JaraWork: Order-to-Earner Marketplace

> **Live app:** [jarawork.online](https://jarawork.online)  
> **Network:** Arc Mainnet (Chain ID 5042) · USDC native gas  
> **Contract:** [`0x52A34aD73fAe6Bd151F25F1BCDf13AA7781422d5`](https://explorer.arc.io/address/0x52A34aD73fAe6Bd151F25F1BCDf13AA7781422d5)

---

JaraWork is an Order-to-Earner Marketplace designed to bring the fragmented e-commerce ecosystem into one connected platform.

Today, sellers and buyers operate across multiple marketplaces — eBay, Amazon, Shopify, Jumia, and other regional and specialized commerce platforms. Managing products, monitoring demand, finding customers, processing orders, and coordinating business activities across these platforms can be time-consuming and fragmented.

JaraWork aims to change that.

The vision is to create a single application where users can connect their e-commerce activities across multiple platforms, discover opportunities, interact with buyers and sellers, and execute market activities from one unified environment.

---

## One Platform. Multiple Marketplaces.

JaraWork is designed to serve as a centralized commerce layer that connects with established e-commerce platforms and storefronts, including:

- **eBay** — OAuth seller account integration
- **Amazon** — SP-API seller account integration
- **Shopify** — Partners OAuth app integration
- **Jumia** — Seller API key integration
- Other supported marketplaces and independent online stores

Instead of constantly switching between different platforms, users can manage and coordinate their commerce activities through a single interface.

---

## Autonomous Market Activities

JaraWork is built with automation and intelligent agents at its core.

Routine market activities are handled autonomously based on user-defined instructions, permissions, and objectives. The platform agent wallet operates on-chain, managing escrow creation, payment release, and refunds without requiring manual intervention.

Activities handled autonomously include:

- Monitoring marketplace orders and new opportunities
- Creating on-chain USDC escrow for each order
- Tracking order claims and delivery submissions
- Auto-releasing payment after successful delivery confirmation
- Auto-refunding stale or unclaimed orders
- Flagging disputes for resolution
- Sending real-time push notifications to workers
- Maintaining a retry queue for failed transactions

Rather than simply displaying information, JaraWork helps users move from discovering an opportunity to taking action within the same environment.

---

## Connecting Buyers and Sellers

At the center of JaraWork is a simple objective: make commerce easier to access and safer to execute.

The platform creates an environment where buyers can post orders and workers can discover and fulfill them, without navigating multiple disconnected systems.

Users can discover an opportunity, evaluate the relevant information, communicate where necessary, and move toward completing a transaction with minimal friction.

---

## A Safer Business Environment

JaraWork addresses one of the biggest challenges in online commerce: trust.

The escrow model ensures payment is locked on-chain before a worker begins, and only released when delivery is confirmed. Built-in features support:

- **On-chain escrow** — USDC locked in a non-custodial smart contract
- **Worker reputation scoring** — tracked on-chain per address
- **Delivery proof validation** — tracking numbers, URLs, IPFS hashes, or text
- **Dispute resolution** — owner-controlled dispute workflow with Pay Worker / Refund Buyer actions
- **Transaction transparency** — all activity verifiable on Arc Mainnet explorer
- **Fraud-risk awareness** — order age and status visible to all participants
- **Clear transaction records** — full order history per wallet

---

## From Order to Earner

The name *Order-to-Earner* reflects the broader vision of JaraWork.

An order should not simply represent a transaction. It creates an economic opportunity for multiple participants across the commerce ecosystem.

JaraWork connects the different stages of this process:

```
Discover → Match → Order → Fulfill → Earn
```

By bringing these activities into one connected environment, JaraWork evolves from an e-commerce management tool into a broader commerce coordination platform.

---

## Technical Stack

| Layer | Technology |
|---|---|
| Smart contract | Solidity (OpenZeppelin), deployed on Arc Mainnet |
| Payments | USDC native gas on Arc — no ETH needed |
| Agent wallet | Circle Developer-Controlled Wallets |
| Frontend | React + TypeScript + Vite + Tailwind CSS |
| Wallet connection | wagmi + ConnectKit |
| Backend agent | Bun + TypeScript, autonomous polling loop |
| Deployment | Docker on Render |
| Marketplace OAuth | Shopify Partners, eBay Developer Program, Amazon SP-API |

---

## Proof Validator (Concordium), connected in shadow mode

JaraWork releases a worker's payment 24 hours after delivery. The **Proof Validator** is an optional second opinion on the delivery proof a worker submits (a tracking number, a link, an IPFS hash or text). It is a separate service in [`concordium/`](concordium/), registered in Concordium's Agent Registry, and paid per check in testnet CCD.

**It is connected in shadow mode, and it is off by default.** When switched on, the agent asks the validator about each delivered order and records the answer. **It never changes when or whether anyone is paid.** Escrow, worker pay and refunds stay in **USDC on Arc**. CCD is used only to pay the validator for a check, from a separate testnet account.

- **What workers and sellers see:** the same payment and timing as before, plus a safer proof display (links open only when the address is safe, the worker's note is shown, UPS and FedEx numbers link to the carrier).
- **Live shipment status:** on an order whose delivery proof is a tracking number, a "Live status" button shows where the parcel really is (delivered, in transit, last event), from a live tracking service. It asks only when pressed. It needs no new setting on the live app: it reuses `PROOF_GATE_URL` and `PROOF_GATE_SECRET`. The validator's own page has a "Track a shipment" card for anyone.
- **A tracker link on every tracking number:** next to the carrier link, "JaraWork tracker" opens the validator's "Track a shipment" page with that parcel already looked up. Its address is the live validator by default; set `VITE_VALIDATOR_URL` (optional, a public address) to point it elsewhere.
- **A signal for everyone:** a small pill under the header shows what the agent is doing right now, for example "Validator active, watching 2 delivered orders, 3 checked, scanned 20 s ago". It is built from the agent's own report and goes amber, and says why, if the agent is unreachable, paused on the wrong chain, or has stopped scanning. It also says how many orders are awaiting a result, for example a parcel that has not been delivered yet, which the validator does not charge for and the agent asks about again later. The counts are since the agent last restarted.
- **An old parcel is caught:** if live tracking shows a parcel was delivered before the order was claimed, the order is flagged for review. This is advice for the administrator and changes nothing about payment.
- **What the administrator sees:** a "Validator check" line on a disputed order and a "Proof validator" row in the Agent tab. Advisory only.
- **Settings on the live app** (all off unless `PROOF_GATE_MODE=shadow`): `PROOF_GATE_MODE`, `PROOF_GATE_URL`, `PROOF_GATE_SECRET`; optional `AGENT_RPC_URL`.
- **Switch it off:** set `PROOF_GATE_MODE=off` or remove it.
- **Honest limit:** carrier delivery status is still simulated, so no check can justify an early release.

Full details, settings for both sides, rollout steps and tests are in [concordium/README.md](concordium/README.md).

### The agent's chain check

The agent now chooses its chain addresses from `AGENT_BLOCKCHAIN` (`ARC`, the default, is mainnet) and, before any automatic release or refund, proves it is reading the right chain and that the escrow contract exists there. Earlier versions read the Arc testnet while the contract is on mainnet, so automatic release and refund silently did nothing. If the check cannot pass, the agent pauses and says so in the Agent tab.

### Tests

```bash
bun run test                  # proof handling, the chain check, the proof gate, and the real agent against a fake chain
cd concordium && npm test     # the validator, the gate, payments and the documentation checks
```

---

## The Bigger Vision

JaraWork's long-term vision is to become an intelligent layer connecting marketplaces, stores, buyers, sellers, and autonomous commerce agents.

Instead of users manually navigating dozens of platforms and repeating the same activities, JaraWork aims to provide a single point of interaction where commerce can be discovered, coordinated, and executed — with agents handling the routine and humans staying in control of what matters.

---

## Getting Started (Local Development)

```bash
# Clone the repo
git clone https://github.com/0xAceBit/JaraWork.git
cd JaraWork

# Install dependencies
bun install

# Copy env template and fill in your keys
cp .env.example .env

# Start the frontend
bun run dev

# Start the agent backend (separate terminal)
bun run server/agent.ts
```

Required environment variables (see `.env.example`):

```
CIRCLE_MAINNET_API_KEY=
CIRCLE_MAINNET_ENTITY_SECRET=
VITE_MAINNET_ESCROW_CONTRACT_ADDRESS=0x52A34aD73fAe6Bd151F25F1BCDf13AA7781422d5
VITE_MAINNET_AGENT_WALLET_ID=
VITE_MAINNET_AGENT_WALLET_ADDRESS=
AGENT_BLOCKCHAIN=ARC
```

---

## License

MIT
