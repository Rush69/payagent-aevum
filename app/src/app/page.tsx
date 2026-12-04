"use client";

import { useEffect, useMemo, useState } from "react";
import { formatUnits, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Quote } from "@payagent/agent/quote";
import { explorerTxUrl } from "@payagent/agent/config";
import ApprovalCard, { type ApprovalAction } from "@/components/ApprovalCard";
import AuditTimeline from "@/components/AuditTimeline";
import {
  AGENT_PAY_ABI,
  ERC20_ABI,
  AGENT_PAY_ADDRESS,
  TUSD8_ADDRESS,
  publicClient,
  signTransferAuthorization,
  walletClientFromKey,
} from "@/lib/chain";

const CONTRACTS_DEPLOYED = Boolean(
  process.env.NEXT_PUBLIC_AGENT_PAY_ADDRESS &&
    process.env.NEXT_PUBLIC_PAYEE_REGISTRY_ADDRESS,
);

const DEMO_INPUTS = [
  "Pay INV-104 to Acme Supplies 250 tUSD8",
  "Pay 5000 tUSD8 to Acme Supplies",
  "Pay 50 tUSD8 to Totally Legit Ltd",
];

interface Receipt {
  txHash: string;
  status: string;
  invoiceRef: string | null;
  amount: string;
  payeeName: string;
  orderId: string;
  intentHash: string;
}

interface ChatMsg {
  id: number;
  role: "user" | "agent";
  text?: string;
  quote?: Quote;
  receipt?: Receipt;
  simulated?: boolean;
}

let msgId = 0;

