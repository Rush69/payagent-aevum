/**
 * PayAgent — chain + contract configuration.
 *
 * Chain facts (live-verified 2026-12-04, Phase 0):
 * - Aevum Testnet, chain id 44005, RPC https://rpc-test.qday.info (HTTPS polling, no WebSocket)
 * - Explorer https://explorer-test.qday.info
 * - tUSD8 0x456569838f1d43009A91ebA4263147Afd7233483, 6 decimals, EIP-2612 permit + EIP-3009
 * - eth_getLogs capped at 1,000 blocks per query (chunk audit-log reads)
 *
 * Contracts are DEPLOYED and live since 7 Dec 2026 (audit 2026-12-07 §1):
 * - PayeeRegistry 0x9654c33AfCCFAcEf0a798F60B5Ff3F9B124EE24D (block 5085389)
 * - AgentPay      0xCd059bdC77A6aE9408Da9dbBa537BA0591A14651 (block 5101315,
 *   round-2 fixes; supersedes 0x16248CFB32C505A3336A49E20BF227F5FA8c692a
 *   block 5097732 and 0x6950eCEFa794E141a73F182796f81b8F146D59b5 block 5085389)
 * Their addresses come from env (below) so a redeploy only needs an env
 * change — the values above are the reference, not the source. When the env
 * is unset, the quote builder runs in labelled demo mode against seed.ts.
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

/** Deployed on Aevum Testnet since 7 Dec 2026 (see header); empty when the
 * env is not wired, which puts the quote builder in labelled demo mode. */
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
 * work. The Aevum Testnet contracts are deployed since 7 Dec 2026 (see
 * header); these fork addresses are for local testing only.
 */
export const FORK_PAYEE_REGISTRY_ADDRESS =
  "0xdc64a140aa3e981100a9beca4e685f962f0cf6c9" as const;
export const FORK_AGENT_PAY_ADDRESS =
  "0x5fc8d32690cc91d4c39d9d3abcbd16989f875707" as const;

export const explorerTxUrl = (hash: string) => `${EXPLORER_URL}/tx/${hash}`;
export const explorerAddressUrl = (addr: string) =>
  `${EXPLORER_URL}/address/${addr}`;
