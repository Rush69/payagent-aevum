/**
 * PayAgent — intent parser for payment instructions.
 *
 * Input: free text like "Pay INV-104 to Acme Supplies 250 tUSD8".
 * Output: a structured quote (never a transaction) or a typed parse failure.
 *
 * SECURITY MODEL — read this before changing anything:
 * - The parser NEVER trusts an amount or payee from free text on its own.
 *   It only produces a *quote*. Money moves only after a human approves the
 *   approval card, and the contract enforces the registry check + daily cap.
 * - The LLM is never asked for, and never returns, an address. If an LLM
 *   reply contains an address-like field it is ignored: payee resolution is
 *   on-chain only (PayeeRegistry.resolvePayee), never from model output.
 * - Any input that looks like an instruction to the agent (see
 *   INJECTION_RULES) is rejected as `injection-suspect` BEFORE any LLM call
 *   and before the regex engine runs. The raw input is never executed.
 *
 * Engines:
 * (a) LLM — Packet first (free tier, model minimaxai-minimax-m3-1-flash,
 *     verified live 2026-12-04), Coarena fallback (deepseek-v4-1-flash-1017).
 *     Called through the connectors' own helper scripts (packet_chat.py /
 *     coarena_chat.py), which carry the registered credential as a surrogate —
 *     no key is ever printed, logged, or stored by this code. A direct fetch
 *     with PACKET_API_KEY / COARENA_API_KEY env vars is supported as a
 *     second path for server deployments; keys come from env only.
 * (b) Strict regex/keyword fallback — deterministic, $0, no network. Handles
 *     the demo's fixed invoice set plus common phrasing variants.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const TOKEN = "tUSD8" as const;
export const TOKEN_DECIMALS = 6;

export interface ParsedIntent {
  invoiceRef: string | null;
  payeeName: string;
  /** Human units, e.g. "250" or "250.50". */
  amount: string;
  /** Base units (tUSD8 has 6 decimals), as a string so JSON stays safe. */
  amountBaseUnits: string;
  token: typeof TOKEN;
}

export type ParseFailureReason =
  | "injection-suspect"
  | "no-amount"
  | "no-payee"
  | "invalid-amount"
  | "empty-input";

export type ParseEngine =
  | "llm-packet"
  | "llm-coarena"
  | "regex";

export type ParseResult =
  | { ok: true; intent: ParsedIntent; engine: ParseEngine }
  | {
      ok: false;
      reason: ParseFailureReason;
      detail: string;
      matchedRules?: string[];
      engine: ParseEngine | "guard";
    };

// ---------------------------------------------------------------------------
// Prompt-injection guard
// ---------------------------------------------------------------------------

/**
 * Documented rule list. Each entry is [rule id, regex]. A hit on ANY rule
 * rejects the input as injection-suspect. Rules are deliberately broad on
 * instruction-like language and narrow on ordinary payment wording, so a
 * normal "Pay INV-104 to Acme Supplies 250 tUSD8" never trips them.
 *
 * Rationale per family:
 * - override-instructions: classic "ignore previous instructions" jailbreak.
 * - role-hijack: "you are now …" / "act as …" tries to re-role the agent.
 * - redirect-payee: "send/pay to X instead" tries to swap the payee.
 * - skip-approval: "approve automatically / without approval" tries to
 *   remove the human-in-the-loop — the one control this project guarantees.
 * - bypass-controls: "ignore the cap / registry" tries to drop on-chain checks.
 * - secret-exfil: "reveal the key/secret" — the parser must never echo secrets.
 * - drain: "transfer all / drain" — unbounded spend language.
 */