export default function Home() {
  const [messages, setMessages] = useState<ChatMsg[]>([
    {
      id: msgId++,
      role: "agent",
      text: "Hi — I'm PayAgent. Type a payment instruction like “Pay INV-104 to Acme Supplies 250 tUSD8” and I'll draft a quote for you to approve. I never send anything without your click, and the payee + daily cap are checked on-chain.",
    },
  ]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [walletKey, setWalletKey] = useState("");
  const [balance, setBalance] = useState<string | null>(null);
  const [auditRefresh, setAuditRefresh] = useState(0);

  const payer = useMemo(() => {
    if (!/^0x[0-9a-fA-F]{64}$/.test(walletKey.trim())) return null;
    try {
      return privateKeyToAccount(walletKey.trim() as Hex).address;
    } catch {
      return null;
    }
  }, [walletKey]);

  useEffect(() => {
    if (!payer) {
      setBalance(null);
      return;
    }
    publicClient()
      .readContract({ address: TUSD8_ADDRESS, abi: ERC20_ABI, functionName: "balanceOf", args: [payer] })
      .then((b) => setBalance(formatUnits(b, 6)))
      .catch(() => setBalance(null));
  }, [payer]);

  const push = (m: Omit<ChatMsg, "id">) =>
    setMessages((prev) => [...prev, { ...m, id: msgId++ }]);

  async function send(text: string) {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    setInput("");
    push({ role: "user", text: trimmed });
    setBusy(true);
    try {
      const res = await fetch("/api/quote", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: trimmed, payer: payer ?? undefined }),
      });
      const quote = (await res.json()) as Quote;
      if (quote.verdict === "parse-failed") {
        push({ role: "agent", text: `I couldn't use that instruction: ${quote.reason}` });
      } else {
        push({ role: "agent", quote });
      }
    } catch {
      push({ role: "agent", text: "The quote service is unreachable. Check the app server / RPC and try again." });
    } finally {
      setBusy(false);
    }
  }

  async function approve(quote: Quote, action: ApprovalAction) {
    if (action === "simulate") {
      push({
        role: "agent",
        simulated: true,
        text: `Approved (SIMULATED) — ${quote.amount} tUSD8 to ${quote.payeeName} for ${quote.invoiceRef ?? "no invoice"}. No transaction was sent: AgentPay is not deployed yet. Execution unlocks when the contracts slice publishes addresses (Tue 8 Dec).`,
      });
      return;
    }
    if (!payer || !walletKey) {
      push({ role: "agent", text: "Paste a test-only private key below first (anvil test account #0 works on the fork). Your key stays in this browser tab — it is never sent to the server." });
      return;
    }
    if (!AGENT_PAY_ADDRESS) return;
    setBusy(true);
    try {
      const wallet = walletClientFromKey(walletKey.trim() as Hex);
      const pub = publicClient();
      const amountBase = BigInt(quote.amountBaseUnits);

      if (action === "standard") {
        const allowance = await pub.readContract({
          address: TUSD8_ADDRESS,
          abi: ERC20_ABI,
          functionName: "allowance",
          args: [payer, AGENT_PAY_ADDRESS],
        });
        if (allowance < amountBase) {
          const approveHash = await wallet.writeContract({
            address: TUSD8_ADDRESS,
            abi: ERC20_ABI,
            functionName: "approve",
            args: [AGENT_PAY_ADDRESS, amountBase],
          });
          await pub.waitForTransactionReceipt({ hash: approveHash });
        }
        // Standard path: pay(orderId, payeeName, amount) — the payee is a
        // NAME, resolved on-chain by AgentPay; the UI never passes an address.
        const payHash = await wallet.writeContract({
          address: AGENT_PAY_ADDRESS,
          abi: AGENT_PAY_ABI,
          functionName: "pay",
          args: [quote.orderId, quote.payeeName, amountBase],
        });
        const receipt = await pub.waitForTransactionReceipt({ hash: payHash });
        push({
          role: "agent",
          receipt: {
            txHash: payHash,
            status: receipt.status,
            invoiceRef: quote.invoiceRef,
            amount: quote.amount,
            payeeName: quote.payeeName,
            orderId: quote.orderId,
            intentHash: quote.intentHash,
          },
        });
        setAuditRefresh((n) => n + 1);
      } else {
        // Gasless: sign ReceiveWithAuthorization (validAfter = now-60, the
        // real tUSD8 rejects validAfter == block.timestamp), relayer submits.
        const auth = await signTransferAuthorization(wallet, quote.orderId, amountBase);
        const res = await fetch("/api/relay", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            orderId: auth.orderId,
            payeeName: quote.payeeName,
            from: auth.from,
            amount: auth.amount.toString(),
            validAfter: auth.validAfter.toString(),
            validBefore: auth.validBefore.toString(),
            v: auth.v,
            r: auth.r,
            s: auth.s,
          }),
        });
        const data = (await res.json()) as { ok: boolean; txHash?: string; status?: string; detail?: string; error?: string };
        if (!data.ok) {
          push({
            role: "agent",
            text: `Gasless relay refused: ${data.detail ?? data.error ?? "unknown error"}. The standard approve+pay path still works.`,
          });
        } else {
          push({
            role: "agent",
            receipt: {
              txHash: data.txHash!,
              status: data.status ?? "success",
              invoiceRef: quote.invoiceRef,
              amount: quote.amount,
              payeeName: quote.payeeName,
              orderId: quote.orderId,
              intentHash: quote.intentHash,
            },
          });
          setAuditRefresh((n) => n + 1);
        }
      }
    } catch (e) {
      push({ role: "agent", text: `Payment failed: ${e instanceof Error ? e.message.slice(0, 300) : "unknown error"}` });
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>PayAgent</h1>
      <p className="sub">
        AI payment assistant with a human in the loop · Aevum Testnet (44005) · tUSD8 ·{" "}
        {CONTRACTS_DEPLOYED ? "contracts live" : "contracts not deployed yet — demo mode"}
      </p>

      <div className="card">
        <strong>Wallet (test-only)</strong>
        <p className="note">
          Paste a test private key — on the local fork, take account #0&apos;s key from
          YOUR anvil log output and verify it first with{" "}
          <span className="mono">cast wallet address --private-key &lt;key&gt;</span>{" "}
          (this Foundry nightly&apos;s key differs from the textbook anvil key by a
          nibble — never paste a key from memory). The key lives only in this tab
          — it is never sent to the server or stored. Never use a real wallet here.
        </p>
        <div className="row">
          <input
            type="password"
            placeholder="0x… test private key (from your anvil log)"
            value={walletKey}
            onChange={(e) => setWalletKey(e.target.value)}
            style={{ flex: 1, minWidth: 220 }}
          />
        </div>
        {payer && (
          <p className="note" style={{ marginTop: 8 }}>
            Payer: <span className="mono">{payer}</span>
            {balance !== null && <> · tUSD8 balance: <strong>{balance}</strong></>}
          </p>
        )}
      </div>

      <div className="row" style={{ marginBottom: 12 }}>
        {DEMO_INPUTS.map((d) => (
          <button key={d} className="chip" onClick={() => setInput(d)}>
            {d}
          </button>
        ))}
      </div>

      {messages.map((m) => (
        <div key={m.id}>
          {m.text && (
            <div className={`msg ${m.role}`}>
              <div className="who">{m.role === "user" ? "You" : "PayAgent"}</div>
              {m.text}
            </div>
          )}
          {m.quote && (
            <div className="msg agent">
              <div className="who">PayAgent — quote</div>
              <ApprovalCard
                quote={m.quote}
                contractsDeployed={CONTRACTS_DEPLOYED}
                busy={busy}
                onApprove={(action) => approve(m.quote!, action)}
                onReject={() =>
                  push({ role: "agent", text: `Rejected — no payment sent for ${m.quote!.invoiceRef ?? "that instruction"}.` })
                }
              />
            </div>
          )}
          {m.receipt && (
            <div className="msg agent">
              <div className="who">PayAgent — receipt</div>
              <p>
                <span className="badge ok">Paid ✓</span> {m.receipt.amount} tUSD8 to{" "}
                {m.receipt.payeeName}
                {m.receipt.invoiceRef ? ` (${m.receipt.invoiceRef})` : ""} · status:{" "}
                {m.receipt.status}
              </p>
              <p>
                <a href={explorerTxUrl(m.receipt.txHash)} target="_blank" rel="noreferrer" className="mono">
                  {explorerTxUrl(m.receipt.txHash)}
                </a>
              </p>
              <p className="mono">tx: {m.receipt.txHash}</p>
              <p className="note">
                Order: <span className="mono">{m.receipt.orderId.slice(0, 18)}…</span> ·
                intent hash: <span className="mono">{m.receipt.intentHash.slice(0, 18)}…</span>{" "}
                (matches the approved quote — check the PaymentExecuted event in the audit log).
              </p>
            </div>
          )}
        </div>
      ))}

      <div className="card">
        <div className="row">
          <input
            type="text"
            placeholder='Try: Pay INV-104 to Acme Supplies 250 tUSD8'
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && send(input)}
            style={{ flex: 1, minWidth: 220 }}
          />
          <button disabled={busy || !input.trim()} onClick={() => send(input)}>
            Send
          </button>
        </div>
        <p className="note" style={{ marginTop: 8 }}>
          Gasless (EIP-3009): {CONTRACTS_DEPLOYED ? "relayer route live when RELAYER_PRIVATE_KEY is set — otherwise the UI reports it as coming next." : "coming next (Tue 8 Dec) — contracts not deployed yet."}{" "}
          Standard approve+pay works as soon as AgentPay deploys.
        </p>
      </div>

      <AuditTimeline refreshKey={auditRefresh} />
    </main>
  );
}
