import { NextResponse } from "next/server";
import {
  createPublicClient,
  createWalletClient,
  http,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AGENT_PAY_ABI } from "@payagent/agent/abis";
import {
  AGENT_PAY_ADDRESS,
  CHAIN_ID,
  RPC_URL,
} from "@payagent/agent/config";

/**
 * POST /api/relay — gasless EIP-3009 submission (starter-kit Checkout pattern,
 * corrected to the real AgentPay interface).
 *
 * Body: { orderId, payeeName, from, amount (base units, string),
 *         validAfter, validBefore, v, r, s }
 * The payer signs ReceiveWithAuthorization client-side (see app/src/lib/chain.ts):
 * domain ("tUSD8","2",44005,tUSD8), to = AgentPay, nonce =
 * authorizationNonce(orderId), validAfter = now-60 (STRICTLY in the past —
 * the real tUSD8 rejects validAfter == block.timestamp), validBefore = now+3600.
 *
 * The route enforces the SAME checks as the contract before spending relayer
 * gas, and refuses anything unsigned or blocked:
 *  1. All fields present; v/r/s well-formed.
 *  2. Window: validAfter strictly in the past, validBefore in the future,
 *     and the window is at most ~1 hour.
 *  3. checkPayment(from, payeeName, amount, orderId) must pass — this is
 *     where blocks are decided (unknown payee / over cap / duplicate /
 *     paused). There is no PaymentBlocked event to wait for.
 *  4. The contract re-checks everything at submit time anyway.
 *
 * The relayer key comes from RELAYER_PRIVATE_KEY env only. It is TEST-ONLY,
 * never committed, never logged. Without it the route answers 501 and the UI
 * marks gasless as "coming next (Tue 8 Dec)" — the standard approve+pay path
 * is the working path until then. This stub is honest: it does not fake a
 * submission.
 */
const CHAIN = {
  id: CHAIN_ID,
  name: "Aevum Testnet",
  nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
} as const;

interface RelayBody {
  orderId?: Hex;
  payeeName?: string;
  from?: `0x${string}`;
  amount?: string;
  validAfter?: string;
  validBefore?: string;
  v?: number;
  r?: Hex;
  s?: Hex;
}

export async function POST(req: Request) {
  let body: RelayBody;
  try {
    body = (await req.json()) as RelayBody;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body." }, { status: 400 });
  }

  if (!AGENT_PAY_ADDRESS) {
    return NextResponse.json(
      {
        ok: false,
        error: "not-configured",
        detail:
          "AgentPay is not deployed yet — the relayer has no contract to call. Gasless path coming next (Tue 8 Dec).",
      },
      { status: 501 },
    );
  }
  const relayerKey = process.env.RELAYER_PRIVATE_KEY;
  if (!relayerKey || !relayerKey.startsWith("0x")) {
    return NextResponse.json(
      {
        ok: false,
        error: "not-configured",
        detail:
          "No relayer key configured (RELAYER_PRIVATE_KEY). Gasless path coming next (Tue 8 Dec) — use the standard approve+pay path.",
      },
      { status: 501 },
    );
  }

  const { orderId, payeeName, from, amount, validAfter, validBefore, v, r, s } = body;
  if (
    !orderId || !payeeName || !from || !amount || !validAfter || !validBefore ||
    v === undefined || !r || !s
  ) {
    return NextResponse.json({ ok: false, error: "Missing authorization fields." }, { status: 400 });
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(r) || !/^0x[0-9a-fA-F]{64}$/.test(s) || (v !== 27 && v !== 28)) {
    return NextResponse.json({ ok: false, error: "Malformed signature (v/r/s)." }, { status: 400 });
  }

  // Window: validAfter must be STRICTLY in the past (real tUSD8 rule),
  // validBefore in the future, window <= 1h + 60s slack for the -60 offset.
  const now = BigInt(Math.floor(Date.now() / 1000));
  const after = BigInt(validAfter);
  const before = BigInt(validBefore);
  if (after >= now) {
    return NextResponse.json(
      { ok: false, error: "validAfter must be strictly in the past — sign with now-60 (tUSD8 rejects validAfter == block.timestamp)." },
      { status: 400 },
    );
  }
  if (before <= now || before - after > 3660n) {
    return NextResponse.json(
      { ok: false, error: "Signature window invalid or expired (max ~1 hour)." },
      { status: 400 },
    );
  }

  const pub = createPublicClient({ chain: CHAIN, transport: http(RPC_URL) });
  const amountBase = BigInt(amount);

  // checkPayment FIRST — blocks are preview reasons, not events.
  try {
    const [ok, reason] = await pub.readContract({
      address: AGENT_PAY_ADDRESS,
      abi: AGENT_PAY_ABI,
      functionName: "checkPayment",
      args: [from, payeeName, amountBase, orderId],
    });
    if (!ok) {
      return NextResponse.json(
        { ok: false, error: `Blocked by the contract preview: ${reason}.` },
        { status: 403 },
      );
    }
  } catch {
    return NextResponse.json(
      { ok: false, error: "Could not run the payment preview (checkPayment) — refusing to relay." },
      { status: 503 },
    );
  }

  try {
    const account = privateKeyToAccount(relayerKey as Hex);
    const wallet = createWalletClient({ account, chain: CHAIN, transport: http(RPC_URL) });
    const hash = await wallet.writeContract({
      address: AGENT_PAY_ADDRESS,
      abi: AGENT_PAY_ABI,
      functionName: "payWithAuthorization",
      args: [orderId, payeeName, from, amountBase, after, before, v, r, s],
    });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    return NextResponse.json({
      ok: true,
      txHash: hash,
      status: receipt.status,
      blockNumber: receipt.blockNumber.toString(),
    });
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: `Relayer submission failed: ${e instanceof Error ? e.message : "unknown error"}` },
      { status: 502 },
    );
  }
}
