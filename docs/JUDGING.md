# PayAgent — Judging Guide

**Aevum Builder Challenge #1 (QDay) — track: Invoice Payments.**

Submission: DoraHacks, closes **11 Dec 2026 15:00 WIB** (internal hard stop
13:00 WIB). Demo Day: **15 Dec 2026 13:00–14:00 WIB, only if top 5** — live
attendance is mandatory.

## What it is (30 seconds)

A small-business owner types *"Pay INV-104 to Acme Supplies, 250 tUSD8"*.
PayAgent parses the instruction, verifies the payee against an **on-chain
registry**, checks it against an **on-chain daily spend cap**, and moves
money only after **one explicit human approval**. Gasless execution via
EIP-3009 + relayer. Every step lands in an **on-chain audit log**. The
rejection paths (unknown payee, over-cap, duplicate order) are demoed, not
hidden.

## Live deployment (Aevum Testnet, chain 44005)

| Contract | Address | Deploy block |
|---|---|---|
| tUSD8 (official) | `0x456569838f1d43009A91ebA4263147Afd7233483` | — |
| PayeeRegistry (**current**) | `0xB876f31ae4F32a335aA9053473B5433081B47f48` | 5103771 |
| AgentPay (**current**) | `0xCd059bdC77A6aE9408Da9dbBa537BA0591A14651` | 5101315 |

Explorer: https://explorer-test.qday.info (open any address above).
RPC: https://rpc-test.qday.info

Superseded AgentPay deployments (do not use): `0x16248CFB…692a` (block
5097732) and `0x6950eCEF…59b5` (block 5085389). Superseded PayeeRegistry
(do not use): `0x9654c33A…24D` (block 5085389, Dec-4 code without 2-step
ownership — replaced 7 Dec 2026 after third-eye audit finding F-1). Owner:
`0xB20a5aa22128856B11c97e406F2F6e9C703Cc9fe`. Daily cap: 1000 tUSD8 per
payer, resetting at UTC midnight.

## Demo video

Public demo video (< 5 min, YouTube): https://www.youtube.com/watch?v=3D80iSlmdEA
(2:14, published 7 Dec 2026). The scenarios below are exactly what it
shows.

## Hosted demo

**TBD — no hosted demo is deployed yet.** The app runs locally
(`app/README.md` / repo Quickstart). Do not assume a demo URL exists.

## Try it in ~5 minutes (local)

```bash
cd contracts && forge test -j 1   # 82/82 (72 unit + 10 fork vs live testnet)
cd ../agent && npx tsx test-parse.ts   # 243/243 parse + guard checks
cd ../app && pnpm install && pnpm build && pnpm start
```

Then open the app and try the three scenarios. The wallet card can generate
a fresh throwaway test wallet in-tab (key never leaves the tab). To actually
pay on testnet, the wallet needs tQDAY (gas) and tUSD8 — both from the QDay
faucets (Discord `#faucet`: `/faucet <address>` → 1 tQDAY + 5 tUSD8, once
per Discord account and address). A fresh wallet's first quote is blocked
for insufficient allowance — that is the honest `checkPayment` preview, not
an error. The card offers an **Approve tUSD8** button (token, spender,
amount shown); after the approval confirms, the quote is re-checked and the
normal Approve & pay buttons appear. Without funds you can still walk the
quote + approval card up to the signing step and see the rejection paths.

### Scenario 1 — Success

> *Pay INV-109 to Acme Supplies, 0.1 tUSD8*

Quote card: payee ✅ registered (`0x1111…1111`), amount, cap remaining →
Approve → sign once → tx hash + explorer link + `Paid` receipt, and the
payment appears in the audit timeline as a `PaymentExecuted` event. The
receipt is verified against the approved quote (orderId, payer, payee,
amount, intentHash) — a mismatched receipt is never shown as success. A
fresh wallet's first quote is blocked for insufficient allowance; the card
offers an **Approve tUSD8** button (token approval only — it pays nothing),
and after it confirms the quote re-checks and the normal Approve appears.

