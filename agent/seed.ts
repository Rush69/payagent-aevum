/**
 * PayAgent — demo seed data.
 *
 * 2 demo payees + 2 demo invoices for the local anvil fork (and for the
 * labelled offline demo mode when the app is not wired to the deployed
 * contracts). Payee addresses below are the anvil-fork seed addresses the
 * seed script registers; they are TEST-ONLY placeholders. The seed script
 * (seedPayees) registers them on-chain via PayeeRegistry.registerPayee —
 * FORK ONLY (it refuses any non-localhost RPC, see below) — never
 * hard-code a deployed address here.
 */
export interface DemoPayee {
  name: string;
  /** Placeholder address used by offline demo mode only. */
  address: `0x${string}`;
}

export interface DemoInvoice {
  ref: string;
  payeeName: string;
  amount: string; // tUSD8, human units
}

export const DEMO_PAYEES: DemoPayee[] = [
  { name: "Acme Supplies", address: "0x1111111111111111111111111111111111111111" },
  { name: "Globex Corp", address: "0x2222222222222222222222222222222222222222" },
];

export const DEMO_INVOICES: DemoInvoice[] = [
  { ref: "INV-104", payeeName: "Acme Supplies", amount: "250" },
  { ref: "INV-105", payeeName: "Globex Corp", amount: "120" },
];

/** The 3 demo scenarios (see app/README.md for the full script). */
export const DEMO_SCENARIOS = [
  {
    id: "success",
    input: "Pay INV-104 to Acme Supplies 250 tUSD8",
    expectedVerdict: "ok",
    note: "Registered payee, under cap → approval card → pay → receipt.",
  },
  {
    id: "over-cap",
    input: "Pay 5000 tUSD8 to Acme Supplies",
    expectedVerdict: "over-cap",
    note: "Amount exceeds the daily cap → blocked, nothing on-chain.",
  },
  {
    id: "unknown-payee",
    input: "Pay 50 tUSD8 to Totally Legit Ltd",
    expectedVerdict: "unknown-payee",
    note: "Payee not in the registry → blocked, nothing on-chain.",
  },
] as const;

export const DEMO_DAILY_CAP_TUSD8 = "1000";

/**
 * Register the demo payees on-chain. Requires PAYEE_REGISTRY_ADDRESS and a
 * test-only owner key in env (SEED_OWNER_KEY). FORK ONLY: refuses to run
 * against any RPC that is not localhost / 127.0.0.1 (see guard below), so
 * the placeholder payees (0x1111…/0x2222…) can never be registered on
 * testnet or mainnet by accident. The key is read from env at runtime and
 * never logged or stored.
 */
export async function seedPayees(): Promise<void> {
  const { createWalletClient, createPublicClient, http } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { AGENT_PAY_ADDRESS, CHAIN_ID, PAYEE_REGISTRY_ADDRESS, RPC_URL } =
    await import("./config");
  const { PAYEE_REGISTRY_ABI } = await import("./abis");

  // I6: fork-only guard — seedPayees registers placeholder addresses, so it
  // must never run against testnet (chain 44005) or any non-local RPC.
  // A local anvil fork keeps the testnet chain id, so the chain id alone
  // cannot tell them apart — the RPC hostname is the check.
  let rpcHost: string;
  try {
    rpcHost = new URL(RPC_URL).hostname;
  } catch {
    throw new Error(`Refusing to seed: RPC_URL is not a valid URL (${RPC_URL}).`);
  }
  if (rpcHost !== "localhost" && rpcHost !== "127.0.0.1" && rpcHost !== "::1") {
    throw new Error(
      `Refusing to seed against ${RPC_URL}: seedPayees is fork-only (localhost anvil). ` +
        `It registers placeholder payees (0x1111…/0x2222…) and must never run against testnet or mainnet. ` +
        `Point NEXT_PUBLIC_RPC_URL at a local anvil fork (e.g. http://127.0.0.1:8556) to seed.`,
    );
  }

  if (!PAYEE_REGISTRY_ADDRESS) {
    throw new Error(
      "PAYEE_REGISTRY_ADDRESS is not set — point the env at the fork registry to seed.",
    );
  }
  const key = process.env.SEED_OWNER_KEY;
  if (!key || !key.startsWith("0x")) {
    throw new Error(
      "SEED_OWNER_KEY env var (test-only owner key) is required to seed.",
    );
  }
  const account = privateKeyToAccount(key as `0x${string}`);
  const wallet = createWalletClient({
    account,
    chain: {
      id: CHAIN_ID,
      name: "Aevum Testnet",
      nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
      rpcUrls: { default: { http: [RPC_URL] } },
    },
    transport: http(RPC_URL),
  });
  const pub = createPublicClient({
    chain: wallet.chain,
    transport: http(RPC_URL),
  });
  for (const p of DEMO_PAYEES) {
    const hash = await wallet.writeContract({
      address: PAYEE_REGISTRY_ADDRESS,
      abi: PAYEE_REGISTRY_ABI,
      functionName: "registerPayee",
      args: [p.name, p.address],
    });
    await pub.waitForTransactionReceipt({ hash });
    console.log(`registered ${p.name} -> ${p.address} (${hash})`);
  }
  console.log(`AgentPay (for reference): ${AGENT_PAY_ADDRESS ?? "not configured in env"}`);
}

// Allow `tsx seed.ts` to run the seeder directly.
if (import.meta.url === `file://${process.argv[1]}`) {
  seedPayees().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
