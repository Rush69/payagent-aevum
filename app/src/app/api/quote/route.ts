import { NextResponse } from "next/server";
import { buildQuoteFromText } from "@payagent/agent/quote";

/**
 * POST /api/quote { text, payer?, useLlm? }
 * Parse + on-chain payee resolve + daily-cap check → quote card object.
 * The quote is advisory: AgentPay re-checks registry + cap at execution.
 */
export async function POST(req: Request) {
  let body: { text?: string; payer?: `0x${string}`; useLlm?: boolean };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ verdict: "parse-failed", reason: "Invalid JSON body." }, { status: 400 });
  }
  if (!body.text?.trim()) {
    return NextResponse.json(
      { verdict: "parse-failed", reason: "Empty instruction." },
      { status: 400 },
    );
  }
  // L12: validate the payer format when present — a malformed payer must be
  // a 400, never a 500 from the agent's contract call.
  if (body.payer !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(body.payer)) {
    return NextResponse.json(
      { verdict: "parse-failed", reason: "Malformed payer address." },
      { status: 400 },
    );
  }
  // L12: an agent throw (RPC down, unexpected input) is a JSON 502, not a
  // bare 500 — the UI reads `verdict`/`reason` off this body.
  try {
    const quote = await buildQuoteFromText(body.text, body.payer, {
      useLlm: body.useLlm !== false,
    });
    return NextResponse.json(quote);
  } catch (e) {
    return NextResponse.json(
      {
        ok: false,
        error: "quote-unavailable",
        verdict: "parse-failed",
        reason: `Quote service temporarily unavailable: ${e instanceof Error ? e.message.slice(0, 200) : "unknown error"}`,
      },
      { status: 502 },
    );
  }
}
