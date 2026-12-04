import { NextResponse } from "next/server";
import { parsePayment } from "@payagent/agent/parse";

/**
 * POST /api/parse { text, useLlm? }
 * Runs the injection guard → LLM (Packet, then Coarena) → regex fallback.
 * On this VM the LLM is reached through the connectors' helper scripts
 * (surrogate credential, no key in code); with PACKET_API_KEY / COARENA_API_KEY
 * set, the agent also tries a direct fetch. Without either, the deterministic
 * regex fallback answers — the route never fails just because the LLM is down.
 */
export async function POST(req: Request) {
  let body: { text?: string; useLlm?: boolean };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ ok: false, reason: "empty-input", detail: "Invalid JSON body." }, { status: 400 });
  }
  const result = await parsePayment(body.text ?? "", {
    useLlm: body.useLlm !== false,
  });
  return NextResponse.json(result);
}
