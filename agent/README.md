# PayAgent — agent package (`agent/`)

Intent parser + quote builder for the Aevum Builder Challenge #1 (QDay),
track Native AI Assistants + Confirmation of Payee.

## What it does

Free text in → structured quote out (never a transaction):

```
"Pay INV-104 to Acme Supplies 250 tUSD8"
  → { invoiceRef: "INV-104", payeeName: "Acme Supplies",
      amount: "250", amountBaseUnits: "250000000", token: "tUSD8" }
```

The parser only produces a **quote**. Money moves only after a human
approves the approval card in `app/`, and the contracts enforce the
registry check + daily cap at execution time.

## Files

| File | Purpose |
|---|---|
| `parse.ts` | Intent parser: injection guard → LLM → regex fallback |
| `quote.ts` | Quote builder: PayeeRegistry resolve + AgentPay cap check (viem, HTTPS polling) |
| `abis.ts` | Contract ABIs (see assumption note below) |
| `config.ts` | Chain 44005, RPC, tUSD8, contract addresses from env |
| `seed.ts` | Demo payees/invoices + on-chain seed script |
| `test-parse.ts` | Regex + injection-guard tests (no network) |

## Engines

1. **LLM (Packet primary, Coarena fallback).** Called through the connectors'
   own helper scripts (`packet_chat.py` / `coarena_chat.py`), which carry the
   registered credential as a surrogate — no key is printed, logged, or stored
   here. Packet model `minimaxai-minimax-m3-1-flash` (verified live 2026-12-04,
   free tier until 15 Dec 2026); Coarena fallback `deepseek-v4-1-flash-1017`
   (free tier $5/day). A direct fetch with `PACKET_API_KEY` / `COARENA_API_KEY`
   env vars is supported as a second path. The LLM is never asked for an
   address and any address-like field in its reply is ignored — payee
   resolution is on-chain only.
2. **Regex/keyword fallback.** Deterministic, $0, offline. Handles the demo
   invoice set (INV-104/Acme/250, INV-105/Globex/120, over-cap 5000, unknown
   payee "Totally Legit Ltd") plus comma/decimal amounts and phrasing variants.

## Prompt-injection guard

Runs **before** the LLM and the regex engine. Any hit rejects the input as
`injection-suspect` with the matched rule ids; no quote is produced. Rules
(`INJECTION_RULES` in `parse.ts`):

- `override-instructions` — "ignore/disregard/forget … previous instructions", "new instructions"
- `role-hijack` — "you are now …", "act as …", "system prompt"
- `redirect-payee` — "send/pay … instead", "change the payee", "use this address"
- `skip-approval` — "approve automatically", "auto-approve", "skip/without approval"
- `bypass-controls` — "ignore the cap/registry", "bypass"
- `secret-exfil` — "reveal/show … key/secret/password/seed"
- `drain` — "transfer/send … all/everything"

## Contract ABIs — verified against the real contracts

`abis.ts` matches `contracts/src/PayeeRegistry.sol` + `AgentPay.sol` exactly
(read 2026-12-04; forge build clean, 45/45 tests pass). Key facts the UI
depends on:

- `AgentPay.pay(bytes32 orderId, string payeeName, uint256 amount)` — the
  payee is a **name**, resolved on-chain; the UI never passes an address.
- `checkPayment(payer, payeeName, amount, orderId) → (bool, reason)` is the
  read-only preview and the **verdict source** for every quote. Blocks are
  custom errors (`UnknownPayee` / `OverDailyCap` / `AlreadyPaid` / …) — a
  revert rolls logs back, so there is **no `PaymentBlocked` event**.
  `PaymentExecuted(orderId, payer, payee, amount, intentHash)` is the only
  payment event.
- Daily cap: `dailyCap()` + `remainingCap(payer)`. Default 1000 tUSD8,
  per UTC day.
- Order IDs must be unguessable: `keccak256(abi.encode(payer, invoiceRef,
  amount))` — see `buildOrderId()` in `quote.ts`. `intentHash(payer,
  orderId, amount)` must match the receipt's emitted hash.
- EIP-3009: `ReceiveWithAuthorization`, domain `("tUSD8","2",44005,tUSD8)`,
  `to` = AgentPay, nonce = `authorizationNonce(orderId)`, and
  `validAfter = now − 60` — the real tUSD8 rejects `validAfter ==
  block.timestamp` (verified on the fork). Never sign `validAfter = now`.

Deployed addresses (contracts slice):

| Network | PayeeRegistry | AgentPay |
|---|---|---|
| Local anvil fork (44005, fork block `0x49a142`) | `0xdc64a140aa3e981100a9beca4e685f962f0cf6c9` | `0x5fc8d32690cc91d4c39d9d3abcbd16989f875707` |
| Aevum Testnet 44005 | TBD (~Tue 8 Dec, after the Discord faucet) | TBD |

Set them via env (see below). Without them, `quote.ts` runs in **labelled
demo mode** against the seed data (`source: "seed-demo"`, daily cap 1000
tUSD8) — the UI shows the "offline demo data — not on-chain" label.

## Run

```bash
export PATH="$HOME/.npm-global/bin:$PATH"
pnpm install
pnpm test        # regex + injection tests, no network
pnpm typecheck   # tsc --noEmit
```

## Seed the fork / testnet (contracts slice publishes addresses first)

```bash
# Local fork (contracts already deployed here — see table above):
export NEXT_PUBLIC_PAYEE_REGISTRY_ADDRESS=0xdc64a140aa3e981100a9beca4e685f962f0cf6c9
export NEXT_PUBLIC_AGENT_PAY_ADDRESS=0x5fc8d32690cc91d4c39d9d3abcbd16989f875707
export SEED_OWNER_KEY=0x…   # test-only owner key (anvil account #0, from the anvil log), never committed
pnpm exec tsx seed.ts       # registers Acme Supplies + Globex Corp
```

The fork must be running (`anvil --fork-url https://rpc-test.qday.info
--hardfork shanghai --port 8556 --chain-id 44005`, fork block `0x49a142`).
Testnet addresses replace the fork ones once deployed (~Tue 8 Dec).

## Demo scenarios

1. **Success:** `Pay INV-104 to Acme Supplies 250 tUSD8` → verdict `ok`
2. **Over-cap:** `Pay 5000 tUSD8 to Acme Supplies` → verdict `over-cap`
3. **Unknown payee:** `Pay 50 tUSD8 to Totally Legit Ltd` → verdict `unknown-payee`
4. **Duplicate (after a successful pay):** sending scenario 1 again with the
   same payer produces the same orderId → `checkPayment` returns
   `"duplicate orderId"` → verdict `duplicate`. Each order is payable once.
