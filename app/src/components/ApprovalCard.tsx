import type { Quote } from "@payagent/agent/quote";
import {
  AGENT_PAY_ADDRESS,
  CHAIN_ID,
  CHAIN_NAME,
  EXPLORER_URL,
  TUSD8_ADDRESS,
  explorerAddressUrl,
  explorerTxUrl,
} from "@payagent/agent/config";

/** Gas estimate for the standard path, in wei as decimal strings.
 * No live estimator is wired in yet — this stays null and the fee row shows
 * the honest unavailable state. */
export interface FeeEstimate {
  approveWei?: string;
  payWei?: string;
}

/**
 * Format a native-token fee (tQDAY, 18 decimals) from raw wei.
 * BigInt-safe — the raw integer never passes through Number. Trims trailing
 * zeros, marks truncated output approximate with "≈", and never shows a
 * rounded-to-zero amount as "0" when a real (tiny) fee exists.
 */
export function formatNativeFee(wei: bigint): string {
  const DECIMALS = 18n;
  const PRECISION = 8; // displayed decimal places
  if (wei === 0n) return "0 tQDAY";
  const unit = 10n ** DECIMALS;
  const whole = wei / unit;
  const frac = wei % unit;
  const scale = 10n ** (DECIMALS - BigInt(PRECISION));
  const shown = frac / scale;
  const remainder = frac % scale;
  if (whole === 0n && shown === 0n) return "<0.00000001 tQDAY";
  const fracStr = shown.toString().padStart(PRECISION, "0").replace(/0+$/, "");
  const approx = remainder !== 0n ? "≈" : "";
  return `${approx}${whole.toString()}${fracStr ? "." + fracStr : ""} tQDAY`;
}

export type ApprovalAction = "standard" | "gasless" | "simulate";

/**
 * Per-quote approval state machine (ChatGPT review, verified against the
 * real approve() flow in page.tsx).
 *
 * "idle" is the only state that accepts a click. Every other state disables
 * the actions, so a second click can never start a second payment for the
 * same orderId — and page.tsx holds a synchronous useRef lock as well,
 * because React state updates are async and `busy` alone cannot stop two
 * clicks landing before the re-render. The contract is the final backstop:
 * AgentPay.pay reverts AlreadyPaid for a used orderId.
 *
 * - cancelled: the user rejected the wallet signature. No transaction was
 *   sent, so this is NOT a failure — the quote stays approvable.
 * - delayed: the pay tx was broadcast but no receipt arrived in time.
 *   Never shown as failed; the quote stays locked until checkStatus()
 *   learns the outcome.
 * - rejected: Reject was pressed; Undo is available for 5 seconds, then
 *   the rejection is final (rejected_final) and a new quote is needed.
 */
export type ApprovalState =
  | "idle"
  | "processing"
  | "awaiting_wallet"
  | "awaiting_chain"
  | "success"
  | "failed"
  | "cancelled"
  | "delayed"
  | "simulated"
  | "rejected"
  | "rejected_final";

