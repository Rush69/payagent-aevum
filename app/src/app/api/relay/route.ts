import { NextResponse } from "next/server";
import {
  createPublicClient,
  createWalletClient,
  http,
  recoverTypedDataAddress,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AGENT_PAY_ABI, ERC20_ABI, PAYEE_REGISTRY_ABI } from "@payagent/agent/abis";
import {
  AGENT_PAY_ADDRESS,
  CHAIN_ID,
  PAYEE_REGISTRY_ADDRESS,
  RPC_URL,
  TUSD8_ADDRESS,
} from "@payagent/agent/config";

/**
 * POST /api/relay — gasless EIP-3009 submission (starter-kit Checkout pattern,
 * corrected to the real AgentPay interface).
 *
 * Body: { orderId, payeeName, from, amount (base units, string),
 *         validAfter, validBefore, v, r, s }
 * The payer signs ReceiveWithAuthorization client-side (see app/src/lib/chain.ts):
 * domain ("tUSD8","2",44005,tUSD8), to = AgentPay, nonce =
 * authorizationNonce(orderId, payeeAddress), validAfter = now-60 (STRICTLY
 * in the past — the real tUSD8 rejects validAfter == block.timestamp),
 * validBefore = now+3600.
 *
 * Before spending relayer gas the route checks, in order (each refusal is a
 * JSON error, never a bare 500):
 *  1. All fields present and well-formed — amount/validAfter/validBefore are
 *     digit strings, orderId is 0x + 64 hex, from is a 0x address, v/r/s are
 *     well-formed. Checked BEFORE any BigInt() conversion (L12).
 *  2. Rate limits — at most 60 requests/min globally, at most 5 requests/min
 *     per client IP *only when TRUST_PROXY is set* (see the N1 note below),
 *     at most 1 in-flight request per orderId (429 otherwise). Checked
 *     BEFORE any chain call (M8).
 *  3. Relayer key configured, well-formed (0x + 64 hex, N9) and not a
 *     well-known anvil test key (I1).
 *  4. Window: the window is at most ~1 hour (checked here — no view
 *     enforces the max length). Expiry / balance are NOT checked here:
 *     they are the job of checkAuthorization (step 5b), which is the
 *     source of truth and reads the on-chain clock.
 *  5. checkPayment(from, payeeName, amount, orderId) must pass — this is
 *     where blocks are decided (unknown payee / over cap / duplicate /
 *     paused). There is no PaymentBlocked event to wait for.
 *  5b. checkAuthorization(...) must pass (N2) — it additionally covers
 *     the authorization window and the payer's token balance, which
 *     checkPayment cannot see. Its `reason` is surfaced VERBATIM (never
 *     hard-coded or reworded here): the contracts slice owns the view's
 *     reason strings and their order, and may change them.
 *  6. Signature check (M7): the payee name is resolved via the registry
 *     (same resolution the contract does), the EIP-3009 nonce is read as
 *     authorizationNonce(orderId, payeeAddress), and the typed data is
 *     ecrecovered server-side — the recovered signer must equal `from`.
 *     A signature for a different order, payee, amount or window is refused
 *     here, before any gas is spent.
 *  7. Simulation (M7): payWithAuthorization is simulated (eth_call) with the
 *     exact args; a revert is refused instead of broadcast.
 *  8. The contract re-checks everything at submit time anyway.
 *
 * N1 — TRUST_PROXY: `x-forwarded-for` is trusted ONLY when the env var
 * TRUST_PROXY is set to "1" or "true" (i.e. this instance really runs
 * behind a proxy that sets XFF, e.g. Vercel / a reverse proxy that strips
 * client-supplied XFF). Without it, XFF is ignored entirely and every
 * request shares one bucket, so a spoofed XFF cannot buy a fresh quota.
 * A GLOBAL limit (60/min) applies on top, whatever the IP. The per-IP map
 * is pruned on every request (60 s TTL per entry, 10,000-entry cap with
 * oldest-first eviction) so spoofed IPs cannot grow it without bound.
 * Per-instance only — see the M8 note below.
 *
 * NOTE on scope: this route checks everything listed above, but it is NOT
 * "the same checks as the contract" in full — the contract additionally
 * enforces the token's nonce-consumption and the exact on-chain state at
 * inclusion time, which no pre-check can replicate. A simulated-then-broadcast
 * tx can still revert if state changes between the two calls.
 *
 * The relayer key comes from RELAYER_PRIVATE_KEY env only. It is TEST-ONLY,
 * never committed, never logged. Without it the route answers 501 and the UI
 * reports gasless as not configured — the standard approve+pay path is the
 * working path until then. This stub is honest: it does not fake a submission.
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

// --- M8/N1: global + per-IP rate limiting --------------------------------
// In-memory Maps: per-instance only (a single server). If this route is ever
// horizontally scaled, move these to shared storage (e.g. Redis/Upstash) or
// one instance can be drained while the others still serve.
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_PER_IP = 5;
const RATE_LIMIT_MAX_GLOBAL = 60;
const IP_MAP_MAX_ENTRIES = 10_000;
const ipRequests = new Map<string, number[]>();
const globalRequests: number[] = [];
const inflightOrders = new Set<string>();

// N1: trust x-forwarded-for ONLY behind an explicitly configured proxy.
// Without TRUST_PROXY=1/true the header is ignored and every request falls
// into one shared bucket ("untrusted"), so rotating a spoofed XFF buys no
// fresh quota. The global limit below is what binds in that mode.
function trustProxy(): boolean {
  const v = process.env.TRUST_PROXY;
  return v === "1" || v?.toLowerCase() === "true";
}

function clientIp(req: Request): string {
  if (!trustProxy()) return "untrusted";
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0]?.trim() || "unknown";
  return "unknown";
}

// N1: sweep expired entries out of ipRequests on every request (60 s TTL per
// entry) and cap the map at IP_MAP_MAX_ENTRIES, evicting the oldest first
// (Map preserves insertion order). Without this, each distinct spoofed IP
// left a permanent entry — a slow memory DoS.
function pruneIpRequests(nowMs: number): void {
  for (const [ip, times] of ipRequests) {
    const kept = times.filter((t) => nowMs - t < RATE_LIMIT_WINDOW_MS);
    if (kept.length === 0) ipRequests.delete(ip);
    else if (kept.length !== times.length) ipRequests.set(ip, kept);
  }
  while (ipRequests.size > IP_MAP_MAX_ENTRIES) {
    const oldest = ipRequests.keys().next().value;
    if (oldest === undefined) break;
    ipRequests.delete(oldest);
  }
}

// --- I1: well-known anvil test keys -----------------------------------------
// The 10 default anvil account keys (derived from the default test mnemonic
// "test test test test test test test test test test test junk", path
// m/44'/60'/0'/0/i; verified 2026-12-07 by deriving the addresses — all 10
// match the known anvil accounts). A misconfigured RELAYER_PRIVATE_KEY
// pointing at one of these must never be used: these keys are public.
// The last entry is the commonly-quoted textbook variant of key #0
// (…f4f3ff80); it does NOT derive from the default mnemonic (it maps to
// 0x7f225583… instead of anvil account #0 0xf39F…), but it is public text
// that someone could paste in by mistake, so it is denied too.
const ANVIL_PRIVATE_KEYS = new Set([
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
  "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
  "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356",
  "0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97",
  "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6",
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f3ff80",
]);

const DIGITS = /^\d+$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
// N9: a private key is exactly 0x + 64 hex chars. Anything else is a
// misconfiguration, caught before any chain work (see the key gate below).
const PRIVATE_KEY = /^0x[0-9a-fA-F]{64}$/;
// N7: digit strings have no natural bound, so cap them before BigInt().
// 32 chars of amount is ~10^26 base units (tUSD8 has 6 decimals — far
// beyond any real payment); 20 chars of unix seconds is far beyond any
// real timestamp. orderId/v/r/s are already fixed-length (BYTES32).
const MAX_DIGITS_AMOUNT = 32;
const MAX_DIGITS_TIMESTAMP = 20;

export async function POST(req: Request) {
  let body: RelayBody;
  try {
    body = (await req.json()) as RelayBody;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body." }, { status: 400 });
  }

  const { orderId, payeeName, from, amount, validAfter, validBefore, v, r, s } = body;

  // L12: validate formats BEFORE any BigInt() conversion — a non-numeric
  // string must be a 400 JSON error, never a bare 500 from BigInt().
  if (
    !orderId || !payeeName || !from || !amount || !validAfter || !validBefore ||
    v === undefined || !r || !s
  ) {
    return NextResponse.json({ ok: false, error: "Missing authorization fields." }, { status: 400 });
  }
  if (!BYTES32.test(orderId)) {
    return NextResponse.json({ ok: false, error: "Malformed orderId (expected 0x + 64 hex chars)." }, { status: 400 });
  }
  if (!ADDRESS.test(from)) {
    return NextResponse.json({ ok: false, error: "Malformed from address." }, { status: 400 });
  }
  if (!DIGITS.test(amount) || !DIGITS.test(validAfter) || !DIGITS.test(validBefore)) {
    return NextResponse.json({ ok: false, error: "amount, validAfter and validBefore must be digit strings (base units / unix seconds)." }, { status: 400 });
  }
  // N7: length-cap the digit strings BEFORE BigInt() — a megabyte of
  // digits must be a 400, never a long regex/BigInt conversion.
  if (amount.length > MAX_DIGITS_AMOUNT || validAfter.length > MAX_DIGITS_TIMESTAMP || validBefore.length > MAX_DIGITS_TIMESTAMP) {
    return NextResponse.json({ ok: false, error: `Digit strings too long: amount at most ${MAX_DIGITS_AMOUNT} chars, validAfter/validBefore at most ${MAX_DIGITS_TIMESTAMP} chars.` }, { status: 400 });
  }
  if (!BYTES32.test(r) || !BYTES32.test(s) || (v !== 27 && v !== 28)) {
    return NextResponse.json({ ok: false, error: "Malformed signature (v/r/s)." }, { status: 400 });
  }

  // M8/N1: rate limits BEFORE any chain call. The in-flight orderId is
  // registered synchronously here (before the first await) and released in
  // the finally below, so two concurrent relays for one order cannot both
  // proceed even if they arrive in the same tick.
  //
  // Order of checks: the GLOBAL limit first (it binds whatever the IP
  // story is), then the per-IP limit — which only exists as a separate
  // bucket when TRUST_PROXY is set; without it every request shares the
  // single "untrusted" bucket and the per-IP check is skipped (the global
  // limit is the binding one in that mode).
  const nowMs = Date.now();
  pruneIpRequests(nowMs);
  const recentGlobal = globalRequests.filter((t) => nowMs - t < RATE_LIMIT_WINDOW_MS);
  if (recentGlobal.length >= RATE_LIMIT_MAX_GLOBAL) {
    return NextResponse.json(
      { ok: false, error: `Rate limited: at most ${RATE_LIMIT_MAX_GLOBAL} relay requests per minute in total.` },
      { status: 429 },
    );
  }
  const ip = clientIp(req);
  if (trustProxy()) {
    const recent = (ipRequests.get(ip) ?? []).filter((t) => nowMs - t < RATE_LIMIT_WINDOW_MS);
    if (recent.length >= RATE_LIMIT_MAX_PER_IP) {
      return NextResponse.json(
        { ok: false, error: `Rate limited: at most ${RATE_LIMIT_MAX_PER_IP} relay requests per minute per IP.` },
        { status: 429 },
      );
    }
    recent.push(nowMs);
    ipRequests.set(ip, recent);
    pruneIpRequests(nowMs);
  }
  globalRequests.length = 0;
  globalRequests.push(...recentGlobal, nowMs);
  if (inflightOrders.has(orderId)) {
    return NextResponse.json(
      { ok: false, error: "A relay for this orderId is already in flight." },
      { status: 429 },
    );
  }
  inflightOrders.add(orderId);

  try {
    if (!AGENT_PAY_ADDRESS) {
      return NextResponse.json(
        {
          ok: false,
          error: "not-configured",
          detail:
            "AgentPay is not configured in this build — the relayer has no contract to call.",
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
            "No relayer key configured (RELAYER_PRIVATE_KEY). Gasless relay is unavailable until the relayer key is set — use the standard approve+pay path.",
        },
        { status: 501 },
      );
    }
    // N9: validate the key FORMAT up front — 0x + exactly 64 hex chars.
    // A malformed value (0xZZZ…, truncated, wrong length) passes the
    // "0x" gate and the denylist below, then used to throw uncaught inside
    // privateKeyToAccount → bare 500 HTML. Now it is a 500 JSON
    // `misconfigured` before any chain work. (The try/catch around
    // privateKeyToAccount further down is the backstop for the same
    // failure — the route never answers a bare 500 for a bad key.)
    if (!PRIVATE_KEY.test(relayerKey)) {
      return NextResponse.json(
        {
          ok: false,
          error: "misconfigured",
          detail:
            "RELAYER_PRIVATE_KEY is malformed (expected 0x + 64 hex chars) — refusing to relay. Set a valid relayer key.",
        },
        { status: 500 },
      );
    }
    // I1: refuse to start with a well-known anvil test key.
    if (ANVIL_PRIVATE_KEYS.has(relayerKey.toLowerCase())) {
      return NextResponse.json(
        {
          ok: false,
          error: "misconfigured",
          detail:
            "RELAYER_PRIVATE_KEY is a well-known anvil test key — refusing to relay. Set a dedicated relayer key.",
        },
        { status: 500 },
      );
    }

    // Window: the window is at most ~1 hour (validBefore - validAfter <=
    // 3660s, allowing the -60s validAfter offset). This max-length bound
    // is the ONLY window check done here: expiry ("not yet valid" /
    // "expired") and balance are decided by checkAuthorization below
    // (N2), which is the source of truth and reads the on-chain clock —
    // the manual expiry checks that used to live here were duplicative of
    // it and have been removed, so an expired window now surfaces the
    // view's verbatim reason instead of a local 400.
    const after = BigInt(validAfter);
    const before = BigInt(validBefore);
    if (before - after > 3660n) {
      return NextResponse.json(
        { ok: false, error: "Signature window invalid or expired (max ~1 hour)." },
        { status: 400 },
      );
    }

    const pub = createPublicClient({ chain: CHAIN, transport: http(RPC_URL) });
    const amountBase = BigInt(amount);

    // L7: verify the RPC is Aevum Testnet before trusting previews or broadcasting.
    try {
      const actualChainId = await pub.getChainId();
      if (actualChainId !== CHAIN_ID) {
        return NextResponse.json(
          { ok: false, error: `RPC chain id mismatch: expected ${CHAIN_ID} (Aevum Testnet), got ${actualChainId}. Check NEXT_PUBLIC_RPC_URL.` },
          { status: 503 },
        );
      }
    } catch {
      return NextResponse.json(
        { ok: false, error: "Could not read the chain id — refusing to relay." },
        { status: 503 },
      );
    }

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

    // N2: checkAuthorization is the source of truth for the gasless path's
    // window and balance — checkPayment above cannot see either (it has
    // no validAfter/validBefore args and no balance/allowance branch).
    // Its reason is surfaced VERBATIM: no hard-coded reason strings are
    // introduced here, because the contracts slice owns the view's reason
    // strings/order and is changing them in parallel. A refusal is a 422
    // (the preview says the authorization cannot execute), distinct from
    // checkPayment's 403 (the payment itself is blocked).
    try {
      const [authOk, authReason] = await pub.readContract({
        address: AGENT_PAY_ADDRESS,
        abi: AGENT_PAY_ABI,
        functionName: "checkAuthorization",
        args: [from, payeeName, amountBase, orderId, after, before],
      });
      if (!authOk) {
        return NextResponse.json(
          { ok: false, error: `Blocked by the authorization preview: ${authReason}.` },
          { status: 422 },
        );
      }
    } catch {
      return NextResponse.json(
        { ok: false, error: "Could not run the authorization preview (checkAuthorization) — refusing to relay." },
        { status: 503 },
      );
    }

    // M7 (b): ecrecover the EIP-3009 typed data server-side. The nonce is
    // computed exactly as the contract does: resolve the payee address via
    // the registry first, then read authorizationNonce(orderId, payeeAddress).
    if (!PAYEE_REGISTRY_ADDRESS) {
      return NextResponse.json(
        { ok: false, error: "Payee registry address is not configured — cannot verify the authorization signature." },
        { status: 503 },
      );
    }
    let payeeAddress: `0x${string}`;
    let tokenName: string;
    try {
      const [resolved, name] = await Promise.all([
        pub.readContract({
          address: PAYEE_REGISTRY_ADDRESS,
          abi: PAYEE_REGISTRY_ABI,
          functionName: "resolvePayee",
          args: [payeeName],
        }),
        pub.readContract({
          address: TUSD8_ADDRESS,
          abi: ERC20_ABI,
          functionName: "name",
        }),
      ]);
      const [addr, registered] = resolved;
      if (!registered) {
        return NextResponse.json(
          { ok: false, error: `Blocked by the contract preview: unknown payee.` },
          { status: 403 },
        );
      }
      payeeAddress = addr;
      tokenName = name;
    } catch {
      return NextResponse.json(
        { ok: false, error: "Could not resolve the payee / read the token name — refusing to relay." },
        { status: 503 },
      );
    }
    // The nonce read is separate: if the deployed AgentPay does not
    // expose the 2-arg authorizationNonce, this reverts — refuse rather
    // than ecrecovering against a wrong nonce.
    let nonce: Hex;
    try {
      nonce = await pub.readContract({
        address: AGENT_PAY_ADDRESS,
        abi: AGENT_PAY_ABI,
        functionName: "authorizationNonce",
        args: [orderId, payeeAddress],
      });
    } catch {
      return NextResponse.json(
        { ok: false, error: "Could not read authorizationNonce(orderId, payee) from the deployed AgentPay — refusing to relay. (The payee-bound nonce has been deployed since block 5097732, so this is a read failure, not a pending redeploy.)" },
        { status: 503 },
      );
    }
    try {
      const signature = `0x${r.slice(2)}${s.slice(2)}${v === 27 ? "1b" : "1c"}` as Hex;
      const recovered = await recoverTypedDataAddress({
        domain: {
          name: tokenName,
          version: "2",
          chainId: CHAIN_ID,
          verifyingContract: TUSD8_ADDRESS,
        },
        types: {
          ReceiveWithAuthorization: [
            { name: "from", type: "address" },
            { name: "to", type: "address" },
            { name: "value", type: "uint256" },
            { name: "validAfter", type: "uint256" },
            { name: "validBefore", type: "uint256" },
            { name: "nonce", type: "bytes32" },
          ],
        },
        primaryType: "ReceiveWithAuthorization",
        message: {
          from,
          to: AGENT_PAY_ADDRESS,
          value: amountBase,
          validAfter: after,
          validBefore: before,
          nonce,
        },
        signature,
      });
      if (recovered.toLowerCase() !== from.toLowerCase()) {
        return NextResponse.json(
          { ok: false, error: "Signature verification failed: the authorization was not signed by `from`." },
          { status: 400 },
        );
      }
    } catch {
      return NextResponse.json(
        { ok: false, error: "Signature verification failed: could not recover a signer from the authorization." },
        { status: 400 },
      );
    }

    // M7 (a): simulate payWithAuthorization with the exact args before
    // broadcast — a revert here is refused instead of costing relayer gas.
    // N9: privateKeyToAccount is wrapped — the format gate above should
    // already have rejected a malformed key, but if one ever slips through
    // this is a 500 JSON `misconfigured`, never an uncaught throw (the
    // outer try here has a finally but no catch, so an uncaught throw
    // would otherwise become a bare 500 HTML page).
    let account;
    try {
      account = privateKeyToAccount(relayerKey as Hex);
    } catch {
      return NextResponse.json(
        {
          ok: false,
          error: "misconfigured",
          detail:
            "RELAYER_PRIVATE_KEY could not be parsed as a private key — refusing to relay. Set a valid relayer key.",
        },
        { status: 500 },
      );
    }
    try {
      await pub.simulateContract({
        account: account.address,
        address: AGENT_PAY_ADDRESS,
        abi: AGENT_PAY_ABI,
        functionName: "payWithAuthorization",
        args: [orderId, payeeName, from, amountBase, after, before, v, r, s],
      });
    } catch (e) {
      return NextResponse.json(
        { ok: false, error: `Simulation reverted — refusing to broadcast: ${e instanceof Error ? e.message.slice(0, 300) : "unknown error"}` },
        { status: 422 },
      );
    }

    try {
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
  } finally {
    inflightOrders.delete(orderId);
  }
}
