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
 * ORDER ID: unguessable, keccak256(abi.encode(payer, invoiceRef, amount)) —
 * the same orderId is used for checkPayment, pay, and payWithAuthorization,
 * so the executed payment provably matches the approved quote. intentHash =
 * keccak256(abi.encode(payer, orderId, amount)); the receipt's emitted
 * intentHash must equal the quote's, or the amount was tampered with.
 *
 * Reads are viem `readContract` calls over HTTPS (no WebSocket — Aevum
 * testnet RPC has none). If the contracts are not deployed yet (no address in
 * env), the builder runs in labelled DEMO mode against the seed data in
 * seed.ts so the UI demo still works; `source` says so honestly and the UI
 * must show the "offline demo data — not on-chain" label.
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
  | "parse-failed";

export interface Quote {
  invoiceRef: string | null;
  payeeName: string;
  /** Resolved on-chain address, or null when unregistered / not deployed. */
  payeeAddress: `0x${string}` | null;
  registered: boolean;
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
  /** "on-chain" once the contracts are deployed; "seed-demo" until then. */
  source: "on-chain" | "seed-demo";
  /** Unguessable order id — the same value pay / payWithAuthorization use. */
  orderId: `0x${string}`;
  /** keccak256(abi.encode(payer, orderId, amount)) — must match the receipt. */
  intentHash: `0x${string}`;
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

const BASE = 10n ** 6n;
const toHuman = (base: bigint): string => {
  const whole = base / BASE;
  const frac = base % BASE;
  return frac === 0n
    ? whole.toString()
    : `${whole}.${frac.toString().padStart(6, "0").replace(/0+$/, "")}`;
};

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;

/**
 * Unguessable order id: keccak256(abi.encode(payer, invoiceRef, amount)).
 * A sequential or guessable orderId would let anyone front-run and mark an
 * order paid (AlreadyPaid). When no invoice ref exists, the payee name +
 * amount stand in — still bound to the payer.
 */
export function buildOrderId(
  payer: `0x${string}`,
  invoiceRef: string | null,
  payeeName: string,
  amountBaseUnits: bigint,
): `0x${string}` {
  return keccak256(
    encodeAbiParameters(parseAbiParameters("address, string, uint256"), [
      payer,
      invoiceRef ?? payeeName,
      amountBaseUnits,
    ]),
  );
}

/** intentHash(payer, orderId, amount) = keccak256(abi.encode(payer, orderId, amount)). */
export function computeIntentHash(
  payer: `0x${string}`,
  orderId: `0x${string}`,
  amountBaseUnits: bigint,
): `0x${string}` {
  return keccak256(
    encodeAbiParameters(parseAbiParameters("address, bytes32, uint256"), [
      payer,
      orderId,
      amountBaseUnits,
    ]),
  );
}

/**
 * Build a quote from free text (parse + resolve + cap check in one call).
 * `payer` is the wallet address that would pay; when omitted the cap check
 * uses the demo cap with zero spent (the contract still enforces it live).
 */
export async function buildQuoteFromText(
  input: string,
  payer?: `0x${string}`,
  opts: { useLlm?: boolean } = {},
): Promise<Quote> {
  const parsed = await parsePayment(input, opts);
  if (!parsed.ok) {
    const anon = ZERO_ADDRESS;
    const orderId = buildOrderId(anon, null, "", 0n);
    return {
      invoiceRef: null,
      payeeName: "",
      payeeAddress: null,
      registered: false,
      amount: "",
      amountBaseUnits: "0",
      dailyCap: DEMO_DAILY_CAP_TUSD8,
      capRemaining: DEMO_DAILY_CAP_TUSD8,
      verdict: "parse-failed",
      reason:
        parsed.reason === "injection-suspect"
          ? `Refused: ${parsed.detail}`
          : `Could not parse the instruction: ${parsed.detail}`,
      source: PAYEE_REGISTRY_ADDRESS ? "on-chain" : "seed-demo",
      orderId,
      intentHash: computeIntentHash(anon, orderId, 0n),
    };
  }
  return buildQuote(parsed.intent, payer);
}

export async function buildQuote(
  intent: ParsedIntent,
  payer?: `0x${string}`,
): Promise<Quote> {
  const amountBase = BigInt(intent.amountBaseUnits);
  const effectivePayer = payer ?? ZERO_ADDRESS;
  const orderId = buildOrderId(
    effectivePayer,
    intent.invoiceRef,
    intent.payeeName,
    amountBase,
  );
  const intentHash = computeIntentHash(effectivePayer, orderId, amountBase);

  // ---- Demo mode: contracts not deployed yet. ---------------------------
  if (!PAYEE_REGISTRY_ADDRESS || !AGENT_PAY_ADDRESS) {
    const seed = DEMO_PAYEES.find(
      (p) => p.name.toLowerCase() === intent.payeeName.toLowerCase(),
    );
    const capBase = BigInt(DEMO_DAILY_CAP_TUSD8) * BASE;
    if (!seed) {
      return {
        invoiceRef: intent.invoiceRef,
        payeeName: intent.payeeName,
        payeeAddress: null,
        registered: false,
        amount: intent.amount,
        amountBaseUnits: intent.amountBaseUnits,
        dailyCap: DEMO_DAILY_CAP_TUSD8,
        capRemaining: DEMO_DAILY_CAP_TUSD8,
        verdict: "unknown-payee",
        reason:
          `"${intent.payeeName}" is not in the payee registry. ` +
          `Demo mode (contracts not deployed yet): only ${DEMO_PAYEES.map((p) => p.name).join(", ")} are registered.`,
        source: "seed-demo",
        orderId,
        intentHash,
      };
    }
    if (amountBase > capBase) {
      return {
        invoiceRef: intent.invoiceRef,
        payeeName: intent.payeeName,
        payeeAddress: seed.address,
        registered: true,
        amount: intent.amount,
        amountBaseUnits: intent.amountBaseUnits,
        dailyCap: DEMO_DAILY_CAP_TUSD8,
        capRemaining: DEMO_DAILY_CAP_TUSD8,
        verdict: "over-cap",
        reason: `${intent.amount} tUSD8 exceeds the daily cap of ${DEMO_DAILY_CAP_TUSD8} tUSD8.`,
        source: "seed-demo",
        orderId,
        intentHash,
      };
    }
    return {
      invoiceRef: intent.invoiceRef,
      payeeName: intent.payeeName,
      payeeAddress: seed.address,
      registered: true,
      amount: intent.amount,
      amountBaseUnits: intent.amountBaseUnits,
      dailyCap: DEMO_DAILY_CAP_TUSD8,
      capRemaining: toHuman(capBase - amountBase),
      verdict: "ok",
      reason: "Payee registered, amount within the daily cap.",
      source: "seed-demo",
      orderId,
      intentHash,
    };
  }

  // ---- On-chain mode: checkPayment() FIRST, then resolve for display. ----
  const client = getPublicClient();
  let payeeAddress: `0x${string}` | null = null;
  let registered = false;
  try {
    const [addr, reg] = await client.readContract({
      address: PAYEE_REGISTRY_ADDRESS,
      abi: PAYEE_REGISTRY_ABI,
      functionName: "resolvePayee",
      args: [intent.payeeName],
    });
    payeeAddress = reg ? addr : null;
    registered = reg;
  } catch (e) {
    return {
      invoiceRef: intent.invoiceRef,
      payeeName: intent.payeeName,
      payeeAddress: null,
      registered: false,
      amount: intent.amount,
      amountBaseUnits: intent.amountBaseUnits,
      dailyCap: "?",
      capRemaining: "?",
      verdict: "parse-failed",
      reason: `Could not read the payee registry (${e instanceof Error ? e.message : "RPC error"}). Treated as unregistered — do not pay.`,
      source: "on-chain",
      orderId,
      intentHash,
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
    remainingBase = payer
      ? await client.readContract({
          address: AGENT_PAY_ADDRESS,
          abi: AGENT_PAY_ABI,
          functionName: "remainingCap",
          args: [payer],
        })
      : capBase;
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
      args: [effectivePayer, intent.payeeName, amountBase, orderId],
    });
    if (!ok) {
      const verdict: QuoteVerdict =
        reason === "unknown payee"
          ? "unknown-payee"
          : reason === "over daily cap"
            ? "over-cap"
            : reason === "duplicate orderId"
              ? "duplicate"
              : "parse-failed";
      return {
        invoiceRef: intent.invoiceRef,
        payeeName: intent.payeeName,
        payeeAddress,
        registered,
        amount: intent.amount,
        amountBaseUnits: intent.amountBaseUnits,
        dailyCap: capKnown ? toHuman(capBase) : "?",
        capRemaining: capKnown ? toHuman(remainingBase) : "?",
        verdict,
        reason:
          reason === "unknown payee"
            ? `"${intent.payeeName}" is not registered in PayeeRegistry. Blocked — the contract would refuse this payment.`
            : reason === "over daily cap"
              ? `${intent.amount} tUSD8 exceeds the remaining daily cap${capKnown ? ` of ${toHuman(remainingBase)} tUSD8 (cap ${toHuman(capBase)} tUSD8)` : ""}.`
              : reason === "duplicate orderId"
                ? `This payment was already made (order ${orderId.slice(0, 18)}…). Each order is payable exactly once.`
                : `Blocked by the contract preview: ${reason}.`,
        source: "on-chain",
        orderId,
        intentHash,
      };
    }
  } catch (e) {
    return {
      invoiceRef: intent.invoiceRef,
      payeeName: intent.payeeName,
      payeeAddress,
      registered,
      amount: intent.amount,
      amountBaseUnits: intent.amountBaseUnits,
      dailyCap: capKnown ? toHuman(capBase) : "?",
      capRemaining: capKnown ? toHuman(remainingBase) : "?",
      verdict: "parse-failed",
      reason: `Could not run the payment preview (checkPayment): ${e instanceof Error ? e.message : "RPC error"}. Do not pay until the preview succeeds.`,
      source: "on-chain",
      orderId,
      intentHash,
    };
  }

  return {
    invoiceRef: intent.invoiceRef,
    payeeName: intent.payeeName,
    payeeAddress,
    registered: true,
    amount: intent.amount,
    amountBaseUnits: intent.amountBaseUnits,
    dailyCap: capKnown ? toHuman(capBase) : "?",
    capRemaining: capKnown ? toHuman(remainingBase - amountBase) : "?",
    verdict: "ok",
    reason: "Payee registered, amount within the remaining daily cap (checkPayment preview passed).",
    source: "on-chain",
    orderId,
    intentHash,
  };
}

export { TUSD8_ADDRESS };