/** The human-in-the-loop card: everything about the quote, then one explicit confirm. */
export default function ApprovalCard({
  quote,
  contractsDeployed,
  busy,
  approval,
  approvalAction,
  txHash,
  approveTxHash,
  note,
  actualFeeWei,
  estimate,
  estimateError,
  statusTimeouts,
  onApprove,
  onReject,
  onUndoReject,
  onCheckStatus,
  onUnlockQuote,
  onApproveToken,
  tokenApproval,
  tokenApprovalNote,
  hasWallet,
}: {
  quote: Quote;
  contractsDeployed: boolean;
  busy: boolean;
  approval: ApprovalState;
  /** Which method the user chose (null until they click). */
  approvalAction?: ApprovalAction | null;
  txHash?: string | null;
  /** Approve-leg tx hash, once the approve tx was broadcast (M9). */
  approveTxHash?: string | null;
  note?: string | null;
  /** Summed gasUsed × effectiveGasPrice of the mined txs, in wei (decimal string). */
  actualFeeWei?: string | null;
  estimate?: FeeEstimate | null;
  estimateError?: string | null;
  /** Consecutive checkStatus timeouts on a delayed quote (L10). */
  statusTimeouts?: number;
  onApprove: (action: ApprovalAction) => void;
  onReject: () => void;
  onUndoReject: () => void;
  onCheckStatus: () => void;
  onUnlockQuote: () => void;
  /** Token-allowance step (UX deadlock fix, 7 Dec 2026): sent only when the
   *  quote is blocked for insufficient allowance. */
  onApproveToken: () => void;
  /** Token-approval tx state for this quote. */
  tokenApproval?: "idle" | "approving" | "failed";
  tokenApprovalNote?: string | null;
  /** Whether a wallet is connected — the approval must come from the payer. */
  hasWallet: boolean;
}) {
  // Rejected quotes collapse to a small summary — no transaction was sent,
  // and after 5 seconds the rejection is final (a new quote is needed).
  if (approval === "rejected" || approval === "rejected_final") {
    return (
      <div className="card">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <strong>Quote rejected</strong>
          <span className="badge">Cancelled</span>
        </div>
        <p className="note">
          No payment was sent for {quote.invoiceRef ?? "this instruction"} ({quote.amount} tUSD8 to{" "}
          {quote.payeeName || "—"}).
        </p>
        {approval === "rejected" ? (
          <div className="row">
            <button className="secondary" onClick={onUndoReject}>
              Undo rejection
            </button>
          </div>
        ) : (
          <p className="note">
            Send a new instruction if you still want to pay — a new quote will be validated first.
          </p>
        )}
      </div>
    );
  }

  // Token-allowance deadlock fix (7 Dec 2026): a quote blocked ONLY for
  // insufficient allowance is recoverable in one click — the token approval
  // is the missing step, not a reason to abandon the payment. Every other
  // block (over-cap, unknown payee, duplicate, paused, balance, invalid
  // payee, zero amount) stays blocked with no such button: checkPayment
  // returns the FIRST failing reason, so an allowance block means the
  // payee is registered, the amount is within the cap and the order is
  // not a duplicate — allowance is the sole remaining blocker.
  const needsTokenApproval =
    quote.verdict === "blocked" && /insufficient allowance/i.test(quote.reason);

  const verdictBadge =
    quote.verdict === "ok" ? (
      <span className="badge ok">Ready to approve</span>
    ) : quote.verdict === "over-cap" ? (
      <span className="badge bad">Blocked — over cap</span>
    ) : quote.verdict === "unknown-payee" ? (
      <span className="badge bad">Blocked — unknown payee</span>
    ) : quote.verdict === "duplicate" ? (
      <span className="badge bad">Blocked — already paid</span>
    ) : quote.verdict === "blocked" ? (
      <span className="badge bad">
        {needsTokenApproval ? "Blocked — insufficient allowance" : "Blocked"}
      </span>
    ) : (
      <span className="badge bad">Parse failed</span>
    );

  const stateBadge =
    approval === "processing" ? (
      <span className="badge warn">Preparing transaction</span>
    ) : approval === "awaiting_wallet" ? (
      <span className="badge warn">Awaiting signature</span>
    ) : approval === "awaiting_chain" ? (
      <span className="badge warn">Confirming</span>
    ) : approval === "success" ? (
      <span className="badge ok">Confirmed</span>
    ) : approval === "failed" ? (
      <span className="badge bad">Failed</span>
    ) : approval === "cancelled" ? (
      <span className="badge warn">
        {approveTxHash ? "Cancelled — approval on-chain, payment not sent" : "Cancelled — no transaction sent"}
      </span>
    ) : approval === "delayed" ? (
      <span className="badge warn">Confirmation delayed</span>
    ) : approval === "simulated" ? (
      <span className="badge">Simulated</span>
    ) : null;

  // "Used before" is derived, never fetched: cap − remaining-after − amount.
  // In demo mode the quote assumes zero spent, so used-before is 0 there.
  const capNum = Number(quote.dailyCap);
  const remainingNum = Number(quote.capRemaining);
  const amountNum = Number(quote.amount);
  const figuresOk =
    quote.verdict === "ok" &&
    [capNum, remainingNum, amountNum].every((n) => Number.isFinite(n)) &&
    capNum > 0;
  const usedBefore = figuresOk ? Math.max(0, capNum - remainingNum - amountNum) : null;
  const usageAfter = figuresOk ? Math.round(((capNum - remainingNum) / capNum) * 100) : null;

  // Fee row (Today spec, 6 Dec): show what actually happened, never an
  // invented amount. Before approval only an estimate ("Estimated max");
  // after execution the receipt-derived actual, kept next to the estimate
  // when both exist. A simulation has no fee and never claims chain
  // verification; gasless means the user pays 0 gas by design.
  const feeText = (): string => {
    if (approval === "simulated" || approvalAction === "simulate")
      return "No transaction sent · No network fee (simulation)";
    if (approvalAction === "gasless") {
      if (approval === "success")
        return "You paid 0 tQDAY gas · Relayer paid the network fee";
      return "You pay 0 tQDAY gas · Relayer pays network fee";
    }
    if (actualFeeWei != null) {
      const actual = formatNativeFee(BigInt(actualFeeWei));
      if (estimate?.approveWei != null || estimate?.payWei != null) {
        const estTotal =
          BigInt(estimate.approveWei ?? "0") + BigInt(estimate.payWei ?? "0");
        return `Estimated ${formatNativeFee(estTotal)} · Actual ${actual}`;
      }
      return `Actual ${actual}`;
    }
    if (estimate?.approveWei != null && estimate?.payWei != null)
      return `Estimated max · Approve ${formatNativeFee(BigInt(estimate.approveWei))} + Pay ${formatNativeFee(BigInt(estimate.payWei))} = ${formatNativeFee(BigInt(estimate.approveWei) + BigInt(estimate.payWei))}`;
    if (estimate?.payWei != null)
      return `Estimated max · Pay ${formatNativeFee(BigInt(estimate.payWei))}`;
    if (estimate?.approveWei != null)
      return `Estimated · Approve ${formatNativeFee(BigInt(estimate.approveWei))}; Pay estimate available after approval`;
    if (!contractsDeployed)
      return "Estimate unavailable · AgentPay address is not configured in this build";
    return `Estimate unavailable · ${estimateError ?? "Could not estimate this transaction"}`;
  };

  // Only idle / failed / cancelled accept a click. While a transaction is
  // in flight (or its outcome is unknown) every action stays disabled.
  const actionsOpen =
    approval === "idle" || approval === "failed" || approval === "cancelled";
  const approveLabel =
    approval === "processing"
      ? "Preparing…"
      : approval === "awaiting_wallet"
        ? "Waiting for signature…"
        : approval === "awaiting_chain"
          ? "Confirming…"
          : approval === "delayed"
            ? "Confirmation delayed"
            : approval === "failed"
              ? "Retry approval"
              : approval === "success" || approval === "simulated"
                ? "Done"
                : "Approve & pay (standard)";

  return (
    <div className="card">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <strong>Quote — please review before approving</strong>
        {stateBadge ?? verdictBadge}
      </div>
      <p className="quote-amount">
        {quote.amount} <span className="balance-unit">tUSD8</span>
      </p>
      <p className="note" style={{ margin: "2px 0 0" }}>
        Invoice {quote.invoiceRef ?? "—"} · to {quote.payeeName || "—"}
      </p>
      {approval === "processing" && (
        <p className="note">
          Preparing your payment — verifying the quote and preparing the wallet request. Please
          don&apos;t close this page.
        </p>
      )}
      {approval === "awaiting_wallet" && (
        <p className="note">
          Check your wallet — a signature request has been sent to your connected wallet. The
          payment does not move until you sign.
        </p>
      )}
      {approval === "awaiting_chain" && txHash && (
        <p className="note">
          Transaction submitted — waiting for network confirmation…
          <br />
          <a href={explorerTxUrl(txHash)} target="_blank" rel="noreferrer" className="mono">
            {txHash}
          </a>
        </p>
      )}
      {approval === "awaiting_chain" && !txHash && (
        <p className="note">
          Waiting for the relayer to submit your signed authorization — no
          transaction exists yet.
        </p>
      )}
      {approval === "delayed" && (
        <p className="note">
          Confirmation delayed — the network hasn&apos;t confirmed yet. Your transaction may still be
          processing. Don&apos;t send another payment for this quote while it is unresolved.
        </p>
      )}
      {approval === "simulated" && (
        <p className="note">
          Simulated approval — no transaction was sent, no wallet signature, nothing on-chain.
        </p>
      )}
      {approval === "success" && (
        <p className="note">Payment confirmed — the receipt is in the conversation below.</p>
      )}
      {note && (approval === "failed" || approval === "cancelled") && (
        <p className="error">{note}</p>
      )}
      {approval === "cancelled" && approveTxHash && (
        <p className="note">
          Token approval tx:{" "}
          <a href={explorerTxUrl(approveTxHash)} target="_blank" rel="noreferrer" className="mono">
            {approveTxHash}
          </a>
        </p>
      )}
      <ul className="checks">
        <li className={quote.registered ? "ok" : "bad"}>
          {quote.registered ? "✓" : "✗"} Payee registered on-chain
        </li>
        <li className={quote.verdict === "over-cap" ? "bad" : "ok"}>
          {quote.verdict === "over-cap" ? "✗" : "✓"} Within daily cap
        </li>
        <li className={quote.verdict === "duplicate" ? "bad" : "ok"}>
          {quote.verdict === "duplicate" ? "✗" : "✓"} Not a duplicate payment
        </li>
      </ul>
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
        <div className="kv-divider" aria-hidden="true" />
        <dt>Network</dt>
        <dd>
          {CHAIN_NAME} · Chain ID {CHAIN_ID}{" "}
          <a href={EXPLORER_URL} target="_blank" rel="noreferrer">
            View explorer ↗
          </a>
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
        <dt>Daily cap</dt>
        <dd>
          {quote.dailyCap} tUSD8 · remaining after this payment: {quote.capRemaining} tUSD8
        </dd>
        {figuresOk && (
          <>
            <dt>Used before payment</dt>
            <dd>{usedBefore} tUSD8</dd>
            <dt>Daily limit usage after payment</dt>
            <dd>
              {usageAfter}% of the daily cap
              <span className="usage-bar" aria-hidden="true">
                <span style={{ width: `${Math.min(usageAfter!, 100)}%` }} />
              </span>
            </dd>
          </>
        )}
        <dt>Fee</dt>
        <dd>{feeText()}</dd>
        <dt>Order ID</dt>
        <dd className="mono">{quote.orderId ? `${quote.orderId.slice(0, 18)}…` : "—"}</dd>
        <dt>Intent hash</dt>
        <dd className="mono">{quote.intentHash ? `${quote.intentHash.slice(0, 18)}…` : "—"}</dd>
        {txHash && (approval === "awaiting_chain" || approval === "failed" || approval === "delayed") && (
          <>
            <dt>Transaction</dt>
            <dd>
              <a href={explorerTxUrl(txHash)} target="_blank" rel="noreferrer" className="mono">
                {txHash.slice(0, 18)}…
              </a>
            </dd>
          </>
        )}
      </dl>
      <p className="note">{quote.reason}</p>
      <p className="note">
        The order ID is keccak256(payer, invoice, payee, amount) — the payee
        name (lowercase, trimmed) is always a hash input — so it is
        deterministic for one payer, invoice, payee and amount, and payable
        exactly once per payer. It is not secret: anyone who knows the four
        inputs can recompute it. The receipt&apos;s emitted intent hash must
        match the one above, or the amount was tampered with. Block reasons
        come from the contract&apos;s checkPayment() preview — there is no
        block event, a revert rolls logs back.
      </p>
      {/* L1 guard: approval actions render ONLY for an ok quote. Non-ok
          quotes carry orderId/intentHash null after the agent-slice change
          and must never reach approve() — the card above shows the block
          reason only, with no buttons. */}
      {quote.verdict === "ok" && (
        <>
          <div className="row">
            <button disabled={!actionsOpen || busy || !contractsDeployed} onClick={() => onApprove("standard")}>
              {approveLabel}
            </button>
            <button disabled={!actionsOpen || busy || !contractsDeployed} onClick={() => onApprove("gasless")} className="secondary">
              Pay gasless (EIP-3009)
            </button>
            <button disabled={!actionsOpen || busy} onClick={() => onReject()} className="danger">
              Reject
            </button>
            {approval === "delayed" && (
              <button disabled={busy} onClick={onCheckStatus} className="secondary">
                Check status
              </button>
            )}
            {approval === "delayed" && (statusTimeouts ?? 0) >= 3 && (
              <button disabled={busy} onClick={onUnlockQuote} className="secondary">
                Unlock quote
              </button>
            )}
          </div>
          {approval === "delayed" && (statusTimeouts ?? 0) >= 3 && (
            <p className="note" style={{ marginTop: 10 }}>
              Unlock re-checks the chain first: if the payment actually landed
              it is marked paid instead, and if the original transaction is
              still pending in the mempool the unlock is refused — unlocking
              a live transaction could send a second payment that reverts
              once the first lands. The contract&apos;s AlreadyPaid revert is
              the backstop if the original transaction lands later.
            </p>
          )}
          {!contractsDeployed && (
            <p className="note" style={{ marginTop: 10 }}>
              Execution is disabled: AgentPay is not configured in this build
              (no contract address in env). The quote above is real, but no
              transaction can be sent. You can still record a simulated
              approval below — no transaction is sent.
            </p>
          )}
          {!contractsDeployed && (
            <div className="row" style={{ marginTop: 8 }}>
              <button disabled={!actionsOpen || busy} onClick={() => onApprove("simulate")} className="secondary">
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
        <>
          <p className="note">
            Blocked by design — nothing was sent on-chain. Try a registered payee within the
            daily cap.
          </p>
          {needsTokenApproval && (
            <>
              <dl className="kv">
                <dt>Token approval</dt>
                <dd>
                  Approve {quote.amount} tUSD8 for AgentPay — a separate token
                  transaction, before the payment itself. The payment still
                  needs your approval afterwards.
                </dd>
                <dt>Token</dt>
                <dd>
                  {TUSD8_ADDRESS ? (
                    <a href={explorerAddressUrl(TUSD8_ADDRESS)} target="_blank" rel="noreferrer" className="mono">
                      tUSD8 · {TUSD8_ADDRESS}
                    </a>
                  ) : (
                    "tUSD8 (not configured)"
                  )}
                </dd>
                <dt>Spender</dt>
                <dd>
                  {AGENT_PAY_ADDRESS ? (
                    <a href={explorerAddressUrl(AGENT_PAY_ADDRESS)} target="_blank" rel="noreferrer" className="mono">
                      AgentPay · {AGENT_PAY_ADDRESS}
                    </a>
                  ) : (
                    "AgentPay (not configured)"
                  )}
                </dd>
                <dt>Amount</dt>
                <dd>{quote.amount} tUSD8</dd>
                <dt>Network</dt>
                <dd>
                  {CHAIN_NAME} · Chain ID {CHAIN_ID}
                </dd>
              </dl>
              <p className="note">
                This sends a token approval only — it does not pay anything. After it
                confirms, the quote is re-checked automatically; if it is ready, the
                normal Approve &amp; pay buttons appear.
              </p>
              <div className="row">
                <button
                  disabled={busy || !hasWallet || !contractsDeployed || tokenApproval === "approving"}
                  onClick={onApproveToken}
                >
                  {tokenApproval === "approving" ? "Approving…" : "Approve tUSD8"}
                </button>
              </div>
              {!hasWallet && (
                <p className="note">
                  Connect a test wallet first — the approval must come from the wallet
                  that will pay.
                </p>
              )}
              {tokenApproval === "failed" && tokenApprovalNote && (
                <p className="error">{tokenApprovalNote}</p>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
