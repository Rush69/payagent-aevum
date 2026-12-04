# NOTICE — third-party code and credits

PayAgent is original work written for the Aevum Builder Challenge #1, with the
following third-party components. All licences are permissive and their
notices are preserved as required.

## Aevum Starter Kit (MIT, © 2026 PQA Labs)

- Source: https://github.com/qday-io/aevum-starter-kit (commit `e87bcff`)
- Used as: local reference + pattern source. The kit's `Checkout.sol` EIP-3009
  gasless pattern (order-bound nonce, `ReceiveWithAuthorization`, relayer rails)
  is the reference for `AgentPay.payWithAuthorization`; the kit's relayer and
  fork harness informed the demo setup. No kit files are copied into this
  repo's submission paths — the `starter-kit/` directory is a local reference
  only and is excluded from the public repo.
- The kit's MIT licence text is in `starter-kit/LICENSE` (local copy only).

## Libraries (via package managers, licences in their own packages)

- OpenZeppelin Contracts (MIT) — via the starter kit's Foundry setup; used by
  the kit's `Checkout.sol` reference (not imported by `PayeeRegistry` /
  `AgentPay`, which are dependency-free apart from forge-std in tests).
- forge-std (MIT) — test framework, `contracts/lib/forge-std`.
- viem (MIT) — chain reads/writes, signing, log polling (`agent/`, `app/`).
- Next.js (MIT), React (MIT) — `app/` UI.
- TypeScript (Apache 2.0), tsx (MIT) — `agent/` tooling.

## Chain data

- Aevum Testnet (chain 44005), tUSD8 `0x456569838f1d43009A91ebA4263147Afd7233483`
  — QDay / PQA Labs testnet infrastructure. Test tokens only; no real funds.
