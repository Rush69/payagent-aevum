import { NextResponse } from "next/server";
import { createPublicClient, http, parseAbiItem } from "viem";
import {
  AGENT_PAY_ADDRESS,
  CHAIN_ID,
  PAYEE_REGISTRY_ADDRESS,
  RPC_URL,
} from "@payagent/agent/config";

/**
 * GET /api/audit?fromBlock=<n>&toBlock=<n>
 * Audit-log timeline source: PaymentExecuted (AgentPay — the ONLY payment
 * event) and PayeeRegistered / PayeeRevoked (PayeeRegistry), read via chunked
 * eth_getLogs — max 1,000 blocks per query (Aevum testnet limit), polling
 * over HTTPS (no WebSocket on this RPC).
 *
 * There is NO PaymentBlocked event: a revert rolls logs back, so a blocked
 * payment cannot emit one. Blocks are delivered by the read-only
 * checkPayment() preview (see /api/quote) and shown on the approval card —
 * never wait for a block event here. Successes arrive as PaymentExecuted
 * (orderId, payer, payee, amount, intentHash).
 *
 * Without deployed contracts it answers { deployed: false, events: [] } so
 * the UI can say so honestly instead of showing an empty timeline.
 */

const CHAIN = {
  id: CHAIN_ID,
  name: "Aevum Testnet",
  nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
} as const;

const MAX_BLOCKS_PER_QUERY = 1000;

const PAYMENT_EXECUTED = parseAbiItem(
  "event PaymentExecuted(bytes32 indexed orderId, address indexed payer, address indexed payee, uint256 amount, bytes32 intentHash)",
);
const PAYEE_REGISTERED = parseAbiItem(
  "event PayeeRegistered(string name, address indexed payee)",
);
const PAYEE_REVOKED = parseAbiItem(
  "event PayeeRevoked(string name, address indexed payee)",
);

export async function GET(req: Request) {
  if (!AGENT_PAY_ADDRESS && !PAYEE_REGISTRY_ADDRESS) {
    return NextResponse.json({
      deployed: false,
      events: [],
      note: "Contracts not deployed yet — no on-chain audit events exist. Timeline activates when AgentPay deploys (Tue 8 Dec).",
    });
  }
  const url = new URL(req.url);
  const client = createPublicClient({ chain: CHAIN, transport: http(RPC_URL) });
  const latest = await client.getBlockNumber();
  const toBlock = url.searchParams.get("toBlock")
    ? BigInt(url.searchParams.get("toBlock")!)
    : latest;
  const requestedFrom = url.searchParams.get("fromBlock")
    ? BigInt(url.searchParams.get("fromBlock")!)
    : toBlock > 5000n
      ? toBlock - 5000n
      : 0n;
  const fromBlock = requestedFrom > toBlock ? toBlock : requestedFrom;

  const events: Array<Record<string, unknown>> = [];
  // Chunk the range in <=1000-block windows.
  for (let start = fromBlock; start <= toBlock; start += BigInt(MAX_BLOCKS_PER_QUERY)) {
    const end =
      start + BigInt(MAX_BLOCKS_PER_QUERY - 1) > toBlock
        ? toBlock
        : start + BigInt(MAX_BLOCKS_PER_QUERY - 1);
    if (AGENT_PAY_ADDRESS) {
      const executed = await client.getLogs({
        address: AGENT_PAY_ADDRESS,
        event: PAYMENT_EXECUTED,
        fromBlock: start,
        toBlock: end,
      });
      for (const l of executed) {
        events.push({
          type: "PaymentExecuted",
          orderId: l.args.orderId,
          payer: l.args.payer,
          payee: l.args.payee,
          amount: l.args.amount?.toString(),
          intentHash: l.args.intentHash,
          blockNumber: l.blockNumber.toString(),
          txHash: l.transactionHash,
        });
      }
    }
    if (PAYEE_REGISTRY_ADDRESS) {
      const [registered, revoked] = await Promise.all([
        client.getLogs({
          address: PAYEE_REGISTRY_ADDRESS,
          event: PAYEE_REGISTERED,
          fromBlock: start,
          toBlock: end,
        }),
        client.getLogs({
          address: PAYEE_REGISTRY_ADDRESS,
          event: PAYEE_REVOKED,
          fromBlock: start,
          toBlock: end,
        }),
      ]);
      for (const l of registered) {
        events.push({
          type: "PayeeRegistered",
          name: l.args.name,
          payee: l.args.payee,
          blockNumber: l.blockNumber.toString(),
          txHash: l.transactionHash,
        });
      }
      for (const l of revoked) {
        events.push({
          type: "PayeeRevoked",
          name: l.args.name,
          payee: l.args.payee,
          blockNumber: l.blockNumber.toString(),
          txHash: l.transactionHash,
        });
      }
    }
  }
  events.sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber));
  return NextResponse.json({
    deployed: true,
    fromBlock: fromBlock.toString(),
    toBlock: toBlock.toString(),
    events,
  });
}
