# PayAgent — an AI payment assistant with a human in the loop

**Aevum Builder Challenge #1 (QDay) — track: Native AI Assistants (+ Confirmation of Payee as the verification layer)**

A small-business owner types a natural-language instruction — *"Pay INV-104 to Acme Supplies, 250 tUSD8"* — and PayAgent parses it into a structured quote, verifies the payee against an **on-chain registry**, checks it against an **on-chain daily spend cap**, and only moves money after **one explicit human approval**. Gasless execution via EIP-3009 + relayer. Every step lands in an **on-chain audit log** with explorer links. Rejection paths (unknown payee, over-cap, duplicate order) are demoed, not hidden.

> The agent never holds keys and never auto-sends. It drafts a quote; a human approves it; the contract enforces the rest.

## Demo (3 scenarios, ~3 min)

1. **Success** — *"Pay INV-104 to Acme Supplies 250 tUSD8"* → quote card (payee ✅ registered, address, amount, cap remaining) → Approve → sign once → tx hash + explorer link + `Paid` receipt.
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
| `starter-kit/` | Local reference copy of the Aevum Starter Kit (MIT, PQA Labs) — **not part of the submission**; see NOTICE.md |

## Deployed addresses (Aevum Testnet 44005)

| Contract | Address |
|---|---|
| tUSD8 (official) | `0x456569838f1d43009A91ebA4263147Afd7233483` |
| PayeeRegistry | TBD — deploy Tue 8 Dec 2026 (after Discord faucet claim) |
| AgentPay | TBD — deploy Tue 8 Dec 2026 |

Explorer: https://explorer-test.qday.info

## Quickstart (local fork)

```bash
# 0. Tools: Foundry, Node 22+, pnpm. Export the toolchain PATH if needed:
#    export PATH="$HOME/.local/bin:$HOME/.foundry/bin:$HOME/.npm-global/bin:$PATH"

# 1. Contracts: build + test on a local fork of Aevum testnet
anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --port 8556 --chain-id 44005 &
cd contracts && forge build && forge test

# 2. Agent + app
cd agent && pnpm install && pnpm test        # 48 parse tests (incl. injection guard)
cd ../app && pnpm install && pnpm build && pnpm start
```

Demo seed data: payees Acme Supplies + Globex Corp, invoices INV-104 (250 tUSD8)
and INV-105 (120 tUSD8) — see `agent/src/seed.ts` (seed data is fork-only).

## Security model (summary)

- Human approval is mandatory; the agent drafts quotes, never transactions.
- Payee must be registered on-chain; unregistered payees are blocked.
- Daily spend cap enforced **in the contract**, not just the UI; resets at UTC midnight.
- Each `orderId` payable once; `orderId = keccak256(payer, invoiceRef, amount)` (unguessable).
- Gasless authorizations: EIP-3009 `ReceiveWithAuthorization`, nonce bound to the
  order, `validAfter` strictly in the past, 1-hour window; relayer verifies price +
  order state, simulates first, and refuses anvil keys on real networks.
- Prompt-injection guard: instruction-like input is rejected before any LLM/regex
  work (7 rule families — see `agent/parse.ts`).
- Full threat model: `docs/SECURITY.md` (coming with the Dec 9 docs pass).

## Verification status (4 Dec 2026, local fork)

- Starter kit: `make check` green (11/11 unit + 3/3 fork tests), fork deploy +
  standard + gasless pay verified end-to-end. Kit commit `e87bcff`.
- Contracts: `forge build` clean, **45/45 tests pass** (11 registry + 25 unit + 9 fork
  vs real tUSD8). `evm_version = "shanghai"`.
- Agent: `tsc` clean, **48/48 parse tests pass** (incl. 7 injection inputs blocked).
  LLM verified live on the free tier (Packet, $0).
- App: `tsc` clean, production `next build` clean (212 kB first load, 4 API routes).
- Testnet deployment, docs pass, and demo video: scheduled 8–10 Dec 2026.

## Credits

Built on the [Aevum Starter Kit](https://github.com/qday-io/aevum-starter-kit)
(MIT, © 2026 PQA Labs) — see `NOTICE.md`. The kit's `Checkout.sol` EIP-3009
pattern is the reference for the gasless path; `PayeeRegistry` and `AgentPay`
are original code written for this challenge.

## License

MIT — see `LICENSE`.
