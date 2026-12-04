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
  const quote = await buildQuoteFromText(body.text, body.payer, {
    useLlm: body.useLlm !== false,
  });
  return NextResponse.json(quote);
}
