# PayAgent — Architecture

**Aevum Builder Challenge #1 (QDay) — track: Native AI Assistants (+ Confirmation
of Payee).** A small-business owner types a natural-language instruction
(*"Pay INV-104 to Acme Supplies, 250 tUSD8"*) and PayAgent parses it, verifies
the payee against an on-chain registry, checks it against an on-chain daily
spend cap, and moves money only after one explicit human approval. Gasless
execution via EIP-3009 + relayer. Every step lands in an on-chain audit log.

> The agent never holds keys and never auto-sends. It drafts a quote; a human
> approves it; the contract enforces the rest.

## Repo map

| Path | What it is |
|---|---|
| `contracts/` | Foundry project: `PayeeRegistry.sol`, `AgentPay.sol`, tests, deploy script |
| `agent/` | TypeScript intent parser + quote builder (`@payagent/agent`) |
| `app/` | Next.js 15 chat UI: approval card, receipt view, audit timeline, `/api/*` routes |
| `docs/` | This file, `SECURITY.md` (threat model + audit history), `JUDGING.md` (how to evaluate) |

The Aevum Starter Kit is a reference only (see `NOTICE.md`); `PayeeRegistry`
and `AgentPay` are original code. There is no `starter-kit/` directory in this
repo.

## Live deployment (Aevum Testnet, chain 44005)

| Contract | Address | Deploy block | Deploy tx |
|---|---|---|---|
| tUSD8 (official) | `0x456569838f1d43009A91ebA4263147Afd7233483` | — | — |
| PayeeRegistry (**current**) | `0xB876f31ae4F32a335aA9053473B5433081B47f48` | 5103771 | `0xd0b00050…9462a` |
| AgentPay (**current**) | `0xCd059bdC77A6aE9408Da9dbBa537BA0591A14651` | 5101315 | `0xa30214ae…1448` |

Explorer: https://explorer-test.qday.info · RPC: https://rpc-test.qday.info

Superseded AgentPay deployments (do not use): `0x16248CFB…692a` (block
5097732, round-1 fixes) and `0x6950eCEF…59b5` (block 5085389, original).
Superseded PayeeRegistry (do not use): `0x9654c33A…24D` (block 5085389,
Dec-4 code, single-step ownership). It was replaced 7 Dec 2026 after
third-eye audit finding F-1: the round-1/2 2-step ownership fix had never
reached the chain for the registry, because the deploy script reused it.
Acme Supplies was re-registered on the new registry (block 5103793) and
AgentPay was pointed at it via `setRegistry` (block 5103801), so payee
registrations on the current registry are fresh. Owner/deployer for both contracts:
`0xB20a5aa22128856B11c97e406F2F6e9C703Cc9fe`. Daily cap: 1000 tUSD8 per payer.

## Contracts (`contracts/src/`)

### PayeeRegistry — the Confirmation of Payee layer

Owner-managed `name → address` mapping. QDay's ERC-8004 registry is closed
for this challenge, so the mapping lives here.

- Names are stored as strings and looked up by `keccak256(name)`; lookup is
  **case-sensitive exact** (the agent canonicalises known demo payee casings
  before lookup, but never invents a casing for an unknown name).
- `registerPayee(name, address)` / `revokePayee(name)` are owner-only.
  Re-registering a name updates its address. `resolvePayee(name)` returns
  `(address, registered)` and **never reverts** on unknown names.
- `registeredNames()` / `registeredCount()` feed the UI payee list.
- Ownership is 2-step (`transferOwnership` → `acceptOwnership`) with
  `cancelOwnershipTransfer()`. The owner key alone can re-point any payee
  name — see `docs/SECURITY.md` (M3 residual).

### AgentPay — the payment contract

Two ways to pay, one set of on-chain checks:

1. **`pay(orderId, payeeName, amount)`** — payer approved this contract, then
   calls pay (payer pays gas).
2. **`payWithAuthorization(...)`** — payer signs EIP-3009
   `ReceiveWithAuthorization` off-chain; anyone (the relayer) submits it.
   The payer needs no native gas.