### Scenario 2 — Blocked: over-cap

> *Pay 5,000 tUSD8 to Acme Supplies*

The agent refuses with the cap reason (`over daily cap`, cap 1000 tUSD8).
Nothing is sent on-chain — blocks are shown from the read-only
`checkPayment` preview, because a reverted transaction cannot emit a
"blocked" event.

### Scenario 3 — Blocked: unknown payee

> *Pay 50 tUSD8 to Totally Legit Ltd*

⚠️ Unregistered payee, blocked. There is no "pay unverified" path.

### What was already run live (7 Dec 2026, current deployment)

- 1 success pay (round-2 live test, not the video): 0.5 tUSD8 to Acme
  Supplies, `isPaid(payer, orderId)` true, tx
  `0x9f6f383203e3a41c3bea2171ae2c2b42c516f58b6ee558e469b7be36939561d8`.
- 1 success pay (the demo video, v2): 0.1 tUSD8 to Acme Supplies
  (INV-109), `isPaid` true, tx
  `0xe8bdf20de2f0d7edda3fd24b640f3e0bf8f067e8de297b897fbcb609f948f550`
  (block 5106946). Fresh in-tab wallet, zero allowance: token approval tx
  `0xc1be5ee9f687d73d440e8958b4b28da9ffee93f40eefdb652858f538f44b7829`
  (block 5106910) via the **Approve tUSD8** button, then the quote
  re-checked to ok and the payment ran.
- 1 over-cap block: reverts `OverDailyCap`.
- 1 unknown-payee block: reverts `UnknownPayee`.
- `checkPayment` before approval honestly reports `"insufficient
  allowance"` (it checks allowance + balance since fix round 2).
- UX fix live-tested 7 Dec 2026 (fresh wallet, zero allowance): the
  allowance-blocked quote now offers an **Approve tUSD8** button; after the
  approval confirms, the quote re-checks to ok and the normal Approve & pay
  flow runs. Fresh-wallet pay: 0.1 tUSD8 to Acme Supplies (INV-108),
  `isPaid` true, tx
  `0x49949dad5705685a7d1496d1e70b4ad5f9e884ced745a13ceb6f9dba4f812cd0`
  (block 5106243). Over-cap and unknown-payee quotes stay blocked with no
  approve-token button (verified in the same session).

## What to look for

- **Human in the loop is real.** Nothing moves without the approval card,
  and the card shows the *verified* quote (registry status, cap remaining,
  order ID, intent hash) — not the agent's say-so. The contract re-checks
  the quote at execution time.
- **Confirmation of Payee is the verification layer.** The payee name
  resolves on-chain; the EIP-3009 nonce is bound to the *resolved payee
  address*, so a signature cannot be redirected to another payee.
- **Rejections are first-class.** Over-cap and unknown-payee are demoed
  with the exact contract reasons, not hidden behind a generic error.
- **Receipts are verified, not assumed.** Every payment path (standard,
  gasless, delayed-status re-check, unlock) verifies the
  `PaymentExecuted` log against the approved quote.
- **Honest limits.** See `docs/SECURITY.md`: the audit history (2 rounds,
  57 findings addressed), the single-EOA owner residual, and the fact that
  live gasless end-to-end is not yet verified (no relayer key configured —
  the route answers 501 rather than faking a submission).

## Code pointers

- `contracts/src/AgentPay.sol` — payments, cap, views, owner controls.
- `contracts/src/PayeeRegistry.sol` — name → address registry.
- `agent/parse.ts` — injection guard, amount tokeniser, LLM cross-check.
- `agent/quote.ts` — quote builder, orderId/intentHash, receipt verification.
- `app/src/app/api/relay/route.ts` — gasless relay checks (8 steps).
- `app/src/app/page.tsx` — chat, approval card, `approve()` lock,
  `approveToken()` (allowance step), `checkStatus` / `unlockQuote`.
- `docs/ARCHITECTURE.md` — full architecture. `docs/SECURITY.md` — threat
  model + audit history + residuals.
