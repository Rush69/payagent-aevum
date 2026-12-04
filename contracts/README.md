# PayAgent — Contracts

On-chain part of **PayAgent** (Aevum Builder Challenge #1, QDay): a
human-in-the-loop AI payment assistant with Confirmation of Payee fused in
as its verification layer. Track: Native AI Assistants (+ Confirmation of
Payee). Chain: **Aevum Testnet 44005 (Shanghai EVM only)**.

Two small contracts (~330 lines incl. NatSpec), no external dependencies,
Solidity 0.8.20, `evm_version = "shanghai"` (Cancun opcodes revert on Aevum).

## Contracts

| Contract | Purpose |
|---|---|
| `src/PayeeRegistry.sol` | Owner-managed name → address mapping. `registerPayee(name, addr)`, `revokePayee(name)`, `resolvePayee(name) → (address, bool)`, `registeredNames()` for the UI list. Names stored as strings, keyed by `keccak256(name)`. Re-registering updates the address. |
| `src/AgentPay.sol` | Payments in tUSD8. `pay(orderId, payeeName, amount)` (standard approve + `transferFrom`) and `payWithAuthorization(...)` (gasless EIP-3009, relayer submits). Built on the starter kit's `Checkout.sol` pattern (MIT). |

### Rules enforced on-chain (every payment)

1. **Payee must be registered** in `PayeeRegistry`, else `UnknownPayee`.
2. **Daily cap** per payer (default **1000 tUSD8 = 1000e6**, owner-settable via
   `setDailyCap`), else `OverDailyCap`. Cap accounting is per UTC day
   (`block.timestamp / 1 days`) and resets at midnight UTC.
3. **Each `orderId` payable exactly once**, else `AlreadyPaid`.
4. Gasless path additionally: EIP-3009 window valid (`AuthorizationExpired` /
   `AuthorizationNotYetValid`), nonce bound to the order
   (`authorizationNonce(orderId) = keccak256(abi.encode(address(this), orderId))`).
5. Owner can `pause`/`unpause`, swap the registry, set the cap, transfer
   ownership. **No withdraw/sweep function exists**: the owner cannot move
   user funds. Funds move only via the payer's own `transferFrom` approval
   or the payer's own EIP-3009 signature, and only to the registered payee.
   The contract never holds funds across calls. Reentrancy guard on both
   pay paths; payment + cap recorded *before* any token call.

### Rejection paths — read this before building the UI

A reverted call cannot emit an event (the revert rolls logs back), so
blocks are signalled by **custom errors**, and the demo should call the
read-only preview first:

```solidity
checkPayment(payer, payeeName, amount, orderId)
    returns (bool ok, string memory reason)
// reason: "" | "unknown payee" | "over daily cap" | "duplicate orderId"
//         | "zero amount" | "paused"
```

| Situation | Custom error | `checkPayment` reason |
|---|---|---|
| Unknown payee | `UnknownPayee(string name)` | `unknown payee` |
| Over daily cap | `OverDailyCap(payer, attempted, remaining)` | `over daily cap` |
| Duplicate orderId | `AlreadyPaid(bytes32 orderId)` | `duplicate orderId` |
| Zero amount | `ZeroAmount()` | `zero amount` |
| Paused | `ContractPaused()` | `paused` |
| Expired auth | `AuthorizationExpired(validBefore, now)` | — (gasless only) |
| Not-yet-valid auth | `AuthorizationNotYetValid(validAfter, now)` | — (gasless only) |

`PaymentExecuted(orderId, payer, payee, amount, intentHash)` is the audit
record for every successful payment.

### `intentHash` — the UI must use this exact encoding

```solidity
intentHash(payer, orderId, amount) = keccak256(abi.encode(payer, orderId, amount))
```

`abi.encode`, **not** `encodePacked`. Order IDs must be unguessable: build
them as `keccak256(abi.encode(payer, invoiceRef, amount))` or a random
`bytes32` — never sequential IDs, or anyone could front-run and mark an
order paid. The emitted `intentHash` lets the UI prove the executed payment
matches the approved quote; a tampered amount changes the hash.

### EIP-3009 signing recipe (agent / relayer slice)

tUSD8 domain (verified live against the real contract, see below):

- name `"tUSD8"`, version `"2"`, chainId `44005`,
  verifyingContract `0x456569838f1d43009A91ebA4263147Afd7233483`
- type: `ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)`
- `to` = the `AgentPay` address; `nonce` = `agentPay.authorizationNonce(orderId)`
- **Window quirk (verified on the fork 2026-12-04): the deployed tUSD8
  (FiatTokenV2 implementation behind a proxy) rejects
  `validAfter == block.timestamp` — it requires `validAfter` STRICTLY in
  the past.** Sign with `validAfter = now - 60`, `validBefore = now + 3600`.
  `AgentPay` enforces the same strict check and reverts
  `AuthorizationNotYetValid` at the boundary instead of letting the token
  revert mid-call. Signing `validAfter = now` will fail — do not do it.

## Verified live facts (2026-12-04, local anvil fork of Aevum testnet)

- RPC `https://rpc-test.qday.info`, chainId `0xabe5` (44005), fork block
  `0x49a142`, timestamp `1796356584` (2026-12-04 03:56:24 UTC).
- tUSD8 `0x456569838f1d43009A91ebA4263147Afd7233483`: name/symbol `tUSD8`,
  6 decimals, totalSupply `3,227,400,000,000`, **proxy** delegating to
  implementation `0xD6bE708F41b07b2F4A7B48889b8e16626e317597`.
  `DOMAIN_SEPARATOR`
  `0x7838e6c46f8f9874236c9747d9896552a03d22c7c3e701b198879de2cb658022`
  == `EIP712Domain("tUSD8","2",44005,token)` (recomputed with `cast`).
  `eip712Domain()` does **not** exist on this token (reverts); use
  `DOMAIN_SEPARATOR()` directly. `owner`/`pauser`
  `0x94ef5dB164e7BBf4149e298c5588C035Ea8E9C05`, `masterMinter`
  `0x4d4b7031D35B74215bebe33F6AF6e682Ea99d0b1`, `version()` `"2"`.
- Fork-test funding uses forge's `deal` cheatcode (writes the payer's
  tUSD8 balance in fork storage — no faucet, no real funds). For manual
  `cast` work on the fork, impersonate the top holder
  `0x94ef5dB164e7BBf4149e298c5588C035Ea8E9C05` (~1,098,809 tUSD8) via
  `cast rpc anvil_impersonateAccount`.

