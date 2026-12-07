/**
 * PayAgent — quote builder.
 *
 * Takes a parsed intent, resolves the payee against PayeeRegistry, checks the
 * amount against AgentPay's daily cap, and returns a quote card object the
 * approval card renders. The quote is ADVISORY: the contract re-checks the
 * registry + cap at execution time, so a quote can never authorise a payment
 * the contract would refuse.
 *
 * BLOCK REASONS COME FROM checkPayment() — called FIRST. There is no
 * PaymentBlocked event (a revert rolls logs back), so blocks are surfaced
 * only via the read-only preview: checkPayment(payer, payeeName, amount,
 * orderId) -> (ok, reason) with reasons "" | "unknown payee" |
 * "over daily cap" | "duplicate orderId" | "zero amount" | "paused".
 * The UI must never wait for a block event that will never arrive.
 *
 * ORDER ID binds payer + invoice + payee + amount:
 *   orderId = keccak256(abi.encode(payer, invoiceRef ?? "",
 *     payeeName.toLowerCase().trim(), amount))
 * The payee is ALWAYS a hash input (M4): an invoiced payment to Acme and
 * the same invoice to Globex now produce different orderIds, and a
 * payee-as-invoice ("INV-104" with no invoice) no longer collides with the
 * invoiced payment. OrderIds stay deterministic (no random salt) so
 * duplicate detection still works — the contract keys payments by payer,
 * which closes the squat (M1).
 *
 * intentHash binds payer + orderId + payee ADDRESS + amount:
 *   intentHash = keccak256(abi.encode(payer, orderId, payee, amount))
 * The receipt check is IMPLEMENTED here as verifyPaymentReceipt(quote,
 * event): it compares orderId, payer, payee address, amount, and the
 * recomputed intentHash against the PaymentExecuted event — not the hash
 * alone. A quote whose verdict is not "ok" carries orderId/intentHash null
 * (L1), so a blocked quote can never be executed from its own fields.
 *
 * DEMO MODE: when no contract addresses are configured in env, the builder
 * runs in labelled demo mode against the seed data in seed.ts (offline
 * fallback only). The contracts are LIVE on Aevum Testnet since 7 Dec 2026
 * (see config.ts) — demo mode no longer means "not deployed yet".
 *
 * Reads are viem `readContract` calls over HTTPS (no WebSocket — Aevum
 * testnet RPC has none).
 */

import {
  createPublicClient,
  encodeAbiParameters,
  http,
  keccak256,
  parseAbiParameters,
  type PublicClient,
} from "viem";
import { AGENT_PAY_ABI, PAYEE_REGISTRY_ABI } from "./abis";
import {
  AGENT_PAY_ADDRESS,
  CHAIN_ID,
  CHAIN_NAME,
  PAYEE_REGISTRY_ADDRESS,
  RPC_URL,
  TUSD8_ADDRESS,
} from "./config";
import { parsePayment, type ParsedIntent } from "./parse";
import { DEMO_DAILY_CAP_TUSD8, DEMO_PAYEES } from "./seed";

export type QuoteVerdict =
  | "ok"
  | "over-cap"
  | "unknown-payee"
  | "duplicate"
  | "blocked"
  | "paused"
  | "parse-failed";

export interface Quote {
  invoiceRef: string | null;
  payeeName: string;
  /** Resolved on-chain address, or null when unregistered / not deployed. */
  payeeAddress: `0x${string}` | null;
  registered: boolean;
  /** The payer this quote was built for, or null when unknown (parse-failed). */
  payer: `0x${string}` | null;
  /** Human units, e.g. "250". */
  amount: string;
  /** Base units (6 decimals). */
  amountBaseUnits: string;
  /** Daily cap, human units. */
  dailyCap: string;
  /** Remaining cap for this payer, human units. */
  capRemaining: string;
  verdict: QuoteVerdict;
  reason: string;
  /**
   * Where the quote's figures come from:
   * - "on-chain": figures were read from the deployed contracts.
   * - "seed-demo": demo mode (no addresses in env) — seed data, not on-chain.
   * - "no-read": no on-chain read was attempted or none succeeded, so the
   *   quote must not claim an on-chain check (parse failure, refused
   *   anonymous-payer preview, registry-read failure). The one exception is
   *   a checkPayment failure: registry + cap reads succeeded there, so it
   *   stays "on-chain" even though the preview itself failed.
   */
  source: "on-chain" | "seed-demo" | "no-read";
  /**
   * Order id — the same value pay / payWithAuthorization use. Null unless
   * verdict is "ok" (L1): a blocked quote carries no executable orderId.
   */
  orderId: `0x${string}` | null;
  /**
   * keccak256(abi.encode(payer, orderId, payeeAddress, amount)) — must match
   * the receipt (see verifyPaymentReceipt). Null unless verdict is "ok".
   */
  intentHash: `0x${string}` | null;
}

