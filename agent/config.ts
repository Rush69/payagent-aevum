/**
 * PayAgent — chain + contract configuration.
 *
 * Chain facts (live-verified 2026-12-04, Phase 0):
 * - Aevum Testnet, chain id 44005, RPC https://rpc-test.qday.info (HTTPS polling, no WebSocket)
 * - Explorer https://explorer-test.qday.info
 * - tUSD8 0x456569838f1d43009A91ebA4263147Afd7233483, 6 decimals, EIP-2612 permit + EIP-3009
 * - eth_getLogs capped at 1,000 blocks per query (chunk audit-log reads)
 *
 * Contract addresses are NOT deployed yet (contracts slice owns contracts/;
 * testnet deploy is due Tue 8 Dec per the plan). They come from env so the UI
 * can be wired the moment the contracts slice publishes addresses. Until then
 * the quote builder runs in labelled demo mode against the seed data in seed.ts.
 */
export const CHAIN_ID = 44005;
export const CHAIN_NAME = "Aevum Testnet";
export const RPC_URL =
  process.env.NEXT_PUBLIC_RPC_URL ?? "https://rpc-test.qday.info";
export const EXPLORER_URL =
  process.env.NEXT_PUBLIC_EXPLORER_URL ?? "https://explorer-test.qday.info";
export const TUSD8_ADDRESS =
  "0x456569838f1d43009A91ebA4263147Afd7233483" as const;
export const TUSD8_DECIMALS = 6;
export const TOKEN_SYMBOL = "tUSD8";

/** Deployed by the contracts slice; empty until then (see README). */
export const PAYEE_REGISTRY_ADDRESS =
  (process.env.NEXT_PUBLIC_PAYEE_REGISTRY_ADDRESS as `0x${string}` | undefined) ??
  undefined;
export const AGENT_PAY_ADDRESS =
  (process.env.NEXT_PUBLIC_AGENT_PAY_ADDRESS as `0x${string}` | undefined) ??
  undefined;

/**
 * Local anvil-fork deployment (contracts slice, 2026-12-04, fork block 0x49a142).
 * Fork-only — the fork must be running (anvil --fork-url … --port 8556) and the
 * app pointed at it (NEXT_PUBLIC_RPC_URL=http://127.0.0.1:8556) for these to
 * work. Aevum Testnet addresses are TBD (~Tue 8 Dec, after the Discord faucet).
 */
export const FORK_PAYEE_REGISTRY_ADDRESS =
  "0xdc64a140aa3e981100a9beca4e685f962f0cf6c9" as const;
export const FORK_AGENT_PAY_ADDRESS =
  "0x5fc8d32690cc91d4c39d9d3abcbd16989f875707" as const;

export const explorerTxUrl = (hash: string) => `${EXPLORER_URL}/tx/${hash}`;
export const explorerAddressUrl = (addr: string) =>
  `${EXPLORER_URL}/address/${addr}`;
