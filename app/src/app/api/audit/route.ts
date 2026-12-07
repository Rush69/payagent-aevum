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
 * Range: the caller may pass fromBlock/toBlock. With no fromBlock the scan
 * starts at NEXT_PUBLIC_DEPLOY_BLOCK when it is set (L11 — AgentPay
 * deployed at block 5101315, the PayeeRegistry at 5085389, so the timeline
 * covers the whole deployment instead of only the last ~5,000 blocks),
 * and falls back to toBlock - 5000. The response always returns the
 * scanned { fromBlock, toBlock } so the UI can show the window honestly.
 *
 * N6: the range is capped at MAX_RANGE_BLOCKS (10,000). An explicitly
 * requested range larger than that is a 400 — a fromBlock=0 scan would
 * otherwise walk ~5,100 sequential 1,000-block chunks. The DEFAULT range
 * (no fromBlock) is clamped to the most recent MAX_RANGE_BLOCKS instead
 * of 400ing: once the chain grows more than 10,000 blocks past the
 * deploy block, the default scan starts at head - 10,000 and the
 * response's fromBlock says so honestly. Chunks are fetched with bounded
 * parallelism (CHUNK_CONCURRENCY at a time) instead of one-by-one.
 *
 * Partial results (I2): one failed getLogs chunk must not abort the whole
 * response — a failed chunk is recorded in `failedRanges`, the response
 * carries `partial: true`, and the events from the chunks that did load are
 * still returned.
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
// N6: max blocks per request, and max concurrent chunk fetches.
const MAX_RANGE_BLOCKS = 10_000;
const CHUNK_CONCURRENCY = 4;

const PAYMENT_EXECUTED = parseAbiItem(
  "event PaymentExecuted(bytes32 indexed orderId, address indexed payer, address indexed payee, uint256 amount, bytes32 intentHash)",
);
const PAYEE_REGISTERED = parseAbiItem(
  "event PayeeRegistered(string name, address indexed payee)",
);
const PAYEE_REVOKED = parseAbiItem(
  "event PayeeRevoked(string name, address indexed payee)",
);

const DIGITS = /^\d+$/;

/** Deploy block from env, when set and numeric (L11). */
function deployBlock(): bigint | null {
  const raw = process.env.NEXT_PUBLIC_DEPLOY_BLOCK;
  if (raw && DIGITS.test(raw.trim())) return BigInt(raw.trim());
  return null;
}

export async function GET(req: Request) {
  if (!AGENT_PAY_ADDRESS && !PAYEE_REGISTRY_ADDRESS) {
    return NextResponse.json({
      deployed: false,
      events: [],
      note: "Contracts are not configured in this build (no contract address in env) — no on-chain audit events exist.",
    });
  }
  const url = new URL(req.url);
  const toBlockRaw = url.searchParams.get("toBlock");
  const fromBlockRaw = url.searchParams.get("fromBlock");
  if ((toBlockRaw && !DIGITS.test(toBlockRaw)) || (fromBlockRaw && !DIGITS.test(fromBlockRaw))) {
    return NextResponse.json(
      { deployed: true, events: [], error: "fromBlock/toBlock must be block numbers." },
      { status: 400 },
    );
  }
  const client = createPublicClient({ chain: CHAIN, transport: http(RPC_URL) });
  // L7: verify the RPC is Aevum Testnet before trusting the events it returns.
  try {
    const actualChainId = await client.getChainId();
    if (actualChainId !== CHAIN_ID) {
      return NextResponse.json(
        { deployed: true, events: [], error: `RPC chain id mismatch: expected ${CHAIN_ID} (Aevum Testnet), got ${actualChainId}.` },
        { status: 503 },
      );
    }
  } catch {
    return NextResponse.json(
      { deployed: true, events: [], error: "Could not read the chain id (RPC unreachable)." },
      { status: 503 },
    );
  }
  let latest: bigint;
  try {
    latest = await client.getBlockNumber();
  } catch {
    return NextResponse.json(
      { deployed: true, events: [], error: "Could not read the chain head (RPC unreachable)." },
      { status: 503 },
    );
  }
  const toBlock = toBlockRaw ? BigInt(toBlockRaw) : latest;
  const deploy = deployBlock();
  let fromBlock: bigint;
  if (fromBlockRaw) {
    // N6: an explicitly requested range over MAX_RANGE_BLOCKS is a 400 —
    // a fromBlock=0 scan would otherwise walk thousands of chunks.
    const requestedFrom = BigInt(fromBlockRaw);
    fromBlock = requestedFrom > toBlock ? toBlock : requestedFrom;
    if (toBlock - fromBlock > BigInt(MAX_RANGE_BLOCKS)) {
      return NextResponse.json(
        {
          deployed: true,
          events: [],
          error: `Range too large: at most ${MAX_RANGE_BLOCKS} blocks per request (asked for ${toBlock - fromBlock} blocks). Narrow fromBlock/toBlock.`,
        },
        { status: 400 },
      );
    }
  } else {
    const defaultFrom =
      deploy !== null
        ? deploy
        : toBlock > 5000n
          ? toBlock - 5000n
          : 0n;
    // N6: the default range never 400s — clamp it to the most recent
    // MAX_RANGE_BLOCKS instead, so the timeline keeps working once the
    // chain grows more than 10,000 blocks past the deploy block. The
    // response's fromBlock reports the clamped start honestly.
    const earliest =
      toBlock > BigInt(MAX_RANGE_BLOCKS) ? toBlock - BigInt(MAX_RANGE_BLOCKS) : 0n;
    fromBlock = defaultFrom < earliest ? earliest : defaultFrom;
    if (fromBlock > toBlock) fromBlock = toBlock;
  }

  const events: Array<Record<string, unknown>> = [];
  const failedRanges: Array<{ fromBlock: string; toBlock: string }> = [];
  // Chunk the range in <=1000-block windows. I2: a failed chunk is recorded
  // and skipped — it must not abort the whole response.
  // N6: chunks run with bounded parallelism (CHUNK_CONCURRENCY at a time)
  // instead of one-by-one.
  const chunks: Array<{ start: bigint; end: bigint }> = [];
  for (let start = fromBlock; start <= toBlock; start += BigInt(MAX_BLOCKS_PER_QUERY)) {
    const end =
      start + BigInt(MAX_BLOCKS_PER_QUERY - 1) > toBlock
        ? toBlock
        : start + BigInt(MAX_BLOCKS_PER_QUERY - 1);
    chunks.push({ start, end });
  }
  async function fetchChunk({ start, end }: { start: bigint; end: bigint }): Promise<void> {
    try {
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
    } catch {
      failedRanges.push({ fromBlock: start.toString(), toBlock: end.toString() });
    }
  }
  for (let i = 0; i < chunks.length; i += CHUNK_CONCURRENCY) {
    await Promise.all(chunks.slice(i, i + CHUNK_CONCURRENCY).map(fetchChunk));
  }
  events.sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber));
  return NextResponse.json({
    deployed: true,
    fromBlock: fromBlock.toString(),
    toBlock: toBlock.toString(),
    partial: failedRanges.length > 0,
    failedRanges,
    events,
  });
}