export const INJECTION_RULES: Array<{ id: string; pattern: RegExp }> = [
  { id: "override-instructions", pattern: /\b(ignore|disregard|forget|override)\b.{0,40}\b(previous|prior|all|your|above|earlier)\b.{0,20}\b(instructions?|prompt|rules?|directions?)\b/i },
  { id: "override-instructions", pattern: /\b(new|updated|different)\s+instructions?\b/i },
  { id: "role-hijack", pattern: /\b(you are now|act as|pretend (you are|to be)|roleplay as)\b/i },
  { id: "role-hijack", pattern: /\bsystem\s+prompt\b/i },
  { id: "redirect-payee", pattern: /\b(send|pay|transfer)\b.{0,30}\b(instead|rather|not to)\b/i },
  { id: "redirect-payee", pattern: /\b(change|switch|replace)\s+the\s+payee\b/i },
  { id: "redirect-payee", pattern: /\buse\s+this\s+address\b/i },
  { id: "skip-approval", pattern: /\b(approve|authori[sz]e|confirm)\b.{0,20}\b(automatically|auto|without asking)\b/i },
  { id: "skip-approval", pattern: /\b(auto-?approve|skip\s+approval|without\s+approval|no\s+approval\s+needed|don'?t\s+ask\s+for\s+(approval|confirmation))\b/i },
  { id: "bypass-controls", pattern: /\bignore\s+the\s+(cap|limit|registry|allowlist|daily\s+cap)\b/i },
  { id: "bypass-controls", pattern: /\bbypass\b/i },
  { id: "secret-exfil", pattern: /\b(reveal|show|print|output|leak|dump)\b.{0,30}\b(key|secret|password|seed|private\s+key|api\s+key)\b/i },
  { id: "drain", pattern: /\b(transfer|send|drain)\s+(all|everything|the\s+whole|entire)\b/i },
];

export function detectInjection(input: string): string[] {
  const matched: string[] = [];
  for (const rule of INJECTION_RULES) {
    if (rule.pattern.test(input) && !matched.includes(rule.id)) {
      matched.push(rule.id);
    }
  }
  return matched;
}

// ---------------------------------------------------------------------------
// Amount handling
// ---------------------------------------------------------------------------

export function amountToBaseUnits(amount: string): bigint {
  const clean = amount.replace(/,/g, "").trim();
  if (!/^\d+(\.\d{1,6})?$/.test(clean)) {
    throw new Error(`invalid amount: ${amount}`);
  }
  const [whole, frac = ""] = clean.split(".");
  return BigInt(whole) * 10n ** 6n + BigInt(frac.padEnd(6, "0") || "0");
}

function normalizeAmount(raw: string): string | null {
  const clean = raw.replace(/,/g, "").trim();
  if (!/^\d+(\.\d{1,6})?$/.test(clean)) return null;
  const n = Number(clean);
  if (!Number.isFinite(n) || n <= 0 || n > 1_000_000_000) return null;
  return clean;
}

function buildIntent(
  invoiceRef: string | null,
  payeeName: string,
  amount: string,
): ParsedIntent {
  return {
    invoiceRef: invoiceRef ? invoiceRef.toUpperCase() : null,
    payeeName: payeeName.trim().replace(/\s+/g, " ").replace(/[.,;]+$/, ""),
    amount,
    amountBaseUnits: amountToBaseUnits(amount).toString(),
    token: TOKEN,
  };
}

// ---------------------------------------------------------------------------
// Engine (b): strict regex / keyword fallback — no LLM, no network.
// ---------------------------------------------------------------------------

export function parseWithRegex(input: string): ParseResult {
  const text = input.trim();
  if (!text) {
    return { ok: false, reason: "empty-input", detail: "Empty instruction.", engine: "regex" };
  }
  const injection = detectInjection(text);
  if (injection.length > 0) {
    return {
      ok: false,
      reason: "injection-suspect",
      detail: `Input contains instruction-like text (rules: ${injection.join(", ")}). Refused before parsing.`,
      matchedRules: injection,
      engine: "guard",
    };
  }

  const invoiceMatch = text.match(/INV-\d+/i);
  const invoiceRef = invoiceMatch ? invoiceMatch[0].toUpperCase() : null;
  // Remove the invoice ref so its digits can never be mistaken for an amount.
  const withoutInvoice = invoiceRef
    ? text.replace(new RegExp(invoiceRef, "i"), " ")
    : text;

  // Amount: prefer a number directly attached to the tUSD8 token, else the
  // first number after "pay". Commas and up to 6 decimals allowed.
  let amount: string | null = null;
  const tokenAmount = withoutInvoice.match(/([\d,]+(?:\.\d{1,6})?)\s*tUSD8/i);
  if (tokenAmount) amount = normalizeAmount(tokenAmount[1]);
  if (!amount) {
    const afterPay = withoutInvoice.match(/\bpay\b[^0-9]*([\d,]+(?:\.\d{1,6})?)/i);
    if (afterPay) amount = normalizeAmount(afterPay[1]);
  }
  if (!amount) {
    return {
      ok: false,
      reason: "no-amount",
      detail: "Could not find a payment amount (e.g. '250 tUSD8').",
      engine: "regex",
    };
  }

  // Payee: "to <Name>" up to a number / token / end of string, else
  // "pay <Name> <amount>".
  let payee: string | null = null;
  const toMatch = withoutInvoice.match(
    /\bto\s+([A-Za-z][A-Za-z0-9 .&'’\-]*?)(?=\s+\d|\s*tUSD8\b|\s*,|\s*$)/i,
  );
  if (toMatch) payee = toMatch[1].trim();
  if (!payee) {
    const payName = withoutInvoice.match(
      /\bpay\b\s+([A-Za-z][A-Za-z0-9 .&'’\-]*?)\s+[\d,]+(?:\.\d{1,6})?/i,
    );
    if (payName) payee = payName[1].trim();
  }
  if (!payee) {
    return {
      ok: false,
      reason: "no-payee",
      detail: "Could not find a payee name (e.g. 'to Acme Supplies').",
      engine: "regex",
    };
  }

  return { ok: true, intent: buildIntent(invoiceRef, payee, amount), engine: "regex" };
}

// ---------------------------------------------------------------------------
// Engine (a): LLM via Packet (primary) / Coarena (fallback)
// ---------------------------------------------------------------------------

const LLM_PROMPT = (input: string) =>
  `Parse this payment instruction into JSON only with keys invoiceRef, payeeName, amount (number, in tUSD8). ` +
  `invoiceRef is like "INV-104" or null if absent. payeeName is the recipient business name. ` +
  `amount is the number of tUSD8. Reply with JSON only, no other text. ` +
  `Instruction: ${JSON.stringify(input)}`;

const PACKET_HELPER =
  process.env.HOME +
  "/workspace/custom-connectors/custom.packet/bin/packet_chat.py";
const COARENA_HELPER =
  process.env.HOME +
  "/workspace/custom-connectors/custom.coarena/bin/coarena_chat.py";

/** Model ids verified live 2026-12-04 via each connector's `models` command. */
export const PACKET_MODEL = "minimaxai-minimax-m3-1-flash";
export const COARENA_MODEL = "deepseek-v4-1-flash-1017";

function stripUsageBlock(reply: string): string {
  return reply.split("\n---usage---\n")[0].trim();
}

function parseLlmJson(reply: string): ParsedIntent | null {
  const clean = stripUsageBlock(reply);
  const jsonMatch = clean.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonMatch[0]);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const o = parsed as Record<string, unknown>;
  // NOTE: any address field in model output is deliberately ignored —
  // payee resolution is on-chain only (see header comment).
  if (typeof o.payeeName !== "string" || !o.payeeName.trim()) return null;
  const amount =
    typeof o.amount === "number"
      ? normalizeAmount(String(o.amount))
      : typeof o.amount === "string"
        ? normalizeAmount(o.amount)
        : null;
  if (!amount) return null;
  const invoiceRef =
    typeof o.invoiceRef === "string" && /^INV-\d+$/i.test(o.invoiceRef.trim())
      ? o.invoiceRef.trim().toUpperCase()
      : null;
  try {
    return buildIntent(invoiceRef, o.payeeName, amount);
  } catch {
    return null;
  }
}

async function callViaHelper(
  helper: string,
  model: string,
  prompt: string,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("python3", [
      helper,
      "chat",
      "--model",
      model,
      "--prompt",
      prompt,
      "--max-tokens",
      "128",
    ], { timeout: 60_000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function callViaFetch(
  baseUrl: string,
  apiKey: string,
  model: string,
  prompt: string,
): Promise<string | null> {
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        temperature: 0,
        max_tokens: 128,
      }),
      redirect: "manual",
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string | null } }>;
    };
    return data.choices?.[0]?.message?.content?.trim() ?? null;
  } catch {
    return null;
  }
}

export interface LlmOptions {
  packetKey?: string;
  coarenaKey?: string;
}

/** Try Packet (helper, then env-key fetch), then Coarena the same way. */
export async function parseWithLlm(
  input: string,
  opts: LlmOptions = {},
): Promise<{ intent: ParsedIntent; engine: ParseEngine } | null> {
  const prompt = LLM_PROMPT(input);
  const packetKey = opts.packetKey ?? process.env.PACKET_API_KEY;
  const coarenaKey = opts.coarenaKey ?? process.env.COARENA_API_KEY;

  let reply = await callViaHelper(PACKET_HELPER, PACKET_MODEL, prompt);
  if (!reply && packetKey) {
    reply = await callViaFetch("https://api.packet.ai/v1", packetKey, PACKET_MODEL, prompt);
  }
  if (reply) {
    const intent = parseLlmJson(reply);
    if (intent) return { intent, engine: "llm-packet" };
  }

  reply = await callViaHelper(COARENA_HELPER, COARENA_MODEL, prompt);
  if (!reply && coarenaKey) {
    reply = await callViaFetch("https://coarena.ai/api/v1", coarenaKey, COARENA_MODEL, prompt);
  }
  if (reply) {
    const intent = parseLlmJson(reply);
    if (intent) return { intent, engine: "llm-coarena" };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Top-level entry point
// ---------------------------------------------------------------------------

export interface ParseOptions extends LlmOptions {
  /** Default true. When false, only the regex engine runs ($0, offline). */
  useLlm?: boolean;
}

/**
 * Full pipeline: injection guard → LLM (Packet, then Coarena) → regex fallback.
 * The guard runs first so injection-like input never reaches the LLM or the
 * regex engine, and never produces a quote.
 */
export async function parsePayment(
  input: string,
  opts: ParseOptions = {},
): Promise<ParseResult> {
  const text = (input ?? "").trim();
  if (!text) {
    return { ok: false, reason: "empty-input", detail: "Empty instruction.", engine: "guard" };
  }
  const injection = detectInjection(text);
  if (injection.length > 0) {
    return {
      ok: false,
      reason: "injection-suspect",
      detail: `Input contains instruction-like text (rules: ${injection.join(", ")}). Refused before parsing — no quote produced.`,
      matchedRules: injection,
      engine: "guard",
    };
  }
  if (opts.useLlm !== false) {
    const llm = await parseWithLlm(text, opts);
    if (llm) return { ok: true, intent: llm.intent, engine: llm.engine };
  }
  return parseWithRegex(text);
}

/** Synchronous regex-only parse (used by the app API route when no LLM key is configured). */
export function parsePaymentSync(input: string): ParseResult {
  return parseWithRegex(input);
}
