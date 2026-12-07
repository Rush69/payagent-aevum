# PayAgent — Security

This is the security model and audit history of a hackathon submission, not
a bounty programme. There is no bug bounty for this project. If you find an
issue, please open a GitHub Issue on
https://github.com/Rush69/payagent-aevum with a reproduction — the more
concrete (failing test, transaction, exact input), the better.

**No claim of "bug-free" is made here.** Two self-audit rounds found real
defects, two fix rounds addressed them, and the residuals below are stated
plainly. Testnet tokens only; do not point this at mainnet funds.

## Trust model — what each layer guarantees

| Layer | Guarantees | Does NOT guarantee |
|---|---|---|
| AgentPay contract | Payee registered; amount within the payer's remaining daily cap; each `(payer, orderId)` payable once; funds move only to the registered payee, only via the payer's own approval or EIP-3009 signature | Anything about the token itself (pause/blacklist invisible to views); that the payee *name* is the business the user meant (registry is name → address, owner-managed) |
| PayeeRegistry | Name resolves to exactly the address the owner registered; unregistered names resolve to "not registered", never revert | That the owner registered the *right* address — owner key compromise re-points payees (see M3) |
| Agent (parser + quote) | Malformed amounts are rejected, never reinterpreted; instruction-like input is flagged before any LLM call; the quote is advisory and the contract re-checks it | That the LLM understood the intent (regex fallback + LLM cross-validation reduce, not eliminate, mis-parse); that the injection guard catches every variant (it is regex, not a boundary) |
| Human approval | Every payment needs one explicit approval in the UI; the card shows the verified quote (payee, address, amount, cap) before anything is signed | That the human read the card |
| Relayer | Verifies the signature server-side, simulates before broadcast, rate-limits, refuses anvil keys | That a simulated tx cannot revert at inclusion (state can change between simulation and broadcast — the contract re-checks) |

The load-bearing facts: the contract re-checks every quote, human approval
gates every payment, the contract never holds funds, and the relayer key
alone cannot move funds (it can only submit authorizations the payer
already signed).

## Audit history (self-audits, 7 Dec 2026)

All four reports are local working files (`audit-2026-12-07/` in the
development workspace). They are **not** in this repo — they are available
on request — so a fresh reviewer reads the code, not our verdicts.

| Round | Result |
|---|---|
| Audit 1 (coordinator + 3 slices: contracts / agent / app+relayer) | **0 Critical · 2 High · 10 Medium · 12 Low · 6 Info — 30 items.** No fund-loss path. Real problems: two parser defects (both High), an orderId/payee binding gap running through all three layers (M1/M2/M4 — one root cause, three triggers), an unhardened relay endpoint, several UI state-machine edges. |
| Fix round 1 | **30/30 addressed: 29 FIXED in code, 1 DOCUMENTED** (M3 multisig residual — code mitigations done, full multisig out of scope). Verified: parse tests 140/140, forge unit tests 59/59. |
| Re-audit (from scratch, same method) | **0 Critical · 2 High · 3 Medium · 15 Low · 7 Info — 27 items.** Original 30: **20 FIXED, 8 CHANGED** (partially fixed, residuals remain). No new fund-loss path. Both new Highs are residual variants of the already-published H1/H2 classes — the exact triggers from audit 1 are closed, but the same parsing/guard weaknesses have demonstrated new variants. |
| Fix round 2 | **27/27 addressed: 26 FIXED in code, 1 DOCUMENTED** (contracts N8 — the deliberate payer-keyed trade-off, see below). Verified: `forge test -j 1` 82/82 (72 unit + 10 fork), agent 243/243, `tsc` clean, `next build` clean, coordinator spot-check harness 28/28. |
| Third-eye audit (Cemong, independent, 7 Dec 2026) | **No fund-loss. 1 Low (F-1) + 5 informational notes.** F-1: the live registry was still Dec-4 code (3,145 bytes, single-step ownership) — the 2-step ownership fix never reached the chain for the registry, because the deploy script reused it. Independently reproduced: 82/82 tests, AgentPay bytecode byte-identical to HEAD, real tUSD8 + domain separator verified live. |
| Fix F-1 (same day) | **Registry redeployed from HEAD + Acme re-registered + `setRegistry`.** New registry `0xB876f31ae4F32a335aA9053473B5433081B47f48` (block 5103771, 3,499 bytes, `pendingOwner()` live). Old registry `0x9654c33A…24D` abandoned. End-to-end re-verified with a fresh 0.1 tUSD8 pay + both block cases. |
| UX fix — token-approval step (7 Dec 2026, app-only) | **A fresh wallet could never reach Approve & pay**: round-2 `checkPayment` checks allowance, so a zero-allowance quote was blocked with no way in the UI to approve the token first. Fix (UI only, no contract change): an insufficient-allowance block now offers an **Approve tUSD8** button (token, spender, amount shown); after it confirms, the quote re-checks and the normal flow appears. The button appears ONLY for that reason — over-cap and unknown-payee stay blocked without it. Live-tested end-to-end with a fresh wallet (INV-108, 0.1 tUSD8, `isPaid` true). |