export const CHAIN = {
  id: CHAIN_ID,
  name: CHAIN_NAME,
  nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
} as const;

export function getPublicClient(): PublicClient {
  return createPublicClient({ chain: CHAIN, transport: http(RPC_URL) });
}

/**
 * N10: chain-id verification on first use (L7 lived only in buildQuote;
 * any future caller of getPublicClient() bypassed it). getPublicClient()
 * itself is synchronous and cannot await a chain read, so verification
 * lives here: this async factory creates the client, reads the chain id
 * with an explicit timeout, and throws on mismatch / unreachable RPC.
 * The successful check is cached per process (first use only) — the RPC
 * URL is fixed at import time, so a later call in the same process needs
 * no re-check; a failed check is NOT cached, so the next call retries.
 * buildQuote catches the throw and turns it into a parse-failed quote.
 */
export const CHAIN_ID_TIMEOUT_MS = 10_000;
let chainIdVerified = false;

export async function getChainIdWithTimeout(
  client: PublicClient,
  timeoutMs: number = CHAIN_ID_TIMEOUT_MS,
): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      client.getChainId(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function getVerifiedPublicClient(): Promise<PublicClient> {
  const client = getPublicClient();
  if (chainIdVerified) return client;
  let actualChainId: number;
  try {
    actualChainId = await getChainIdWithTimeout(client);
  } catch (e) {
    throw new Error(
      `Could not read the chain id (${e instanceof Error ? e.message : "RPC error"}). Treated as no on-chain read — do not pay.`,
    );
  }
  if (actualChainId !== CHAIN_ID) {
    throw new Error(
      `RPC chain id mismatch: expected ${CHAIN_ID} (Aevum Testnet), got ${actualChainId}. Check NEXT_PUBLIC_RPC_URL.`,
    );
  }
  chainIdVerified = true;
  return client;
}

const BASE = 10n ** 6n;
const toHuman = (base: bigint): string => {
  const whole = base / BASE;
  const frac = base % BASE;
  return frac === 0n
    ? whole.toString()
    : `${whole}.${frac.toString().padStart(6, "0").replace(/0+$/, "")}`;
};

/**
 * Order id: keccak256(abi.encode(payer, invoiceRef ?? "", payeeName, amount)).
 * The payee name is ALWAYS a hash input, lower-cased and trimmed, so the
 * same invoice to two different payees (or the same payee spelled in a
 * different case) cannot collide or split. Deterministic by design — no
 * random salt — so duplicate detection still works.
 */
export function buildOrderId(
  payer: `0x${string}`,
  invoiceRef: string | null,
  payeeName: string,
  amountBaseUnits: bigint,
): `0x${string}` {
  return keccak256(
    encodeAbiParameters(parseAbiParameters("address, string, string, uint256"), [
      payer,
      (invoiceRef ?? "").trim().toUpperCase(),
      payeeName.trim().toLowerCase().replace(/\s+/g, " "),
      amountBaseUnits,
    ]),
  );
}

/**
 * intentHash(payer, orderId, payee, amount) =
 * keccak256(abi.encode(payer, orderId, payee, amount)) — the contract's
 * definition (spec 2). `payee` is the RESOLVED on-chain address, not the
 * name, so a payee swap changes the hash even when the name is unchanged.
 */
export function computeIntentHash(
  payer: `0x${string}`,
  orderId: `0x${string}`,
  payeeAddress: `0x${string}`,
  amountBaseUnits: bigint,
): `0x${string}` {
  return keccak256(
    encodeAbiParameters(parseAbiParameters("address, bytes32, address, uint256"), [
      payer,
      orderId,
      payeeAddress,
      amountBaseUnits,
    ]),
  );
}

/** The fields of a PaymentExecuted log, as the receipt check receives them. */
export interface PaymentReceiptEvent {
  orderId: `0x${string}`;
  payer: `0x${string}`;
  payee: `0x${string}`;
  amount: bigint | string;
  intentHash: `0x${string}`;
}

/**
 * Verify an executed payment against the approved quote (M4). Every field
 * of the PaymentExecuted event is compared — orderId, payer, payee address
 * (case-insensitive), amount (base units), and the intentHash recomputed
 * from the event's own fields — and the event's intentHash must also equal
 * the quote's. Returns the FIRST mismatch with a specific reason; a quote
 * with no orderId/intentHash (any non-"ok" verdict) cannot be verified.
 */
export function verifyPaymentReceipt(
  quote: Quote,
  event: PaymentReceiptEvent,
): { ok: boolean; reason: string } {
  if (!quote.orderId || !quote.intentHash) {
    return {
      ok: false,
      reason:
        "Quote has no orderId/intentHash (its verdict is not ok) — there is no approved quote to verify this receipt against.",
    };
  }
  // N4: validate the event shape up front — a missing / wrong-typed field
  // fails closed with "malformed event" instead of throwing TypeError on
  // an unguarded `.toLowerCase()`. (Amount is checked separately below:
  // a present-but-unparseable amount keeps its specific reason.)
  if (!event || typeof event !== "object") {
    return { ok: false, reason: "malformed event" };
  }
  const stringFields: Array<keyof PaymentReceiptEvent> = [
    "orderId",
    "payer",
    "payee",
    "intentHash",
  ];
  for (const field of stringFields) {
    const value = (event as unknown as Record<string, unknown>)[field];
    if (typeof value !== "string" || value.length === 0) {
      return { ok: false, reason: "malformed event" };
    }
  }
  if (
    event.amount === undefined ||
    event.amount === null ||
    (typeof event.amount !== "bigint" &&
      typeof event.amount !== "string" &&
      typeof event.amount !== "number")
  ) {
    return { ok: false, reason: "malformed event" };
  }
  if (event.orderId.toLowerCase() !== quote.orderId.toLowerCase()) {
    return {
      ok: false,
      reason: `orderId mismatch: receipt ${event.orderId} does not match quote ${quote.orderId}`,
    };
  }
  if (!quote.payer || event.payer.toLowerCase() !== quote.payer.toLowerCase()) {
    return {
      ok: false,
      reason: `payer mismatch: receipt payer ${event.payer} does not match quote payer ${quote.payer ?? "unknown"}`,
    };
  }
  if (
    !quote.payeeAddress ||
    event.payee.toLowerCase() !== quote.payeeAddress.toLowerCase()
  ) {
    return {
      ok: false,
      reason: `payee mismatch: receipt payee ${event.payee} does not match quote payee ${quote.payeeAddress ?? "unknown"}`,
    };
  }
  let eventAmount: bigint;
  try {
    eventAmount = BigInt(event.amount);
  } catch {
    return {
      ok: false,
      reason: `receipt amount ${String(event.amount)} is not a valid amount`,
    };
  }
  if (eventAmount.toString() !== quote.amountBaseUnits) {
    return {
      ok: false,
      reason: `amount mismatch: receipt ${eventAmount.toString()} base units does not match quote ${quote.amountBaseUnits}`,
    };
  }
  const recomputed = computeIntentHash(
    event.payer,
    event.orderId,
    event.payee,
    eventAmount,
  );
  if (recomputed.toLowerCase() !== event.intentHash.toLowerCase()) {
    return {
      ok: false,
      reason: `intentHash mismatch: receipt ${event.intentHash} does not equal the recomputed intentHash ${recomputed} for (payer, orderId, payee, amount)`,
    };
  }
  if (event.intentHash.toLowerCase() !== quote.intentHash.toLowerCase()) {
    return {
      ok: false,
      reason: `intentHash mismatch: receipt ${event.intentHash} does not match quote ${quote.intentHash}`,
    };
  }
  return {
    ok: true,
    reason:
      "Receipt matches the quote: orderId, payer, payee, amount and intentHash all agree.",
  };
}

/**
 * Map a checkPayment() reason string to a QuoteVerdict (L6). Contract
 * reasons "zero amount" and "paused" — and any unknown future reason — are
 * BLOCKS, never "parse-failed": the input parsed fine, the contract refused
 * the payment.
 */
export function mapCheckPaymentReason(reason: string): QuoteVerdict {
  switch (reason) {
    case "unknown payee":
      return "unknown-payee";
    case "over daily cap":
      return "over-cap";
    case "duplicate orderId":
      return "duplicate";
    case "paused":
      return "paused";
    default:
      return "blocked";
  }
}

/**
 * Build a quote from free text (parse + resolve + cap check in one call).
 * `payer` is the wallet address that would pay. A real payer is REQUIRED
 * in every mode (M6/N7): without one the preview would silently assume
 * zero spent and check against the zero address, so the quote is refused
 * instead — demo mode included (N7).
 */
export async function buildQuoteFromText(
  input: string,
  payer?: `0x${string}`,
  opts: { useLlm?: boolean } = {},
): Promise<Quote> {
  const parsed = await parsePayment(input, opts);
  if (!parsed.ok) {
    return {
      invoiceRef: null,
      payeeName: "",
      payeeAddress: null,
      registered: false,
      payer: null,
      amount: "",
      amountBaseUnits: "0",
      dailyCap: DEMO_DAILY_CAP_TUSD8,
      // N7: a parse failure carries no figures at all — source "no-read"
      // and capRemaining "?" in EVERY mode (demo included), never the
      // full demo cap and never "seed-demo": no read backs this quote.
      capRemaining: "?",
      verdict: "parse-failed",
      reason:
        parsed.reason === "injection-suspect"
          ? `Refused: ${parsed.detail}`
          : `Could not parse the instruction: ${parsed.detail}`,
      source: "no-read",
      orderId: null,
      intentHash: null,
    };
  }
  return buildQuote(parsed.intent, payer);
}

/**
 * N6: normalise the payee name ONCE, here in buildQuote, before both the
 * registry lookup and buildOrderId. A case-insensitive match against a
 * known demo payee is canonicalised to that payee's registered casing
 * ("acme supplies" → "Acme Supplies"); anything else passes through
 * unchanged (the on-chain registry is case-sensitive exact, so inventing a
 * casing for an unknown name would be fabrication). Exported for tests.
 */
export function canonicalizePayeeName(payeeName: string): string {
  const known = DEMO_PAYEES.find(
    (p) => p.name.toLowerCase() === payeeName.trim().toLowerCase(),
  );
  return known ? known.name : payeeName;
}

export async function buildQuote(
  intent: ParsedIntent,
  payer?: `0x${string}`,
): Promise<Quote> {
  const amountBase = BigInt(intent.amountBaseUnits);
  const payeeName = canonicalizePayeeName(intent.payeeName);
  // N7: demo ok without a payer used to mint a zero-address orderId. No
  // longer: without a payer there is no remaining-cap figure and no
  // executable order — refuse exactly like the on-chain path (parse-failed,
  // source "no-read", capRemaining "?", null ids), in demo mode too.
  if (!payer) {
    return {
      invoiceRef: intent.invoiceRef,
      payeeName,
      payeeAddress: null,
      registered: false,
      payer: null,
      amount: intent.amount,
      amountBaseUnits: intent.amountBaseUnits,
      dailyCap: "?",
      capRemaining: "?",
      verdict: "parse-failed",
      reason:
        "No payer address was supplied, so the preview cannot be run: the remaining daily cap depends on the payer. Connect a wallet (or pass a payer address) and request the quote again.",
      source: "no-read",
      orderId: null,
      intentHash: null,
    };
  }
  const effectivePayer = payer;
  const orderId = buildOrderId(
    effectivePayer,
    intent.invoiceRef,
    payeeName,
    amountBase,
  );

  // ---- Demo mode: no addresses in env (offline fallback only). -----------
  // The contracts are live on testnet since 7 Dec 2026; demo mode now only
  // means "this process is not wired to them", not "not deployed yet".
  if (!PAYEE_REGISTRY_ADDRESS || !AGENT_PAY_ADDRESS) {
    const seed = DEMO_PAYEES.find(
      (p) => p.name.toLowerCase() === payeeName.toLowerCase(),
    );
    const capBase = BigInt(DEMO_DAILY_CAP_TUSD8) * BASE;
    if (!seed) {
      return {
        invoiceRef: intent.invoiceRef,
        payeeName: payeeName,
        payeeAddress: null,
        registered: false,
        payer: effectivePayer,
        amount: intent.amount,
        amountBaseUnits: intent.amountBaseUnits,
        dailyCap: DEMO_DAILY_CAP_TUSD8,
        // M6: unknown payee — there is no remaining cap to report for this
        // payment, so "?" (not the full cap: nothing here says 1000 remains).
        capRemaining: "?",
        verdict: "unknown-payee",
        reason:
          `"${payeeName}" is not in the payee registry. ` +
          `Demo mode (offline fallback — the contracts are live on testnet, but no addresses are configured in env): only ${DEMO_PAYEES.map((p) => p.name).join(", ")} are registered.`,
        source: "seed-demo",
        orderId: null,
        intentHash: null,
      };
    }
    if (amountBase > capBase) {
      return {
        invoiceRef: intent.invoiceRef,
        payeeName: payeeName,
        payeeAddress: seed.address,
        registered: true,
        payer: effectivePayer,
        amount: intent.amount,
        amountBaseUnits: intent.amountBaseUnits,
        dailyCap: DEMO_DAILY_CAP_TUSD8,
        // M6: over-cap — nothing remains for a payment of this size, so "0",
        // not the full cap.
        capRemaining: "0",
        verdict: "over-cap",
        reason: `${intent.amount} tUSD8 exceeds the daily cap of ${DEMO_DAILY_CAP_TUSD8} tUSD8.`,
        source: "seed-demo",
        orderId: null,
        intentHash: null,
      };
    }
    return {
      invoiceRef: intent.invoiceRef,
      payeeName: payeeName,
      payeeAddress: seed.address,
      registered: true,
      payer: effectivePayer,
      amount: intent.amount,
      amountBaseUnits: intent.amountBaseUnits,
      dailyCap: DEMO_DAILY_CAP_TUSD8,
      capRemaining: toHuman(capBase - amountBase),
      verdict: "ok",
      // M6: the demo ok figure assumes zero spent today — say so.
      reason:
        "Payee registered, amount within the daily cap (demo mode: assumes zero spent today).",
      source: "seed-demo",
      orderId,
      intentHash: computeIntentHash(effectivePayer, orderId, seed.address, amountBase),
    };
  }

  // ---- On-chain mode: checkPayment() FIRST, then resolve for display. ----
  // (The no-payer refusal already ran at the top of buildQuote, in every
  // mode — see N7 — so `payer` is defined from here on.)
  // N10: the client is verified here — getVerifiedPublicClient() reads the
  // chain id (explicit 10 s timeout) and throws on mismatch / unreachable
  // RPC. The throw is caught below and becomes a parse-failed quote, never
  // an uncaught rejection; L7's old inline check is superseded by it.
  let client: PublicClient;
  try {
    client = await getVerifiedPublicClient();
  } catch (e) {
    return {
      invoiceRef: intent.invoiceRef,
      payeeName: payeeName,
      payeeAddress: null,
      registered: false,
      payer: effectivePayer,
      amount: intent.amount,
      amountBaseUnits: intent.amountBaseUnits,
      dailyCap: "?",
      capRemaining: "?",
      verdict: "parse-failed",
      reason: e instanceof Error ? e.message : "Could not verify the chain id. Treated as no on-chain read — do not pay.",
      source: "no-read",
      orderId: null,
      intentHash: null,
    };
  }
  let payeeAddress: `0x${string}` | null = null;
  let registered = false;
  try {
    const [addr, reg] = await client.readContract({
      address: PAYEE_REGISTRY_ADDRESS,
      abi: PAYEE_REGISTRY_ABI,
      functionName: "resolvePayee",
      args: [payeeName],
    });
    payeeAddress = reg ? addr : null;
    registered = reg;
  } catch (e) {
    return {
      invoiceRef: intent.invoiceRef,
      payeeName: payeeName,
      payeeAddress: null,
      registered: false,
      payer: effectivePayer,
      amount: intent.amount,
      amountBaseUnits: intent.amountBaseUnits,
      dailyCap: "?",
      capRemaining: "?",
      verdict: "parse-failed",
      reason: `Could not read the payee registry (${e instanceof Error ? e.message : "RPC error"}). Treated as unregistered — do not pay.`,
      // I6a: the registry read failed, so no on-chain data backs this quote.
      source: "no-read",
      orderId: null,
      intentHash: null,
    };
  }

  // Cap figures for the card (read live; checkPayment is the verdict source).
  let capBase = 0n;
  let remainingBase = 0n;
  let capKnown = false;
  try {
    capBase = await client.readContract({
      address: AGENT_PAY_ADDRESS,
      abi: AGENT_PAY_ABI,
      functionName: "dailyCap",
    });
    remainingBase = await client.readContract({
      address: AGENT_PAY_ADDRESS,
      abi: AGENT_PAY_ABI,
      functionName: "remainingCap",
      args: [payer],
    });
    capKnown = true;
  } catch {
    capKnown = false;
  }

  // The verdict comes from checkPayment — the same reason strings the
  // contract reverts with, without sending a transaction.
  try {
    const [ok, reason] = await client.readContract({
      address: AGENT_PAY_ADDRESS,
      abi: AGENT_PAY_ABI,
      functionName: "checkPayment",
      args: [effectivePayer, payeeName, amountBase, orderId],
    });
    if (!ok) {
      const verdict = mapCheckPaymentReason(reason);
      return {
        invoiceRef: intent.invoiceRef,
        payeeName: payeeName,
        payeeAddress,
        registered,
        payer: effectivePayer,
        amount: intent.amount,
        amountBaseUnits: intent.amountBaseUnits,
        dailyCap: capKnown ? toHuman(capBase) : "?",
        capRemaining: capKnown ? toHuman(remainingBase) : "?",
        verdict,
        reason:
          reason === "unknown payee"
            ? `"${payeeName}" is not registered in PayeeRegistry. Blocked — the contract would refuse this payment.`
            : reason === "over daily cap"
              ? `${intent.amount} tUSD8 exceeds the remaining daily cap${capKnown ? ` of ${toHuman(remainingBase)} tUSD8 (cap ${toHuman(capBase)} tUSD8)` : ""}.`
              : reason === "duplicate orderId"
                ? `This payment was already made (order ${orderId.slice(0, 18)}…). Each order is payable exactly once.`
                : `Blocked by the contract preview: ${reason}.`,
        source: "on-chain",
        orderId: null,
        intentHash: null,
      };
    }
  } catch (e) {
    return {
      invoiceRef: intent.invoiceRef,
      payeeName: payeeName,
      payeeAddress,
      registered,
      payer: effectivePayer,
      amount: intent.amount,
      amountBaseUnits: intent.amountBaseUnits,
      dailyCap: capKnown ? toHuman(capBase) : "?",
      capRemaining: capKnown ? toHuman(remainingBase) : "?",
      verdict: "parse-failed",
      reason: `Could not run the payment preview (checkPayment): ${e instanceof Error ? e.message : "RPC error"}. Do not pay until the preview succeeds.`,
      // Registry + cap reads above succeeded, so this quote is still built
      // from on-chain data even though the preview itself failed.
      source: "on-chain",
      orderId: null,
      intentHash: null,
    };
  }

  // checkPayment passed, so the payee is registered — but never fabricate
  // an intentHash for an unregistered payee if the reads disagree.
  if (!payeeAddress) {
    return {
      invoiceRef: intent.invoiceRef,
      payeeName: payeeName,
      payeeAddress,
      registered,
      payer: effectivePayer,
      amount: intent.amount,
      amountBaseUnits: intent.amountBaseUnits,
      dailyCap: capKnown ? toHuman(capBase) : "?",
      capRemaining: capKnown ? toHuman(remainingBase) : "?",
      verdict: "parse-failed",
      reason:
        "Payee resolved as unregistered after a passing payment preview — refusing to quote rather than issuing an orderId for it.",
      source: "on-chain",
      orderId: null,
      intentHash: null,
    };
  }

  return {
    invoiceRef: intent.invoiceRef,
    payeeName: payeeName,
    payeeAddress,
    registered: true,
    payer: effectivePayer,
    amount: intent.amount,
    amountBaseUnits: intent.amountBaseUnits,
    dailyCap: capKnown ? toHuman(capBase) : "?",
    capRemaining: capKnown ? toHuman(remainingBase - amountBase) : "?",
    verdict: "ok",
    reason: "Payee registered, amount within the remaining daily cap (checkPayment preview passed).",
    source: "on-chain",
    orderId,
    intentHash: computeIntentHash(effectivePayer, orderId, payeeAddress, amountBase),
  };
}

export { TUSD8_ADDRESS };