## Build / test

```bash
export PATH="$HOME/.local/bin:$HOME/.foundry/bin:$PATH"
forge build
forge test                                   # all tests (needs the fork for AgentPayForkTest)
forge test --match-contract 'PayeeRegistryTest|AgentPayTest'   # unit tests only, no fork
forge test --match-contract AgentPayForkTest  # fork tests only, real tUSD8
```

Start the fork first (port **8556** — the kit slice's anvil uses 8555):

```bash
anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --port 8556 --chain-id 44005
```

`forge test` results 2026-12-04: **45 passed, 0 failed** — 11 PayeeRegistry,
25 AgentPay unit (mock token), 9 AgentPay fork (real tUSD8). Fork tests
cover: pay success, unknown-payee / over-cap / duplicate reverts,
`payWithAuthorization` success + replay + expired, cap reset daily.
Unit tests additionally cover: pause, `setDailyCap`, `setRegistry`,
`checkPayment` reasons, nonce-bound-to-orderId, `validAfter == now`
boundary, UTC-midnight cap reset. The mock (`test/MockTUSD8.sol`) mirrors
the real token's strict `validAfter < block.timestamp` rule.

Anvil test-account keys: **take them from the anvil log output, and verify
with `cast wallet address --private-key <key>`** — keys remembered from
memory were wrong by a nibble in this run. Never use these keys anywhere
except a local fork.

## Deploy

```bash
# Local fork (anvil account #0 key from the anvil log, test key only):
anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --port 8556 --chain-id 44005
export PRIVATE_KEY=<anvil-acct-0-key-from-log>
forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8556 --broadcast --legacy
# Optional: TOKEN=<addr> REGISTRY=<addr> DAILY_CAP=<base-units>
```

### Deployed addresses

| Network | PayeeRegistry | AgentPay | Notes |
|---|---|---|---|
| Local anvil fork (44005, fork block `0x49a142`) | `0xdc64a140aa3e981100a9beca4e685f962f0cf6c9` | `0x5fc8d32690cc91d4c39d9d3abcbd16989f875707` | Deploy txs `0xaab44fc8…` / `0xa1997c40…`; live `pay` verified: tx `0x1302dfed…`, 250 tUSD8 to payee, `isPaid` true, cap 750e6 remaining; duplicate `pay` reverts `AlreadyPaid`. |
| **Aevum Testnet 44005** | *TBD* | *TBD* | **Not deployed yet.** Needs Rico's fresh test-only wallet + Discord faucet tokens (1 tQDAY + 5 tUSD8, one-shot, ~Tue 8 Dec). No faucet claimed, no testnet tx sent. |

Testnet deploy (once the faucet tokens arrive — Rico's job, fresh test
wallet only, never a main wallet):

```bash
export PRIVATE_KEY=<fresh-test-wallet-key>   # never commit, never paste in chat
forge script script/Deploy.s.sol --rpc-url https://rpc-test.qday.info --broadcast --legacy
```

Then register the demo payees (e.g. `Acme Supplies`, `Beta Corp`) from the
deployer account and record the addresses + tx hashes here.

## Files

- `foundry.toml` — solc 0.8.20, `evm_version = "shanghai"`, RPC endpoints
  `aevum_fork` (`http://127.0.0.1:8556`) / `aevum_testnet`.
- `src/PayeeRegistry.sol`, `src/AgentPay.sol`
- `test/PayeeRegistry.t.sol`, `test/AgentPay.t.sol`,
  `test/AgentPayFork.t.sol`, `test/MockTUSD8.sol` (test-only mock)
- `script/Deploy.s.sol`
- `lib/forge-std` (v1.17.0, test framework only)
