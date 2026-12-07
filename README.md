# PayAgent — an AI payment assistant with a human in the loop

**Aevum Builder Challenge #1 (QDay) — track: Native AI Assistants (+ Confirmation of Payee as the verification layer)**

A small-business owner types a natural-language instruction — *"Pay INV-104 to Acme Supplies, 250 tUSD8"* — and PayAgent parses it into a structured quote, verifies the payee against an **on-chain registry**, checks it against an **on-chain daily spend cap**, and only moves money after **one explicit human approval**. Gasless execution via EIP-3009 + relayer. Every step lands in an **on-chain audit log** with explorer links. Rejection paths (unknown payee, over-cap, duplicate order) are demoed, not hidden.

> The agent never holds keys and never auto-sends. It drafts a quote; a human approves it; the contract enforces the rest.

## Demo (3 scenarios, ~3 min)

1. **Success** — *"Pay INV-104 to Acme Supplies 250 tUSD8"* → quote card (payee ✅ registered, address, amount, cap remaining) → Approve → sign once → tx hash + explorer link + `Paid` receipt. A fresh wallet's first quote is blocked for insufficient allowance — the card offers an **Approve tUSD8** button (token, spender, amount shown); after it confirms, the quote re-checks and the normal Approve appears.
2. **Blocked: over-cap** — *"Pay 5,000 tUSD8 to Acme Supplies"* → agent refuses with the cap reason, nothing on-chain.
3. **Blocked: unknown payee** — *"Pay 50 tUSD8 to Totally Legit Ltd"* → ⚠️ unregistered payee, blocked (no "pay unverified" path in the demo).

## How it works

```
chat box → intent parser (free LLM, regex fallback)
        → quote builder (PayeeRegistry.resolvePayee + AgentPay.checkPayment)
        → approval card (human confirms)
        → execute: standard approve+pay, or gasless EIP-3009 via relayer
        → receipt: PaymentExecuted event + explorer link + audit timeline
```

On-chain (Aevum Testnet, chain 44005, test tokens only): money movement, payee
registry, cap enforcement, audit events. Off-chain: LLM parsing, quote UI,
relayer (gas payer with order-bound nonce, 1-hour signature window, daily cap),
receipt polling. Nothing off-chain can move money except a user-signed authorization.

## Repo layout

| Path | What it is |
|---|---|
| `contracts/` | Foundry project: `PayeeRegistry.sol`, `AgentPay.sol`, tests, deploy script |
| `agent/` | TypeScript intent parser + quote builder (`@payagent/agent`) |
| `app/` | Next.js 15 chat UI: approval card, receipt view, audit timeline, `/api/*` routes |
| `docs/` | `ARCHITECTURE.md`, `SECURITY.md` (threat model + audit history), `JUDGING.md` (how to evaluate) |

## Deployed addresses (Aevum Testnet 44005)

| Contract | Address | Deploy block |
|---|---|---|
| tUSD8 (official) | `0x456569838f1d43009A91ebA4263147Afd7233483` | — |
| PayeeRegistry (**current**) | `0xB876f31ae4F32a335aA9053473B5433081B47f48` | 5103771 |
| AgentPay (**current**) | `0xCd059bdC77A6aE9408Da9dbBa537BA0591A14651` | 5101315 |

Superseded AgentPay deployments (do not use): `0x16248CFB…692a` (block
5097732) and `0x6950eCEF…59b5` (block 5085389). Superseded PayeeRegistry
(do not use): `0x9654c33A…24D` (block 5085389, Dec-4 code without 2-step
ownership — replaced 7 Dec 2026 after third-eye audit finding F-1, see
`docs/SECURITY.md`). Owner:
`0xB20a5aa22128856B11c97e406F2F6e9C703Cc9fe`. Daily cap: 1000 tUSD8 per
payer.

Explorer: https://explorer-test.qday.info

## Quickstart (local fork)

```bash
# 0. Tools: Foundry, Node 22+, pnpm. Export the toolchain PATH if needed:
#    export PATH="$HOME/.local/bin:$HOME/.foundry/bin:$HOME/.npm-global/bin:$PATH"

# 1. Contracts: build + test on a local fork of Aevum testnet
anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --port 8556 --chain-id 44005 &
cd contracts && forge build && forge test -j 1   # deterministic; default parallel run is flaky on deploy tests (vm.setEnv race)

# 2. Agent + app
cd agent && pnpm install && pnpm test        # 243 parse tests (incl. injection guard)
cd ../app && pnpm install && pnpm build && pnpm start
```

Demo seed data: payees Acme Supplies + Globex Corp, invoices INV-104 (250 tUSD8)
and INV-105 (120 tUSD8) — see `agent/seed.ts` (seed data is fork-only).

## Security model (summary)

- Human approval is mandatory; the agent drafts quotes, never transactions.
- Payee must be registered on-chain; unregistered payees are blocked.
- Daily spend cap enforced **in the contract**, not just the UI; resets at UTC midnight.
- Each `orderId` payable once per payer; `orderId = keccak256(payer, invoiceRef, payeeName, amount)` — deterministic, and safe because payments are keyed by `(payer, orderId)` (a different payer can pay the same invoice; there is no global one-payment-per-invoice invariant on-chain — see `docs/SECURITY.md`, N8).
- Gasless authorizations: EIP-3009 `ReceiveWithAuthorization`, nonce bound to the
  order *and* the resolved payee address, `validAfter` strictly in the past, 1-hour window; relayer verifies price +
  order state, simulates first, and refuses anvil keys on real networks.
- Prompt-injection guard: instruction-like input is rejected before any LLM/regex
  work (see `agent/parse.ts`).
- Full threat model + audit history: `docs/SECURITY.md`. Architecture:
  `docs/ARCHITECTURE.md`. How to evaluate: `docs/JUDGING.md`.

## Verification status (7 Dec 2026, live testnet)

- Contracts: `forge build` clean, **`forge test -j 1` 82/82 pass** (72 unit + 10 fork
  vs real tUSD8). `evm_version = "shanghai"`. Two self-audit rounds + two fix
  rounds: audit 1 found 30 items (0 Critical), re-audit found 27 (0 Critical),
  all addressed (see `docs/SECURITY.md`).
- Agent: `tsc` clean, **243/243 parse tests pass** (incl. injection-guard
  bypasses blocked). LLM verified live on the free tier (Packet, $0).
- App: `tsc` clean, production `next build` clean (4 API routes).
- Testnet deployment: AgentPay `0xCd059bdC…4651` live at block 5101315;
  1 success pay + over-cap block + unknown-payee block executed live
  against it on 7 Dec 2026. Live gasless end-to-end is **not** yet verified
  (no relayer key configured — the route answers 501); demo video: scheduled
  10 Dec 2026; submission closes 11 Dec 2026 15:00 WIB.

## Credits

Built on the [Aevum Starter Kit](https://github.com/qday-io/aevum-starter-kit)
(MIT, © 2026 PQA Labs) — see `NOTICE.md`. The kit's `Checkout.sol` EIP-3009
pattern is the reference for the gasless path; `PayeeRegistry` and `AgentPay`
are original code written for this challenge.

## License

MIT — see `LICENSE`.