Every payment enforces, **on-chain**: payee registered in `PayeeRegistry`,
amount within the payer's remaining daily cap, and each `(payer, orderId)`
payable exactly once. `PaymentExecuted(orderId, payer, payee, amount,
intentHash)` is the audit record.

- **Payer-keyed payments (M1).** Payments are keyed by `(payer, orderId)`,
  so an orderId can only be squatted by its own payer and two payers reusing
  an invoice number never collide. Stated plainly (N8): a *different* payer
  CAN pay the same invoice in full from their own funds — the global
  invariant "INV-104 payable once, by anyone" does not exist on-chain.
- **Payee-bound nonce (M2).** The EIP-3009 nonce is
  `authorizationNonce(orderId, payee) = keccak256(abi.encode(address(this),
  orderId, payee))`, computed from the **resolved** payee address, so a
  signature for payee A cannot be submitted with payeeName B.
- **Intent hash (M4).**
  `intentHash(payer, orderId, payee, amount) = keccak256(abi.encode(...))`
  is emitted in `PaymentExecuted` so the UI can prove the executed payment
  matches the approved quote.
- **Daily cap.** Per payer, `block.timestamp / 1 days` (UTC midnight
  boundary). Remaining cap is **saturated** (`dailyCap > spent ? dailyCap -
  spent : 0`) — never `spent + amount`, which panics under Solidity 0.8
  checked math when the payer already spent today and the amount is huge
  (N4; the first audit's "overflow impossible" claim was wrong).
- **Views the UI uses.** `checkPayment(payer, payeeName, amount, orderId)`
  returns `(ok, reason)` without reverting — `"unknown payee" |
  "invalid payee" | "over daily cap" | "duplicate orderId" | "zero amount"
  | "paused" | "insufficient allowance" | "insufficient balance"` — in the
  same order the execution checks them. `checkAuthorization(...)` is the
  gasless equivalent: it adds the auth-window checks and the balance check,
  but deliberately has **no** allowance branch (gasless needs no approval).
  A preview that says ok must be payable.
- **No fund-loss path by design.** There is no withdraw/sweep function; the
  owner can only set the daily cap, pause, swap the registry, and transfer
  ownership. Funds move only via the payer's own `transferFrom` approval or
  the payer's own EIP-3009 signature, and only to the registered payee
  address. The contract never holds funds across calls
  (`payWithAuthorization` receives then immediately forwards in one tx).
  Reentrancy guard on both pay paths; payment + cap recorded **before** any
  external token call (checks-effects-interactions).
- **Owner controls.** `setDailyCap` (rejects 0), `pause`/`unpause`,
  `setRegistry` (requires code + a registry the caller owns or is the
  pending owner of — the multisig path), 2-step `transferOwnership` /
  `acceptOwnership` / `cancelOwnershipTransfer`. A payee that *is* this
  contract or the token is rejected (`InvalidPayee`) — it would strand funds.
- **Token surface.** Minimal ERC-20 (`transferFrom`/`transfer`/`balanceOf`/
  `allowance`) + EIP-3009. Token-level pause/blacklist is **not** visible to
  the views — a paused/blacklisted token still previews ok and reverts at
  the token call.

Deploy script (`contracts/script/Deploy.s.sol`): validates `TOKEN` (must have
code) and `DAILY_CAP` (non-zero) before broadcast, and validates a reused
registry (code + `owner() == deployer` + `registeredCount()` probe) before
deploying AgentPay against it. Env overrides: `TOKEN`, `REGISTRY`,
`DAILY_CAP`.

## Agent (`agent/`)

### Intent parser (`parse.ts`)

Pipeline: **injection guard → LLM → deterministic regex fallback.**

- The guard runs **before** any LLM call. `normalizeForGuard` folds input
  (NFKC → strip zero-width → NFD → drop combining marks → NFC, homoglyph
  fold, leetspeak fold), then `INJECTION_RULES` rejects instruction-like
  input as `injection-suspect`. It is a regex guard, not a security
  boundary — it can always be outrun by a new variant; the durable defences
  are the LLM prompt instruction, LLM cross-validation, and the downstream
  registry/cap/contract/human gates.
- `malformedAmountReason()` **rejects** malformed amounts as
  `invalid-amount` — never truncates or re-interprets them. `1 000`, `.5`,
  `-250`, `250.50.25`, a second decimal point, a dangling `.`, and a number
  glued to letters are all rejected; `INV-` refs are stripped before
  extraction so an invoice number can never become the amount.
- The LLM (Packet, then Coarena free tier; direct fetch with
  `PACKET_API_KEY` / `COARENA_API_KEY`, connector helper scripts on this
  dev VM) is cross-validated by `validateLlmIntent` — any number in the
  input cannot silently become the LLM amount, and the regex result must
  agree. Without an LLM the regex fallback answers; the route never fails
  just because the LLM is down.
- `parsePaymentSync` is the pure deterministic path; `parsePayment` adds the
  LLM layer.

### Quote builder (`quote.ts`)

- `buildQuoteFromText(input, payer)` → `buildQuote(intent, payer)`. A real
  payer is **required** in every mode: without one there is no remaining-cap
  figure and no executable order, so the quote is refused.
- `buildOrderId(payer, invoiceRef, payeeName, amountBase)` =
  `keccak256(abi.encode(payer, invoiceRef, payeeName lower-cased/trimmed,
  amount))`. The payee is always a hash input, so the same invoice to two
  payees produces different orderIds. Deterministic (no random salt) so
  duplicate detection still works.
- `computeIntentHash(payer, orderId, payeeAddress, amountBase)` — the
  payee is the **resolved on-chain address**, not the name.
- `verifyPaymentReceipt(quote, event)` compares all five
  `PaymentExecuted` fields (orderId, payer, payee, amount, recomputed
  intentHash) plus the quote's intentHash. A malformed event fails closed
  (`{ ok: false }`), never throws. A quote whose verdict is not `"ok"`
  carries `orderId`/`intentHash` null, so a blocked quote can never be
  executed from its own fields.
- **On-chain mode** (addresses in env): `checkPayment()` is called first —
  its reason is the verdict. Registry + cap figures are read live for the
  card. The quote is **advisory**: the contract re-checks everything at
  execution time.
- **Demo mode** (no addresses in env): labelled offline fallback against
  `seed.ts` (Acme Supplies `0x1111…1111`, Globex Corp `0x2222…2222`;
  INV-104 250 tUSD8, INV-105 120 tUSD8; demo cap 1000). Quotes carry
  `source: "seed-demo"`; parse failures carry `source: "no-read"` and
  `capRemaining: "?"` in every mode.
- Chain-id verification (`getVerifiedPublicClient`, 10 s timeout) runs
  before any contract read; a mismatch or unreachable RPC becomes a
  parse-failed quote, never a payment.

### Configuration (`config.ts`)

Chain facts (Aevum Testnet 44005, RPC, explorer, tUSD8 address/decimals)
plus the deployed addresses from env (`NEXT_PUBLIC_PAYEE_REGISTRY_ADDRESS`,
`NEXT_PUBLIC_AGENT_PAY_ADDRESS`). The values in the file header are a
reference, not the source — a redeploy only needs an env change.
`eth_getLogs` is capped at 1,000 blocks per query; audit-log reads chunk
accordingly.

## App (`app/` — Next.js 15, React 19, plain CSS)

### Chat + approval (`app/src/app/page.tsx`, `components/ApprovalCard.tsx`)

- Chat-first UI: the user types an instruction, the quote renders as an
  approval card (hero amount, verification checklist from the real quote
  verdict, invoice, payee + explorer link, registry status, daily cap and
  remaining, fee row, order ID, intent hash). The wallet card can generate
  a fresh throwaway test wallet in-tab; the key lives only in component
  state, is never sent to the server, and is cleared on disconnect.
- `approve()` uses a synchronous per-orderId lock before any await, so a
  double-click cannot double-submit. The approval state machine covers
  idle, processing, awaiting_wallet, awaiting_chain, success, failed,
  cancelled, delayed, simulated, rejected (with a 5-second Undo) and
  rejected_final. A delayed tx keeps its lock until `checkStatus()` learns
  the outcome from the chain; `unlockQuote()` re-checks `isPaid(payer,
  orderId)` then `checkPayment` before releasing it.
- Receipt verification (`verifyReceiptLogs`) runs on **all four** paths —
  standard, gasless, `checkStatus`, `unlockQuote` — and compares the
  `PaymentExecuted` log against the approved quote (orderId, payer, payee,
  amount, intentHash). A receipt that does not match is never shown as a
  successful payment.
- The audit timeline (`components/AuditTimeline.tsx`) reads
  `/api/audit` and shows `PaymentExecuted` / `PayeeRegistered` /
  `PayeeRevoked` events with explorer links and the scanned block range.

### API routes (`app/src/app/api/`)

| Route | Job |
|---|---|
| `POST /api/parse` | Injection guard → LLM → regex fallback. Never fails because the LLM is down. |
| `POST /api/quote` | `buildQuoteFromText` → quote card object. Validates payer format; agent throws become JSON 502, never a bare 500. |
| `POST /api/relay` | Gasless EIP-3009 submission (see below). |
| `GET /api/audit` | Chunked `eth_getLogs` (≤1,000 blocks/query, ≤10,000-block range, bounded parallelism). Failed chunks are reported in `failedRanges` with `partial: true` instead of aborting the response. Default scan starts at `NEXT_PUBLIC_DEPLOY_BLOCK`. |

### Gasless relay (`/api/relay`)

The payer signs `ReceiveWithAuthorization` in-tab (`app/src/lib/chain.ts`):
domain `{ name: "tUSD8" (read live), version: "2", chainId: 44005,
verifyingContract: tUSD8 }`, `to` = AgentPay, nonce =
`authorizationNonce(orderId, payeeAddress)`, `validAfter = now − 60`
(**strictly** in the past — the deployed tUSD8 reverts when `validAfter ==
block.timestamp`), `validBefore = now + 3600`.

Before spending relayer gas the route checks, in order: field formats
(before any `BigInt()` conversion) → rate limits (60/min global; 5/min per
IP **only when `TRUST_PROXY` is set**; 1 in-flight per orderId; checked
before any chain call) → relayer key configured, well-formed, and not a
well-known anvil test key → window length ≤ ~1 hour → `checkPayment` must
pass → `checkAuthorization` must pass (its reason surfaced **verbatim**) →
server-side ecrecover against the resolved payee's nonce → `simulateContract`
with the exact args → broadcast and wait for the receipt.

The relayer key comes from `RELAYER_PRIVATE_KEY` env only (test-only, never
committed, never logged). Without it the route answers **501** and the UI
reports gasless as not configured — the standard approve+pay path is the
working path until then. **Live gasless end-to-end is not yet verified**
(see `docs/SECURITY.md`).

## Data flow

```
chat box → POST /api/quote (parse → resolve payee → checkPayment)
        → approval card (human confirms; per-orderId lock)
        → execute: standard approve+pay, or gasless EIP-3009 via /api/relay
        → receipt: PaymentExecuted event → verifyReceiptLogs → audit timeline
```

On-chain: money movement, payee registry, cap enforcement, audit events.
Off-chain: LLM parsing, quote UI, relayer (gas payer with order-bound
nonce). Nothing off-chain can move money except a user-signed
authorization, and the contract re-checks every quote at execution time.

## Tests

```bash
cd contracts && forge test -j 1   # 82/82 (72 unit + 10 fork vs live testnet)
cd ../agent && npx tsx test-parse.ts   # 243/243 parse + guard checks
cd ../app && npx tsc --noEmit && npm run build
```

Use `forge test -j 1`: the default parallel run is flaky on the deploy
tests (`vm.setEnv` writes shared process env while forge runs test functions
in parallel). Live testnet checks (1 success pay + over-cap block +
unknown-payee block) are in `testnet-test.sh` — they run against the
deployed contracts and need a funded test wallet.
