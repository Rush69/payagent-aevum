import type { Quote } from "@payagent/agent/quote";
import { explorerAddressUrl } from "@payagent/agent/config";

export type ApprovalAction = "standard" | "gasless" | "simulate";

/** The human-in-the-loop card: everything about the quote, then one explicit confirm. */
export default function ApprovalCard({
  quote,
  contractsDeployed,
  busy,
  onApprove,
  onReject,
}: {
  quote: Quote;
  contractsDeployed: boolean;
  busy: boolean;
  onApprove: (action: ApprovalAction) => void;
  onReject: () => void;
}) {
  const verdictBadge =
    quote.verdict === "ok" ? (
      <span className="badge ok">Ready to approve</span>
    ) : quote.verdict === "over-cap" ? (
      <span className="badge bad">Blocked — over cap</span>
    ) : quote.verdict === "unknown-payee" ? (
      <span className="badge bad">Blocked — unknown payee</span>
    ) : quote.verdict === "duplicate" ? (
      <span className="badge bad">Blocked — already paid</span>
    ) : (
      <span className="badge bad">Parse failed</span>
    );

  return (
    <div className="card">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <strong>Quote — please review before approving</strong>
        {verdictBadge}
      </div>
      <dl className="kv">
        <dt>Invoice</dt>
        <dd>{quote.invoiceRef ?? "—"}</dd>
        <dt>Payee</dt>
        <dd>{quote.payeeName || "—"}</dd>
        <dt>Payee address</dt>
        <dd>
          {quote.payeeAddress ? (
            <a href={explorerAddressUrl(quote.payeeAddress)} target="_blank" rel="noreferrer" className="mono">
              {quote.payeeAddress}
            </a>
          ) : (
            "not resolved"
          )}
        </dd>
        <dt>Registry status</dt>
        <dd>
          {quote.registered ? (
            <span className="badge ok">Registered ✓</span>
          ) : (
            <span className="badge bad">Not registered</span>
          )}{" "}
          <span className="note">
            ({quote.source === "on-chain" ? "checked on-chain" : "offline demo data — not on-chain"})
          </span>
        </dd>
        <dt>Amount</dt>
        <dd>
          <strong>{quote.amount} tUSD8</strong>
        </dd>
        <dt>Daily cap</dt>
        <dd>
          {quote.dailyCap} tUSD8 · remaining after this payment: {quote.capRemaining} tUSD8
        </dd>
        <dt>Order ID</dt>
        <dd className="mono">{quote.orderId.slice(0, 18)}…</dd>
        <dt>Intent hash</dt>
        <dd className="mono">{quote.intentHash.slice(0, 18)}…</dd>
      </dl>
      <p className="note">{quote.reason}</p>
      <p className="note">
        The order ID is keccak256(payer, invoice, amount) — unguessable, payable exactly
        once. The receipt&apos;s emitted intent hash must match the one above, or the
        amount was tampered with. Block reasons come from the contract&apos;s checkPayment()
        preview — there is no block event, a revert rolls logs back.
      </p>
      {quote.verdict === "ok" && (
        <>
          <div className="row">
            <button disabled={busy || !contractsDeployed} onClick={() => onApprove("standard")}>
              Approve &amp; pay (standard)
            </button>
            <button disabled={busy || !contractsDeployed} onClick={() => onApprove("gasless")} className="secondary">
              Pay gasless (EIP-3009)
            </button>
            <button disabled={busy} onClick={() => onReject()} className="danger">
              Reject
            </button>
          </div>
          {!contractsDeployed && (
            <p className="note" style={{ marginTop: 10 }}>
              Execution is disabled: AgentPay is not deployed yet (due Tue 8 Dec). The quote
              above is real, but no transaction can be sent until the contracts slice publishes
              addresses. You can still record a simulated approval below — no transaction is sent.
            </p>
          )}
          {!contractsDeployed && (
            <div className="row" style={{ marginTop: 8 }}>
              <button disabled={busy} onClick={() => onApprove("simulate")} className="secondary">
                Simulate approval (no tx sent)
              </button>
            </div>
          )}
          <p className="note" style={{ marginTop: 10 }}>
            Standard: approve tUSD8, then AgentPay.pay — you sign both. Gasless: you sign an
            EIP-3009 authorization (1-hour window); the relayer submits it. The agent never
            holds your key and never sends anything without this click.
          </p>
        </>
      )}
      {quote.verdict !== "ok" && (
        <p className="note">
          Blocked by design — nothing was sent on-chain. Try a registered payee within the
          daily cap.
        </p>
      )}
    </div>
  );
}