## What was verified live (current deployment, 7 Dec 2026)

- AgentPay `0xCd059bdC77A6aE9408Da9dbBa537BA0591A14651`, block 5101315,
  tx `0xa30214ae4354268b12da0c94c8023894480c61ce11e51a96e5cd2cf40f281448`
  (8,031 bytes of code on-chain, matching the compiled artifact).
- PayeeRegistry `0xB876f31ae4F32a335aA9053473B5433081B47f48`, block 5103771,
  tx `0xd0b000501fd59b54b28fa1c6a6ea9e7e2318b0acbd852586e5c1f51e5069462a`
  (3,499 bytes, matching the compiled artifact; `pendingOwner()` live).
  Acme Supplies re-registered on it (block 5103793); AgentPay pointed at
  it via `setRegistry` (block 5103801).
- 1 success pay (0.5 tUSD8 to Acme Supplies, `isPaid(payer, orderId)` true),
  1 over-cap block (reverts `OverDailyCap`), 1 unknown-payee block
  (reverts `UnknownPayee`) — all against the current deployment.
- `checkPayment` now also checks allowance + balance: before approval it
  honestly reports `"insufficient allowance"` instead of ok.
- The allowance block is recoverable in the UI: a fresh wallet's quote
  offers an **Approve tUSD8** button (token approval only); after it
  confirms, the quote re-checks to ok. Live-tested 7 Dec 2026 with a fresh
  wallet (INV-108, 0.1 tUSD8, tx
  `0x49949dad5705685a7d1496d1e70b4ad5f9e884ced745a13ceb6f9dba4f812cd0`,
  block 5106243, `isPaid` true). Over-cap and unknown-payee quotes stay
  blocked with no such button.
- The recomputed `intentHash` matches a real `PaymentExecuted` event
  exactly; the EIP-3009 domain separator was verified live against version
  `"2"`.

## Residuals and known limitations (honest list)

- **M3 — single-EOA owner.** Both contracts are owned by one test key.
  Code mitigations are in place (2-step ownership transfer with cancel,
  non-zero daily cap, registry validation on `setRegistry`), but a
  compromised owner key can still redirect future payments
  (`setRegistry` / `registerPayee`). A multisig or timelocked owner needs
  a key-management decision, not more code — it is out of scope for this
  challenge build. Do not point this at mainnet funds with a single hot key.
  Correction (F-1, found by the third-eye audit): the 2-step mitigation
  existed in code for both contracts since fix round 1, but on-chain it
  only reached AgentPay — the live registry stayed Dec-4 code until
  7 Dec 2026 ~17:24 WIB, when a fresh registry from HEAD was deployed
  and AgentPay was pointed at it. The old registry is abandoned.
- **Gasless end-to-end is NOT verified live.** The relay route is built,
  unit-tested, and curl-checked (400/422/429/501/503 envelopes), but no
  live `payWithAuthorization` has executed on testnet: no relayer key is
  configured (the route answers 501). The standard approve+pay path is the
  verified one.
- **Wallet click flows are not headless-tested.** The approval state
  machine, fee rows, and receipt checks were verified in code and by
  curling the API routes, not by driving a wallet in a browser.
- **tUSD8 implementation unverified.** The token is used through its
  proxy address; the implementation contract behind it was not verified,
  and token-level pause/blacklist is invisible to the contract views (a
  paused token previews ok and reverts at the token call).
- **N8 — payer-keyed trade-off (documented, by design).** A different
  payer CAN pay the same invoice in full from their own funds. There is no
  on-chain "one global payment per invoice" invariant; if the product ever
  wants one, it must be enforced off-chain or by a new contract.
- **Injection guard is regex, not a boundary.** New homoglyph / phrasing
  variants can always outrun it. The durable defences are the LLM prompt
  instruction, LLM cross-validation, and the downstream registry / cap /
  contract / human gates.
- **Rate limits are per-instance.** The relay's in-memory maps do not
  survive horizontal scaling; a multi-instance deployment needs shared
  storage.
- **Correction to audit 1.** Its claim that cap-accounting overflow is
  "impossible" was **wrong**: `spent + amount` panics `0x11` when the
  payer already spent today and the amount is huge. Fixed in round 2 with
  a saturated remaining-cap comparison (contracts N4), and the claim is
  corrected in the code comment at `AgentPay.sol` — do not repeat the old
  claim.

## Out of scope (by design)

- No withdraw/sweep function exists — deliberately. If funds are ever
  stranded (e.g. a payee that is the contract itself), they cannot be
  recovered by the owner; `InvalidPayee` prevents that case at payment
  time instead.
- The demo seed data (Acme Supplies / Globex Corp) is fork/demo only and
  is never a substitute for the on-chain registry in live mode.
- Demo mode (no addresses in env) is a labelled offline fallback, not a
  deployment state.
