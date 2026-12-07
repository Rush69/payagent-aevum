"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  decodeEventLog,
  encodeAbiParameters,
  formatUnits,
  keccak256,
  parseAbiParameters,
  UserRejectedRequestError,
  WaitForTransactionReceiptTimeoutError,
  type Hex,
  type Log,
} from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import type { Quote } from "@payagent/agent/quote";
import { explorerTxUrl } from "@payagent/agent/config";
import ApprovalCard, { type ApprovalAction, type ApprovalState } from "@/components/ApprovalCard";
import AuditTimeline from "@/components/AuditTimeline";
import {
  AGENT_PAY_ABI,
  ERC20_ABI,
  AGENT_PAY_ADDRESS,
  TUSD8_ADDRESS,
  assertChainId,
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

// Stage labels shown while /api/quote is in flight. They name the real
// server pipeline in order (parse → resolve payee → cap check → quote) —
// the client rotates them on a timer only because the quote arrives as one
// response and the sub-stages cannot be observed from here.
const BUSY_STAGES = [
  "Understanding your request…",
  "Validating recipient…",
  "Checking daily cap…",
  "Preparing payment quote…",
];

// Local time per browser preference, e.g. "10:42 AM".
const timeLabel = (ts: number) =>
  new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(ts));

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
  /** Per-quote approval state (the card's state machine). */
  approval?: ApprovalState;
  /** Which method the user chose for this quote (null until they click). */
  approvalAction?: ApprovalAction | null;
  /** Broadcast tx hash, once one exists. */
  txHash?: string;
  /** Approve-leg tx hash, once the approve tx was broadcast (M9/L9) — the
   *  LATEST one; the full list is approveTxHashes (N5). */
  approveTxHash?: string;
  /** All approve-leg tx hashes for this quote, in broadcast order (N5) —
   *  append-only: a retry's fresh approve never overwrites the earlier
   *  hash, so a later-mined earlier approve fee can still be recovered. */
  approveTxHashes?: string[];
  /** Consecutive checkStatus timeouts on a delayed quote (L10). */
  statusTimeouts?: number;
  /** Error / status detail for failed / cancelled / delayed. */
  approvalNote?: string;
  /** Summed gasUsed × effectiveGasPrice of the mined txs, in wei (decimal string). */
  actualFeeWei?: string | null;
  /** Approve-leg fee, kept aside until the pay leg lands (delayed case) —
   *  the SUM of the mined fees of approveFeeHashes (N5). */
  approveFeeWei?: string | null;
  /** Approve tx hashes whose mined fee is already included in
   *  approveFeeWei (N5) — a fee is counted at most once. */
  approveFeeHashes?: string[];
  /** Local creation time, for the timestamp + 5-minute grouping. */
  createdAt: number;
  /** User messages only: the server has received the instruction. */
  sent?: boolean;
  /** Agent quote messages: the original instruction text, so a blocked
   *  quote can be re-fetched after a token approval (same inputs →
   *  deterministic orderId, so the refreshed quote is the same payment). */
  instruction?: string;
  /** Token-allowance step state for this quote (UX deadlock fix). */
  tokenApproval?: "idle" | "approving" | "failed";
  /** Error / status detail for a failed token approval. */
  tokenApprovalNote?: string | null;
}

let msgId = 0;

function IconHome() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 11l9-8 9 8" /><path d="M5 10v10h14V10" /></svg>
  );
}
function IconWallet() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="6" width="18" height="14" rx="2" /><path d="M3 10h18" /><circle cx="17" cy="15" r="1" fill="currentColor" stroke="none" /></svg>
  );
}
function IconActivity() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 12h4l3 8 4-16 3 8h4" /></svg>
  );
}
function IconReceive() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3v12" /><path d="M8 11l4 4 4-4" /><path d="M4 21h16" /></svg>
  );
}
function IconSend() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M22 2L11 13" /><path d="M22 2l-7 20-4-9-9-4 20-7z" /></svg>
  );
}
function IconShield() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3l7 3v5c0 5-3.5 8-7 9-3.5-1-7-4-7-9V6l7-3z" /><path d="M9 12l2 2 4-4" /></svg>
  );
}

export default function Home() {
  const [messages, setMessages] = useState<ChatMsg[]>([
    {
      id: msgId++,
      role: "agent",
      createdAt: Date.now(),
      text: "Hi — I'm PayAgent. Type a payment instruction like “Pay INV-104 to Acme Supplies 250 tUSD8” and I'll draft a quote for you to approve. I never send anything without your click, and the payee + daily cap are checked on-chain.",
    },
  ]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [walletKey, setWalletKey] = useState("");
  const [balance, setBalance] = useState<string | null>(null);
  const [auditRefresh, setAuditRefresh] = useState(0);
  const [copied, setCopied] = useState(false);
  const [busyStage, setBusyStage] = useState<string | null>(null);
  const stageTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  // OrderIds with a payment in flight — the synchronous double-click lock.
  // React state updates are async, so `busy` alone cannot stop two clicks
  // landing before the re-render. The contract is the final backstop
  // (AgentPay.pay reverts AlreadyPaid), but the lock stops the second
  // transaction from being sent at all. A delayed tx keeps its lock until
  // checkStatus() learns the outcome.
  const approvalLocks = useRef(new Set<string>());
  // Reject Undo timers, keyed by message id (5 s window, then final).
  const rejectTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const chatInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => () => {
    if (stageTimer.current) clearInterval(stageTimer.current);
    rejectTimers.current.forEach((t) => clearTimeout(t));
  }, []);

  // Auto-scroll (Today spec, adapted: our page scrolls as a whole, so the
  // rules run against window scroll, not an inner viewport). Follow the
  // newest message when near the bottom (≤96px) or after the user sends;
  // never move the viewport while the user reads older messages — show a
  // "New messages ↓" button instead.
  const stickToBottom = useRef(true);
  const [showNewMessages, setShowNewMessages] = useState(false);
  const prevMsgCount = useRef(messages.length);
  const prefersReducedMotion = useMemo(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    [],
  );

  useEffect(() => {
    const onScroll = () => {
      const nearBottom =
        document.documentElement.scrollHeight - window.scrollY - window.innerHeight <= 96;
      stickToBottom.current = nearBottom;
      if (nearBottom) setShowNewMessages(false);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    const added = messages.length > prevMsgCount.current;
    prevMsgCount.current = messages.length;
    if (!added) return;
    if (stickToBottom.current) {
      window.scrollTo({
        top: document.documentElement.scrollHeight,
        behavior: prefersReducedMotion ? "auto" : "smooth",
      });
    } else {
      setShowNewMessages(true);
    }
  }, [messages, prefersReducedMotion]);

  function setQuoteState(
    id: number,
    patch: Partial<
      Pick<
        ChatMsg,
        "approval" | "approvalAction" | "txHash" | "approveTxHash" | "approveTxHashes" | "statusTimeouts" | "approvalNote" | "actualFeeWei" | "approveFeeWei" | "approveFeeHashes" | "tokenApproval" | "tokenApprovalNote" | "quote"
      >
    >,
  ) {
    setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, ...patch } : m)));
  }

  // A wallet signature rejection is not a payment failure — nothing was
  // sent. Some wallets throw a plain 4001 error instead of viem's class.
  function isUserRejection(e: unknown): boolean {
    if (e instanceof UserRejectedRequestError) return true;
    const msg = e instanceof Error ? e.message : "";
    return /user rejected|rejected the request|4001/.test(msg);
  }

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

  const push = (m: Omit<ChatMsg, "id" | "createdAt">): number => {
    const id = msgId++;
    setMessages((prev) => [...prev, { ...m, id, createdAt: Date.now() }]);
    return id;
  };

  async function send(text: string) {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    setInput("");
    // The user just sent — always follow the newest message (Today spec:
    // "after the user sends their own message" is its own trigger).
    stickToBottom.current = true;
    setShowNewMessages(false);
    const userMsgId = push({ role: "user", text: trimmed });
    setBusy(true);
    let stage = 0;
    setBusyStage(BUSY_STAGES[0]);
    stageTimer.current = setInterval(() => {
      stage = Math.min(stage + 1, BUSY_STAGES.length - 1);
      setBusyStage(BUSY_STAGES[stage]);
    }, 900);
    try {
      const res = await fetch("/api/quote", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: trimmed, payer: payer ?? undefined }),
      });
      const quote = (await res.json()) as Quote;
      // The server has received the instruction — only now may the user
      // message show "Sent" (Today spec: show events, not assumptions).
      setMessages((prev) =>
        prev.map((mm) => (mm.id === userMsgId ? { ...mm, sent: true } : mm)),
      );
      if (quote.verdict === "parse-failed") {
        push({ role: "agent", text: `I couldn't use that instruction: ${quote.reason}` });
      } else {
        push({ role: "agent", quote, instruction: trimmed });
      }
    } catch {
      push({ role: "agent", text: "The quote service is unreachable. Check the app server / RPC and try again." });
    } finally {
      if (stageTimer.current) clearInterval(stageTimer.current);
      stageTimer.current = null;
      setBusyStage(null);
      setBusy(false);
    }
  }

  // Receipt verification — the shared-spec verifyPaymentReceipt(quote, event)
  // from @payagent/agent/quote (M4). It cannot be imported here: that module
  // imports agent/parse.ts, which imports node:child_process, so bundling it
  // into this client component would break `next build`. This local
  // implementation performs the IDENTICAL comparison, in the same order and
  // with the same mismatch reasons: orderId, payer (against the quote's
  // payer), payee address, amount in base units, and the intentHash
  // recomputed from the event's own fields (keccak256(payer, orderId,
  // payee, amount)) plus the quote's intentHash. A success is only claimed
  // when this returns ok; anything else is surfaced as a failure, never as
  // a confirmed payment. If the agent export is ever exposed from a
  // client-safe module, delegate to it instead of this mirror.
  function verifyReceiptLogs(
    quote: Quote,
    logs: Log[],
  ): { ok: boolean; reason: string } {
    for (const log of logs) {
      if (log.address.toLowerCase() !== AGENT_PAY_ADDRESS?.toLowerCase()) continue;
      if (log.topics.length === 0) continue;
      let decoded;
      try {
        decoded = decodeEventLog({ abi: AGENT_PAY_ABI, data: log.data, topics: log.topics });
      } catch {
        continue; // Not an AgentPay event — try the next log.
      }
      if (decoded.eventName !== "PaymentExecuted") continue;
      const event = decoded.args;
      if (!quote.orderId || !quote.intentHash) {
        return { ok: false, reason: "Quote has no orderId/intentHash (its verdict is not ok) — there is no approved quote to verify this receipt against." };
      }
      if (event.orderId.toLowerCase() !== quote.orderId.toLowerCase()) {
        return { ok: false, reason: `orderId mismatch: receipt ${event.orderId} does not match quote ${quote.orderId}` };
      }
      if (!quote.payer || event.payer.toLowerCase() !== quote.payer.toLowerCase()) {
        return { ok: false, reason: `payer mismatch: receipt payer ${event.payer} does not match quote payer ${quote.payer ?? "unknown"}` };
      }
      if (!quote.payeeAddress || event.payee.toLowerCase() !== quote.payeeAddress.toLowerCase()) {
        return { ok: false, reason: `payee mismatch: receipt payee ${event.payee} does not match quote payee ${quote.payeeAddress ?? "unknown"}` };
      }
      if (event.amount.toString() !== quote.amountBaseUnits) {
        return { ok: false, reason: `amount mismatch: receipt ${event.amount.toString()} base units does not match quote ${quote.amountBaseUnits}` };
      }
      const recomputed = keccak256(
        encodeAbiParameters(parseAbiParameters("address, bytes32, address, uint256"), [
          event.payer,
          event.orderId,
          event.payee,
          event.amount,
        ]),
      );
      if (recomputed.toLowerCase() !== event.intentHash.toLowerCase()) {
        return { ok: false, reason: `intentHash mismatch: receipt ${event.intentHash} does not equal the recomputed intentHash ${recomputed} for (payer, orderId, payee, amount)` };
      }
      if (event.intentHash.toLowerCase() !== quote.intentHash.toLowerCase()) {
        return { ok: false, reason: `intentHash mismatch: receipt ${event.intentHash} does not match quote ${quote.intentHash}` };
      }
      return { ok: true, reason: "Receipt matches the quote: orderId, payer, payee, amount and intentHash all agree." };
    }
    return { ok: false, reason: "No PaymentExecuted event found in the transaction receipt." };
  }

  // N5 (replaces the L9 single-hash re-poll): a quote can accumulate
  // SEVERAL approve txs — attempt 1's approve may time out, a retry may
  // broadcast attempt 2's, and attempt 1 may still mine later. Every
  // mined approve fee is real spend and belongs in the summed actual fee,
  // so the hashes live in a LIST (approveTxHashes, append-only) and the
  // fee of each hash is counted at most once (approveFeeHashes).
  //
  // The old code overwrote approveTxHash on a fresh approve AND reset the
  // persisted fee to null — which dropped a legitimately spent earlier
  // approve fee from the total (and forgot the earlier hash entirely).
  // The reset is gone: per-hash counting is what prevents double-counting
  // now, so a fresh approve appends its hash and leaves already-counted
  // fees untouched. approveFeeWei (state) is always the SUM of the fees
  // of approveFeeHashes, or null while none has been counted yet.
  //
  // Returns the total counted approve fee for this quote (0n while none
  // counted) plus the counted-hash list, and persists any newly-mined
  // fees in state. Hashes still unmined are left uncounted; a later call
  // retries them.
  async function recoverApproveFees(msgId: number): Promise<{ total: bigint; counted: string[] }> {
    const prior = messages.find((mm) => mm.id === msgId);
    const hashes = prior?.approveTxHashes ?? (prior?.approveTxHash ? [prior.approveTxHash] : []);
    const counted = [...(prior?.approveFeeHashes ?? [])];
    let total = BigInt(prior?.approveFeeWei ?? "0");
    const newly: string[] = [];
    for (const h of hashes) {
      if (counted.includes(h)) continue;
      try {
        const r = await publicClient().getTransactionReceipt({ hash: h as Hex });
        total += r.gasUsed * r.effectiveGasPrice;
        newly.push(h);
      } catch {
        // Still unmined (or dropped) — leave uncounted; a later re-poll retries it.
      }
    }
    if (newly.length > 0) {
      const nextCounted = [...counted, ...newly];
      setQuoteState(msgId, { approveFeeWei: total.toString(), approveFeeHashes: nextCounted });
      return { total, counted: nextCounted };
    }
    return { total, counted };
  }

  async function approve(msgId: number, quote: Quote, action: ApprovalAction) {
    // L1 guard: only an ok quote is executable (non-ok quotes carry
    // orderId/intentHash null after the agent-slice change). The card hides
    // the buttons for non-ok quotes; this is the backstop.
    if (quote.verdict !== "ok" || !quote.orderId || !quote.intentHash) {
      push({ role: "agent", text: "This quote can't be approved — it was blocked or is incomplete. Send a new instruction for a fresh quote." });
      return;
    }
    // Synchronous lock, acquired before any await: two clicks before the
    // re-render both see `busy === false`; the lock closes that race.
    if (approvalLocks.current.has(quote.orderId)) return;
    approvalLocks.current.add(quote.orderId);
    // A delayed tx keeps its lock until checkStatus() learns the outcome.
    let keepLock = false;
    // Approve-leg fee (standard path), summed with the pay leg's fee once
    // the payment lands — the card shows the summed actual fee.
    let approveFeeWei = 0n;
    // M9: which leg is active — the rejection handler below needs to know
    // whether an approve tx was already broadcast when the user cancelled.
    let leg: "approve" | "pay" = "approve";
    // Approve tx hash, mirrored locally so the catch can tell whether an
    // approve was broadcast even before state re-renders.
    let approveTxHash: string | undefined;
    // L8: approve-leg fee carried across attempts (persisted by a previous
    // attempt), so a retry-success shows the full spend, not just this
    // attempt's pay leg. N5: this is the SUM of all counted approve fees,
    // and countedApproveHashes is the list of hashes already in that sum
    // (kept in sync with state by recoverApproveFees).
    let carriedApproveFeeWei = 0n;
    let countedApproveHashes: string[] = [];
    // Record which method the user chose — the card's fee row depends on it.
    setQuoteState(msgId, { approvalAction: action });
    try {
      if (action === "simulate") {
        setQuoteState(msgId, { approval: "simulated" });
        push({
          role: "agent",
          simulated: true,
          text: `Approved (SIMULATED) — ${quote.amount} tUSD8 to ${quote.payeeName} for ${quote.invoiceRef ?? "no invoice"}. No transaction was sent: this is a simulation only — the contracts are live on testnet, but a simulation never touches the chain.`,
        });
        return;
      }
      if (!payer || !walletKey) {
        push({ role: "agent", text: "Connect a test wallet first (the button in the Wallet card) — or paste a test-only key under Local fork testing. Your key stays in this browser tab — it is never sent to the server." });
        return;
      }
      // A quote is built for one payer: its orderId/intentHash bind that
      // payer. Approving a quote built for another wallet (or anonymously,
      // before any wallet was connected) would execute fine, but its receipt
      // could never verify against the quote — refuse before anything is
      // sent and ask for a fresh quote for this wallet.
      if (quote.payer && quote.payer.toLowerCase() !== payer.toLowerCase()) {
        push({ role: "agent", text: "This quote was built for a different wallet — send the instruction again and I'll build a fresh quote for your connected wallet." });
        return;
      }
      if (!AGENT_PAY_ADDRESS) return;
      setBusy(true);
      setQuoteState(msgId, { approval: "processing", approvalNote: undefined });
      setBusyStage("Preparing transaction…");
      const wallet = walletClientFromKey(walletKey.trim() as Hex);
      const pub = publicClient();
      // L7: verify the RPC is Aevum Testnet before any read or transaction.
      try {
        await assertChainId();
      } catch (e) {
        push({ role: "agent", text: `Stopped: ${e instanceof Error ? e.message : "could not verify the chain id"}. No transaction was sent.` });
        setQuoteState(msgId, { approval: "failed", approvalNote: "Chain id could not be verified — no transaction was sent." });
        return;
      }
      const amountBase = BigInt(quote.amountBaseUnits);

      if (action === "standard") {
        // L8/L9/N5: carry the approve fees persisted by previous attempts.
        // Re-poll EVERY approve hash that has no fee counted yet — a mined
        // approve is simply reused, because the allowance check below sees
        // it, and its fee belongs in the summed total.
        const recovery = await recoverApproveFees(msgId);
        carriedApproveFeeWei = recovery.total;
        countedApproveHashes = recovery.counted;
        const allowance = await pub.readContract({
          address: TUSD8_ADDRESS,
          abi: ERC20_ABI,
          functionName: "allowance",
          args: [payer, AGENT_PAY_ADDRESS],
        });
        if (allowance < amountBase) {
          leg = "approve";
          setQuoteState(msgId, { approval: "awaiting_wallet" });
          setBusyStage("Waiting for wallet signature…");
          const approveHash = await wallet.writeContract({
            address: TUSD8_ADDRESS,
            abi: ERC20_ABI,
            functionName: "approve",
            args: [AGENT_PAY_ADDRESS, amountBase],
          });
          // M9: the approve tx is broadcast — persist its hash at once, so a
          // later rejection (or timeout) still knows an approval is on-chain.
          // N5: APPEND the hash to the list, never overwrite it — the
          // previous approve hash stays so its fee can still be recovered
          // if it mines later. No fee reset either: already-counted approve
          // fees are real spend and stay in the total; per-hash counting
          // (recoverApproveFees) is what stops double-counting.
          approveTxHash = approveHash;
          const priorHashes = messages.find((mm) => mm.id === msgId)?.approveTxHashes ?? [];
          setQuoteState(msgId, {
            approveTxHash: approveHash,
            approveTxHashes: priorHashes.includes(approveHash)
              ? priorHashes
              : [...priorHashes, approveHash],
          });
          try {
            const approveReceipt = await pub.waitForTransactionReceipt({ hash: approveHash });
            // M10: a reverted approve must never lead to a doomed pay tx.
            if (approveReceipt.status === "reverted") {
              setQuoteState(msgId, {
                approval: "failed",
                approvalNote: "Token approval reverted on-chain; payment never started.",
              });
              push({ role: "agent", text: "The token approval reverted on-chain. The payment never started — no payment was sent. Review the details and retry." });
              return;
            }
            // Keep the approve leg's fee aside — the card shows the summed
            // actual fee only once the pay leg lands (or checkStatus()
            // resolves a delayed pay tx). N5: fold this leg's fee into the
            // persisted SUM (carried fees from earlier attempts stay) and
            // mark this hash counted, so a later retry never adds it twice.
            approveFeeWei =
              approveReceipt.gasUsed * approveReceipt.effectiveGasPrice;
            setQuoteState(msgId, {
              approveFeeWei: (carriedApproveFeeWei + approveFeeWei).toString(),
              approveFeeHashes: [...countedApproveHashes, approveHash],
            });
          } catch (e) {
            if (e instanceof WaitForTransactionReceiptTimeoutError) {
              // The approval tx may or may not have landed; the pay step
              // never started, so no payment was sent. Retry re-checks the
              // allowance first, so a landed approval is simply reused.
              setQuoteState(msgId, {
                approval: "failed",
                approvalNote:
                  "The token approval timed out — the payment itself never started. No payment was sent. You can retry; the allowance is re-checked first.",
              });
              push({ role: "agent", text: "The token approval timed out before confirmation. No payment was sent — retrying is safe, the allowance is checked again first." });
              return;
            }
            throw e;
          }
        }
        // Standard path: pay(orderId, payeeName, amount) — the payee is a
        // NAME, resolved on-chain by AgentPay; the UI never passes an address.
        leg = "pay";
        setQuoteState(msgId, { approval: "awaiting_wallet" });
        setBusyStage("Waiting for wallet signature…");
        const payHash = await wallet.writeContract({
          address: AGENT_PAY_ADDRESS,
          abi: AGENT_PAY_ABI,
          functionName: "pay",
          args: [quote.orderId, quote.payeeName, amountBase],
        });
        setQuoteState(msgId, { approval: "awaiting_chain", txHash: payHash });
        setBusyStage("Waiting for network confirmation…");
        try {
          const receipt = await pub.waitForTransactionReceipt({ hash: payHash });
          if (receipt.status === "reverted") {
            setQuoteState(msgId, {
              approval: "failed",
              approvalNote: "Transaction reverted on-chain. No successful payment was recorded.",
            });
            push({ role: "agent", text: `Payment reverted on-chain (tx ${payHash}). No successful payment was recorded. Review the details and retry — a new attempt re-validates the quote first.` });
            return;
          }
          // Receipt verification (spec §3): only claim success when the
          // PaymentExecuted event matches the approved quote.
          const verified = verifyReceiptLogs(quote, receipt.logs);
          if (!verified.ok) {
            setQuoteState(msgId, {
              approval: "failed",
              approvalNote: `Payment receipt could not be verified: ${verified.reason}`,
            });
            push({ role: "agent", text: `The payment transaction confirmed on-chain (tx ${payHash}), but its receipt does not match the approved quote: ${verified.reason} It is NOT shown as a successful payment — check the transaction before retrying.` });
            return;
          }
          setQuoteState(msgId, {
            approval: "success",
            actualFeeWei: (carriedApproveFeeWei + approveFeeWei + receipt.gasUsed * receipt.effectiveGasPrice).toString(),
          });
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
        } catch (e) {
          if (e instanceof WaitForTransactionReceiptTimeoutError) {
            // The most dangerous edge case: the tx may still be processing.
            // Never call it failed — park it as delayed and keep the quote
            // locked until checkStatus() learns the outcome.
            keepLock = true;
            setQuoteState(msgId, {
              approval: "delayed",
              approvalNote: "The network hasn't confirmed yet. Your transaction may still be processing.",
            });
            push({ role: "agent", text: `Confirmation delayed for tx ${payHash}. I'm still checking its status — please don't send another payment for this quote while it is unresolved.` });
            return;
          }
          throw e;
        }
      } else {
        // Gasless: sign ReceiveWithAuthorization (validAfter = now-60, the
        // real tUSD8 rejects validAfter == block.timestamp), relayer submits.
        // Signing is local (the key is in-tab), so there is no wallet prompt.
        leg = "pay";
        // I3: explicit in-flight state while the relay is awaited — the card
        // no longer sits at idle during the relay call.
        setQuoteState(msgId, { approval: "awaiting_chain" });
        setBusyStage("Waiting for the relayer…");
        if (!quote.payeeAddress) {
          throw new Error("Quote has no resolved payee address — cannot sign a gasless authorization.");
        }
        const auth = await signTransferAuthorization(wallet, quote.orderId, amountBase, quote.payeeAddress);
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
          setQuoteState(msgId, {
            approval: "failed",
            approvalNote: `Gasless relay refused: ${data.detail ?? data.error ?? "unknown error"}.`,
          });
          push({
            role: "agent",
            text: `Gasless relay refused: ${data.detail ?? data.error ?? "unknown error"}. The standard approve+pay path still works.`,
          });
        } else if (data.status && data.status !== "success") {
          setQuoteState(msgId, {
            approval: "failed",
            txHash: data.txHash ?? undefined,
            approvalNote: "The relayer's transaction reverted on-chain. No successful payment was recorded.",
          });
          push({
            role: "agent",
            text: `Gasless payment reverted on-chain${data.txHash ? ` (tx ${data.txHash})` : ""}. No successful payment was recorded.`,
          });
        } else if (!data.status) {
          // N3: a missing status is NOT defaulted to "success" — the relay
          // omitted the receipt status, so the outcome is unknown and the
          // payment is not shown as confirmed.
          setQuoteState(msgId, {
            approval: "failed",
            txHash: data.txHash ?? undefined,
            approvalNote: "The relayer reported success but returned no receipt status. The payment is not shown as confirmed — check the audit log before retrying.",
          });
          push({
            role: "agent",
            text: "The relayer reported success but returned no receipt status, so the payment is not shown as confirmed. Check the audit log before retrying.",
          });
        } else if (!data.txHash) {
          // I3: never trust a bare ok — a missing hash is a relay failure,
          // not a confirmed payment.
          setQuoteState(msgId, {
            approval: "failed",
            approvalNote: "The relayer reported success but returned no transaction hash. The payment is not shown as confirmed — check the audit log before retrying.",
          });
          push({
            role: "agent",
            text: "The relayer reported success but returned no transaction hash, so the payment is not shown as confirmed. Check the audit log before retrying.",
          });
        } else {
          // N3: a relay ok + txHash is NOT a verified payment. Fetch the
          // receipt client-side and run the SAME verifyReceiptLogs check
          // as the standard path before claiming success — a misbehaving
          // relay (or relay bug) must not be able to present a mismatched
          // payment as verified. Only after this check passes is the
          // receipt bubble's "(verified against the on-chain
          // PaymentExecuted event…)" claim true — every receipt pushed
          // anywhere in this file has now passed verification first.
          setQuoteState(msgId, { approval: "awaiting_chain", txHash: data.txHash });
          setBusyStage("Verifying the payment receipt…");
          try {
            const receipt = await pub.waitForTransactionReceipt({ hash: data.txHash as Hex, timeout: 30_000 });
            if (receipt.status === "reverted") {
              setQuoteState(msgId, {
                approval: "failed",
                approvalNote: "The relayer's transaction reverted on-chain. No successful payment was recorded.",
              });
              push({ role: "agent", text: `Gasless payment reverted on-chain (tx ${data.txHash}). No successful payment was recorded.` });
            } else {
              const verified = verifyReceiptLogs(quote, receipt.logs);
              if (!verified.ok) {
                setQuoteState(msgId, {
                  approval: "failed",
                  approvalNote: `Payment receipt could not be verified: ${verified.reason}`,
                });
                push({ role: "agent", text: `The gasless payment transaction confirmed on-chain (tx ${data.txHash}), but its receipt does not match the approved quote: ${verified.reason} It is NOT shown as a successful payment — check the transaction before retrying.` });
              } else {
                setQuoteState(msgId, { approval: "success", txHash: data.txHash });
                push({
                  role: "agent",
                  receipt: {
                    txHash: data.txHash,
                    status: receipt.status,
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
            if (e instanceof WaitForTransactionReceiptTimeoutError) {
              // Same as the standard path: never call it failed — park it
              // as delayed and keep the quote locked until checkStatus()
              // learns the outcome (the txHash is in state, so the delayed
              // card's Check status can resolve it).
              keepLock = true;
              setQuoteState(msgId, {
                approval: "delayed",
                approvalNote: "The network hasn't confirmed yet. Your transaction may still be processing.",
              });
              push({ role: "agent", text: `Confirmation delayed for tx ${data.txHash}. I'm still checking its status — please don't send another payment for this quote while it is unresolved.` });
            } else {
              setQuoteState(msgId, {
                approval: "failed",
                approvalNote: `Could not fetch the gasless payment receipt to verify it: ${e instanceof Error ? e.message.slice(0, 200) : "unknown error"}. The payment is not shown as confirmed.`,
              });
              push({ role: "agent", text: `Could not fetch the gasless payment receipt to verify it (tx ${data.txHash}). The payment is not shown as confirmed — check the audit log before retrying.` });
            }
          }
        }
      }
    } catch (e) {
      if (isUserRejection(e)) {
        // M9: a rejection is only "nothing was sent" when no tx was
        // broadcast. If the rejection happened on the pay leg after an
        // approve mined — this attempt's approve tx, or one persisted by an
        // earlier attempt (allowance was already sufficient) — the allowance
        // is live on-chain and the note must say so, with the approve tx
        // linked. The quote stays re-approvable either way.
        const priorApproveTx =
          approveTxHash ?? messages.find((mm) => mm.id === msgId)?.approveTxHash;
        if (leg === "pay" && priorApproveTx) {
          setQuoteState(msgId, {
            approval: "cancelled",
            approvalNote: `Token approval confirmed on-chain (allowance granted, tx ${explorerTxUrl(priorApproveTx)}); payment not sent.`,
          });
          push({ role: "agent", text: `You cancelled the payment, but the token approval already confirmed on-chain (tx ${explorerTxUrl(priorApproveTx)}) — the allowance is granted, the payment itself was not sent. The quote is still available; retrying re-checks the allowance first.` });
        } else {
          // Not a failure — no transaction was sent. The quote stays available.
          setQuoteState(msgId, {
            approval: "cancelled",
            approvalNote: "You cancelled the signature request. No transaction was sent.",
          });
          push({ role: "agent", text: "No problem — you cancelled the wallet request. No transaction was sent, and your quote is still available if you'd like to try again." });
        }
      } else {
        setQuoteState(msgId, {
          approval: "failed",
          approvalNote: e instanceof Error ? e.message.slice(0, 300) : "unknown error",
        });
        push({ role: "agent", text: `Payment failed: ${e instanceof Error ? e.message.slice(0, 300) : "unknown error"}` });
      }
    } finally {
      if (!keepLock) approvalLocks.current.delete(quote.orderId);
      setBusyStage(null);
      setBusy(false);
    }
  }

  // Token-allowance step (UX deadlock fix, 7 Dec 2026): a fresh wallet has
  // zero allowance, so checkPayment blocks its quote with "insufficient
  // allowance" and the approval card never shows Approve & pay — while the
  // UI offered no way to approve the token first. This button (rendered by
  // the card ONLY for an insufficient-allowance block) sends exactly the
  // approve leg the standard path would have sent, then re-fetches the
  // quote for the same instruction: the orderId is deterministic, so the
  // refreshed quote is the same payment, now payable. Over-cap,
  // unknown-payee, duplicate, paused, balance and parse-failed quotes
  // never reach here — the card gate and the guard below both enforce it.
  async function approveToken(msgId: number, quote: Quote, instruction: string) {
    if (quote.verdict !== "blocked" || !/insufficient allowance/i.test(quote.reason)) {
      push({ role: "agent", text: "This quote doesn't need a token approval — it was blocked for another reason." });
      return;
    }
    if (!instruction.trim()) {
      push({ role: "agent", text: "I can't re-check this quote — the original instruction is missing. Send the instruction again for a fresh quote." });
      return;
    }
    if (!payer || !walletKey) {
      push({ role: "agent", text: "Connect a test wallet first — the approval must come from the wallet that will pay." });
      return;
    }
    if (!AGENT_PAY_ADDRESS) return;
    // A quote is built for one payer: an approval from another wallet
    // would not fix this quote. Same guard as approve().
    if (quote.payer && quote.payer.toLowerCase() !== payer.toLowerCase()) {
      push({ role: "agent", text: "This quote was built for a different wallet — send the instruction again and I'll build a fresh quote for your connected wallet." });
      return;
    }
    // Synchronous lock, keyed by message id (same double-click race as
    // approve()): a second click before the re-render would send a second
    // approve tx — harmless (approve is idempotent) but wasted gas.
    const lockKey = `token:${msgId}`;
    if (approvalLocks.current.has(lockKey)) return;
    approvalLocks.current.add(lockKey);
    setQuoteState(msgId, { tokenApproval: "approving", tokenApprovalNote: undefined });
    setBusy(true);
    setBusyStage("Waiting for wallet signature…");
    try {
      // L7: verify the RPC is Aevum Testnet before any transaction.
      try {
        await assertChainId();
      } catch (e) {
        push({ role: "agent", text: `Stopped: ${e instanceof Error ? e.message : "could not verify the chain id"}. No transaction was sent.` });
        setQuoteState(msgId, { tokenApproval: "failed", tokenApprovalNote: "Chain id could not be verified — no transaction was sent." });
        return;
      }
      const wallet = walletClientFromKey(walletKey.trim() as Hex);
      const pub = publicClient();
      const amountBase = BigInt(quote.amountBaseUnits);
      const approveHash = await wallet.writeContract({
        address: TUSD8_ADDRESS,
        abi: ERC20_ABI,
        functionName: "approve",
        args: [AGENT_PAY_ADDRESS, amountBase],
      });
      setBusyStage("Waiting for network confirmation…");
      try {
        const receipt = await pub.waitForTransactionReceipt({ hash: approveHash });
        // M10: a reverted approve must never lead to a doomed re-check loop
        // that claims readiness — report it and keep the button available.
        if (receipt.status === "reverted") {
          setQuoteState(msgId, {
            tokenApproval: "failed",
            tokenApprovalNote: "Token approval reverted on-chain; nothing was approved.",
          });
          push({ role: "agent", text: "The token approval reverted on-chain. Nothing was approved — you can try again." });
          return;
        }
      } catch (e) {
        if (e instanceof WaitForTransactionReceiptTimeoutError) {
          // The approval tx may or may not have landed; the quote is
          // re-checked on retry anyway, so a landed approval is reused.
          setQuoteState(msgId, {
            tokenApproval: "failed",
            tokenApprovalNote: "The token approval timed out — it may still confirm. You can retry; the allowance is checked first.",
          });
          push({ role: "agent", text: "The token approval timed out before confirmation. It may still land — retrying is safe, the allowance is checked first." });
          return;
        }
        throw e;
      }
      // Approval landed — re-run the quote for the same instruction and
      // payer. The refreshed quote replaces this card in place (approval
      // back to idle); a fresh "ok" quote shows the normal Approve & pay
      // buttons, while any other block shows its own reason (e.g. a
      // balance shortfall surfaces as "insufficient balance", with no
      // approve-token button — the approval did its job, the funds are
      // the problem now).
      const res = await fetch("/api/quote", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: instruction, payer: payer ?? undefined }),
      });
      const fresh = (await res.json()) as Quote;
      setQuoteState(msgId, {
        quote: fresh,
        approval: "idle",
        approvalNote: undefined,
        tokenApproval: "idle",
        tokenApprovalNote: undefined,
      });
      push({
        role: "agent",
        text: `Token approval confirmed (tx ${approveHash}) — ${quote.amount} tUSD8 approved for AgentPay. The quote was re-checked${fresh.verdict === "ok" ? " and is now ready to approve." : ` — it is now: ${fresh.reason}`}`,
      });
    } catch (e) {
      if (isUserRejection(e)) {
        setQuoteState(msgId, {
          tokenApproval: "failed",
          tokenApprovalNote: "You cancelled the signature request. No transaction was sent.",
        });
        push({ role: "agent", text: "No problem — you cancelled the wallet request. No transaction was sent, and you can try the token approval again." });
      } else {
        setQuoteState(msgId, {
          tokenApproval: "failed",
          tokenApprovalNote: e instanceof Error ? e.message.slice(0, 300) : "unknown error",
        });
        push({ role: "agent", text: `Token approval failed: ${e instanceof Error ? e.message.slice(0, 300) : "unknown error"}` });
      }
    } finally {
      approvalLocks.current.delete(lockKey);
      setBusyStage(null);
      setBusy(false);
    }
  }

  // Re-poll a delayed transaction by hash. Only the user can trigger it
  // (the "Check status" button on the delayed card); a timeout here simply
  // leaves the quote delayed and locked — never "failed".
  async function checkStatus(msgId: number, quote: Quote, txHash: string) {
    if (busy) return;
    // L1 guard: only an ok quote has an orderId to look up.
    if (!quote.orderId || !quote.intentHash) {
      push({ role: "agent", text: "This quote can't be checked — it was blocked or is incomplete." });
      return;
    }
    setBusy(true);
    setBusyStage("Checking transaction status…");
    try {
      const pub = publicClient();
      const receipt = await pub.waitForTransactionReceipt({ hash: txHash as Hex, timeout: 30_000 });
      approvalLocks.current.delete(quote.orderId);
      if (receipt.status === "success") {
        // N5: re-poll EVERY approve hash with no fee counted yet — a
        // since-mined approve fee belongs in the summed actual fee.
        const { total: priorApproveFee } = await recoverApproveFees(msgId);
        // Receipt verification (spec §3): only claim success when the
        // PaymentExecuted event matches the approved quote.
        const verified = verifyReceiptLogs(quote, receipt.logs);
        if (!verified.ok) {
          setQuoteState(msgId, {
            approval: "failed",
            approvalNote: `Payment receipt could not be verified: ${verified.reason}`,
          });
          push({ role: "agent", text: `Checked again — the transaction confirmed on-chain (tx ${txHash}), but its receipt does not match the approved quote: ${verified.reason} It is NOT shown as a successful payment.` });
          return;
        }
        // The pay leg's fee plus the approve leg's fee (persisted when the
        // approve receipt landed) — the card shows the summed actual fee.
        setQuoteState(msgId, {
          approval: "success",
          actualFeeWei: (priorApproveFee + receipt.gasUsed * receipt.effectiveGasPrice).toString(),
        });
        push({
          role: "agent",
          receipt: {
            txHash,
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
        setQuoteState(msgId, {
          approval: "failed",
          approvalNote: "Transaction reverted on-chain. No successful payment was recorded.",
        });
        push({ role: "agent", text: `Checked again — the transaction reverted on-chain (tx ${txHash}). No successful payment was recorded.` });
      }
    } catch (e) {
      if (e instanceof WaitForTransactionReceiptTimeoutError) {
        // L10: count consecutive timeouts — after 3, the card offers
        // "Unlock quote" so a dropped tx cannot lock the quote forever.
        const prior = messages.find((mm) => mm.id === msgId);
        setQuoteState(msgId, { statusTimeouts: (prior?.statusTimeouts ?? 0) + 1 });
        push({ role: "agent", text: "Still no confirmation — the transaction is still unresolved. The quote stays locked; check again in a bit." });
      } else {
        push({ role: "agent", text: `Could not check the transaction status: ${e instanceof Error ? e.message.slice(0, 200) : "unknown error"}. The quote stays locked until its status is known.` });
      }
    } finally {
      setBusyStage(null);
      setBusy(false);
    }
  }

  // L10: release a delayed quote whose transaction never confirms. The chain
  // is re-checked FIRST, in order: (1) if the payment actually landed, mark
  // success instead of unlocking; (2) N4: if the original tx is STILL
  // PENDING in the mempool, REFUSE to unlock — isPaid=false +
  // checkPayment=true cannot tell a dropped tx from a live-but-unconfirmed
  // one, and unlocking a live one lets the user re-approve, then the
  // original mines and the retry reverts AlreadyPaid (wasted gas +
  // confusing error); (3) else if the payment is still payable
  // (checkPayment passes), release the lock and reset to idle so the user
  // can retry; (4) otherwise keep it delayed. The contract's AlreadyPaid
  // revert is the backstop if the original tx lands after the unlock.
  async function unlockQuote(msgId: number, quote: Quote) {
    if (busy) return;
    if (!quote.orderId || !quote.intentHash) return;
    if (!payer) {
      push({ role: "agent", text: "Connect the wallet that sent this payment first — the unlock needs to re-check the chain as that payer." });
      return;
    }
    if (!AGENT_PAY_ADDRESS) return;
    setBusy(true);
    setBusyStage("Re-checking the payment on-chain…");
    try {
      const pub = publicClient();
      const paid = await pub.readContract({
        address: AGENT_PAY_ADDRESS,
        abi: AGENT_PAY_ABI,
        functionName: "isPaid",
        args: [payer, quote.orderId],
      });
      const prior = messages.find((mm) => mm.id === msgId);
      if (paid) {
        // It landed after all — resolve it as a success, with the same
        // receipt verification as the normal path.
        const txHash = prior?.txHash;
        if (!txHash) {
          push({ role: "agent", text: "The payment is recorded as paid on-chain, but this tab no longer has its transaction hash — check the audit log for the order." });
          return;
        }
        const receipt = await pub.waitForTransactionReceipt({ hash: txHash as Hex, timeout: 30_000 });
        approvalLocks.current.delete(quote.orderId);
        if (receipt.status !== "success") {
          setQuoteState(msgId, {
            approval: "failed",
            approvalNote: "Transaction reverted on-chain. No successful payment was recorded.",
          });
          return;
        }
        const verified = verifyReceiptLogs(quote, receipt.logs);
        if (!verified.ok) {
          setQuoteState(msgId, {
            approval: "failed",
            approvalNote: `Payment receipt could not be verified: ${verified.reason}`,
          });
          return;
        }
        // N5: same re-poll as checkStatus — count any approve fee that has
        // mined since the last check.
        const { total: priorApproveFee } = await recoverApproveFees(msgId);
        setQuoteState(msgId, {
          approval: "success",
          statusTimeouts: 0,
          actualFeeWei: (priorApproveFee + receipt.gasUsed * receipt.effectiveGasPrice).toString(),
        });
        push({
          role: "agent",
          receipt: {
            txHash,
            status: receipt.status,
            invoiceRef: quote.invoiceRef,
            amount: quote.amount,
            payeeName: quote.payeeName,
            orderId: quote.orderId,
            intentHash: quote.intentHash,
          },
        });
        setAuditRefresh((n) => n + 1);
        return;
      }
      // N4: mempool check — refuse to unlock while the original pay tx is
      // still pending. getTransaction throws (caught → null) when the node
      // no longer knows the hash (dropped / never seen) — that is the
      // safe-to-unlock case. A tx with no blockNumber yet is still live in
      // the mempool: unlocking now would let the user re-approve while the
      // original is still live. A mined tx (blockNumber set) with
      // isPaid=false reverted or was for something else — fall through to
      // the checkPayment gate below.
      const priorTxHash = prior?.txHash;
      if (priorTxHash) {
        const pendingTx = await pub
          .getTransaction({ hash: priorTxHash as Hex })
          .catch(() => null);
        if (pendingTx && pendingTx.blockNumber === null) {
          push({ role: "agent", text: "The payment transaction is still pending in the mempool — unlocking now could let you approve a second payment while the first is still live. Wait for it to confirm or drop, then try unlocking again." });
          return;
        }
      }
      const [ok] = await pub.readContract({
        address: AGENT_PAY_ADDRESS,
        abi: AGENT_PAY_ABI,
        functionName: "checkPayment",
        args: [payer, quote.payeeName, BigInt(quote.amountBaseUnits), quote.orderId],
      });
      if (ok) {
        approvalLocks.current.delete(quote.orderId);
        setQuoteState(msgId, { approval: "idle", statusTimeouts: 0, approvalNote: undefined });
        push({ role: "agent", text: "Quote unlocked — the payment never landed on-chain and the quote is still payable, so you can approve it again." });
      } else {
        push({ role: "agent", text: "The quote stays locked: the payment is neither recorded as paid nor currently payable. Check again in a bit." });
      }
    } catch (e) {
      push({ role: "agent", text: `Could not re-check the payment: ${e instanceof Error ? e.message.slice(0, 200) : "unknown error"}. The quote stays locked.` });
    } finally {
      setBusyStage(null);
      setBusy(false);
    }
  }

  function rejectQuote(msgId: number, quote: Quote) {
    setQuoteState(msgId, { approval: "rejected" });
    push({ role: "agent", text: `Rejected — no payment sent for ${quote.invoiceRef ?? "that instruction"}.` });
    // Undo window: 5 seconds, then the rejection is final and a new quote
    // is needed (the old quote is never re-validated on its own).
    const t = setTimeout(() => {
      setQuoteState(msgId, { approval: "rejected_final" });
      rejectTimers.current.delete(msgId);
    }, 5000);
    rejectTimers.current.set(msgId, t);
  }

  function undoReject(msgId: number) {
    const t = rejectTimers.current.get(msgId);
    if (t) clearTimeout(t);
    rejectTimers.current.delete(msgId);
    setQuoteState(msgId, { approval: "idle" });
    push({ role: "agent", text: "Quote restored — you can approve it when ready." });
  }

  async function copyAddress() {
    if (!payer) return;
    try {
      await navigator.clipboard.writeText(payer);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard unavailable — the address is shown above to copy by hand */
    }
  }

  function connectTestWallet() {
    // Fresh throwaway wallet, created in this tab. The key lives only in
    // component state — never sent to the server, never stored. The UI never
    // asks for a personal private key.
    setWalletKey(generatePrivateKey());
  }

  function disconnectWallet() {
    setWalletKey("");
    setCopied(false);
  }

  function focusChat() {
    document.getElementById("chat")?.scrollIntoView({ behavior: "smooth", block: "start" });
    chatInputRef.current?.focus();
  }

  const balanceNum = balance !== null ? Number(balance) : null;
  const balanceShown =
    balanceNum !== null && Number.isFinite(balanceNum)
      ? balanceNum.toLocaleString("en-US", { maximumFractionDigits: 2 })
      : balance ?? "—";

  // The welcome state shows until the first instruction is sent, then never
  // returns — the conversation itself takes over.
  const started = messages.some((m) => m.role === "user");

  return (
    <main className="shell">
      <div className="mobile-header">
        <div className="brand">
          <span className="brand-mark">A</span>
          <span className="brand-text">
            <strong>Aevum</strong>
            <span className="brand-sub">PayAgent</span>
          </span>
        </div>
        <div className="topbar-right">
          <span className="pill">Aevum Testnet</span>
          {CONTRACTS_DEPLOYED ? (
            <span className="badge ok">live</span>
          ) : (
            <span className="badge warn">demo</span>
          )}
        </div>
      </div>
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">A</span>
          <span className="brand-text">
            <strong>Aevum</strong>
            <span className="brand-sub">PayAgent</span>
          </span>
        </div>
        <nav className="nav" aria-label="Sections">
          <a href="#chat"><IconHome /> Home</a>
          <a href="#wallet"><IconWallet /> Wallet</a>
          <a href="#activity"><IconActivity /> Activity</a>
        </nav>
        <div className="card side-note">
          <strong>Payee verified on-chain.</strong>
          <p className="note">
            Daily cap enforced by the contract. Nothing moves without your approval.
          </p>
        </div>
      </aside>

      <section className="center">
        <header className="topbar">
          <div className="topbar-brand">
            <span className="brand-mark">A</span>
            <span className="brand-text">
              <strong>Aevum</strong>
              <span className="brand-sub">PayAgent</span>
            </span>
          </div>
          <div>
            <h1>Your AI Payment Assistant.</h1>
            <p className="sub">Your Money, Your Control.</p>
          </div>
          <div className="topbar-right">
            <span className="pill">Aevum Testnet (44005)</span>
            {CONTRACTS_DEPLOYED ? (
              <span className="badge ok">contracts live</span>
            ) : (
              <span className="badge warn">demo mode</span>
            )}
          </div>
        </header>

        <div id="chat">
          {!started ? (
            <div className="welcome">
              <p className="welcome-eyebrow">
                <span className="dot ok" aria-label="PayAgent online" /> PayAgent · Online · Aevum Testnet — Chain 44005
              </p>
              <h2>How can I help you pay?</h2>
              <p className="note">
                I&apos;m your AI payment assistant. Tell me who you want to pay and how much — I&apos;ll draft a quote
                for you to approve. I never send anything without your click, and the payee + daily cap are checked
                on-chain.
              </p>
              <p className="welcome-label">You can ask me to</p>
              <ul className="welcome-list">
                <li>Send a payment</li>
                <li>Pay an invoice or recipient</li>
                <li>Check payment limits</li>
                <li>Review daily cap and remaining limit</li>
              </ul>
              <p className="welcome-label">Try these examples</p>
              <div className="row chips" style={{ marginBottom: 12 }}>
                {DEMO_INPUTS.map((d) => (
                  <button key={d} className="chip" onClick={() => setInput(d)}>
                    {d}
                  </button>
                ))}
              </div>
              <p className="note">Powered by Aevum AI · tUSD8 · Testnet</p>
            </div>
          ) : (
            <>
          <div className="chat__list">
          {messages.map((m, i) => {
            const prev = messages[i - 1];
            // Visual grouping only tightens spacing (same sender, ≤5 min
            // apart, nothing between) — labels stay on every message and
            // no message data is ever merged.
            const grouped =
              !!prev && prev.role === m.role && m.createdAt - prev.createdAt <= 5 * 60 * 1000;
            // Event labels show what actually happened, never an assumption:
            // "Confirmed" only exists on a receipt (posted after on-chain
            // confirmation); "Sent" only after the server received the
            // instruction; a simulation never earns "Confirmed".
            const metaEvent = m.quote
              ? "Quote generated"
              : m.receipt
                ? "Confirmed"
                : m.role === "user" && m.sent
                  ? "Sent"
                  : null;
            return (
              <div
                key={m.id}
                className={`chat__message ${m.role === "user" ? "chat__message--user" : "chat__message--agent"}${grouped || i === 0 ? "" : " chat__message--new-group"}${m.quote ? " chat__quote-slot--enter" : " chat__message--enter"}`}
              >
                <div className="chat__identity">
                  {m.role === "agent" ? (
                    <>
                      <span className="chat__avatar" aria-hidden="true">A</span>
                      <span className="chat__name">PayAgent</span>
                      <span
                        className={`chat__presence ${busy ? "is-processing" : "is-online"}`}
                        aria-label={busy ? "Processing" : "Online"}
                      />
                      <span className="chat__status">· {busy ? "Processing" : "Online"}</span>
                    </>
                  ) : (
                    <span className="chat__name">You</span>
                  )}
                </div>
                {m.text && <div className="chat__bubble">{m.text}</div>}
                {m.quote && (
                  <div className="chat__quote-slot">
                    <ApprovalCard
                      quote={m.quote}
                      contractsDeployed={CONTRACTS_DEPLOYED}
                      busy={busy}
                      approval={m.approval ?? "idle"}
                      approvalAction={m.approvalAction ?? null}
                      txHash={m.txHash}
                      approveTxHash={m.approveTxHash}
                      note={m.approvalNote}
                      actualFeeWei={m.actualFeeWei ?? null}
                      // No live gas estimator is wired in yet — the fee row
                      // shows the honest unavailable state.
                      estimate={null}
                      estimateError={null}
                      statusTimeouts={m.statusTimeouts ?? 0}
                      onApprove={(action) => approve(m.id, m.quote!, action)}
                      onReject={() => rejectQuote(m.id, m.quote!)}
                      onUndoReject={() => undoReject(m.id)}
                      onCheckStatus={() => m.txHash && checkStatus(m.id, m.quote!, m.txHash)}
                      onUnlockQuote={() => m.quote && unlockQuote(m.id, m.quote)}
                      onApproveToken={() => approveToken(m.id, m.quote!, m.instruction ?? "")}
                      tokenApproval={m.tokenApproval ?? "idle"}
                      tokenApprovalNote={m.tokenApprovalNote ?? null}
                      hasWallet={!!payer}
                    />
                  </div>
                )}
                {m.receipt && (
                  <div className="chat__bubble">
                    <p>
                      <span className="badge ok">Paid ✓</span> <strong className="amount">{m.receipt.amount} tUSD8</strong> to{" "}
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
                      (verified against the on-chain PaymentExecuted event — order, payer, payee,
                      amount and intent hash all match the approved quote).
                    </p>
                  </div>
                )}
                <div className="chat__meta">
                  <time dateTime={new Date(m.createdAt).toISOString()}>{timeLabel(m.createdAt)}</time>
                  {metaEvent && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{metaEvent}</span>
                    </>
                  )}
                </div>
              </div>
            );
          })}

          {busy && (
            <div className="chat__message chat__message--agent chat__message--new-group chat__message--enter" aria-live="polite">
              <div className="chat__identity">
                <span className="chat__avatar" aria-hidden="true">A</span>
                <span className="chat__name">PayAgent</span>
                <span className="chat__presence is-processing" aria-label="Processing" />
                <span className="chat__status">· Processing</span>
              </div>
              <div className="chat__bubble">
                <span className="typing" aria-hidden="true"><span></span><span></span><span></span></span>
                {busyStage ?? "Working…"}
              </div>
            </div>
          )}
          </div>

          {showNewMessages && (
            <button
              className="new-messages-pill"
              onClick={() => {
                stickToBottom.current = true;
                setShowNewMessages(false);
                window.scrollTo({
                  top: document.documentElement.scrollHeight,
                  behavior: prefersReducedMotion ? "auto" : "smooth",
                });
              }}
            >
              New messages ↓
            </button>
          )}
            </>
          )}

          <div className="card">
            <div className="row">
              <input
                ref={chatInputRef}
                type="text"
                aria-label="Payment instruction"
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
              Gasless (EIP-3009): {CONTRACTS_DEPLOYED ? "relayer route live when RELAYER_PRIVATE_KEY is set — otherwise the relay reports it as not configured." : "contracts are not configured in this build."}{" "}
              Standard approve+pay is live on testnet.
            </p>
          </div>
        </div>
      </section>

      <aside className="rail">
        <div className="card" id="wallet">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <strong>Connected Wallet</strong>
            <span className={payer ? "dot ok" : "dot"} aria-label={payer ? "wallet connected" : "no wallet connected"} />
          </div>
          {payer ? (
            <>
              <p className="mono" style={{ margin: "10px 0 2px" }}>
                {payer.slice(0, 6)}…{payer.slice(-4)}
              </p>
              <p className="balance">
                {balanceShown} <span className="balance-unit">tUSD8</span>
              </p>
              <p className="note" style={{ margin: "0 0 12px" }}>
                Test wallet — fund it from the Aevum Discord faucet (1 tQDAY + 5 tUSD8)
                before paying on testnet.
              </p>
              <div className="row">
                <button className="secondary" onClick={copyAddress}>
                  <IconReceive /> {copied ? "Copied ✓" : "Receive"}
                </button>
                <button onClick={focusChat}>
                  <IconSend /> Send
                </button>
                <button className="secondary" onClick={disconnectWallet}>
                  Disconnect
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="note" style={{ margin: "10px 0 12px" }}>
                No wallet connected yet. One click creates a fresh test-only wallet in
                this tab — nothing to paste, nothing stored.
              </p>
              <div className="row">
                <button onClick={connectTestWallet}>Connect Test Wallet</button>
              </div>
              <details className="dev-details">
                <summary>Local fork testing — paste an anvil key instead</summary>
                <div style={{ marginTop: 10 }}>
                  <input
                    type="password"
                    aria-label="Test-only private key"
                    placeholder="0x… test private key (from your anvil log)"
                    value={walletKey}
                    onChange={(e) => setWalletKey(e.target.value)}
                    style={{ flex: 1, minWidth: 220 }}
                  />
                  <p className="note" style={{ marginTop: 8 }}>
                    Test-only key — on the local fork, take account #0&apos;s key from YOUR anvil log
                    output and verify it first with{" "}
                    <span className="mono">cast wallet address --private-key &lt;key&gt;</span>{" "}
                    (this Foundry nightly&apos;s key differs from the textbook anvil key by a nibble —
                    never paste a key from memory). The key lives only in this tab — it is never sent
                    to the server or stored. Never use a real wallet here.
                  </p>
                </div>
              </details>
            </>
          )}
        </div>

        <div id="activity">
          <AuditTimeline refreshKey={auditRefresh} />
        </div>

        <div className="card secure">
          <IconShield />
          <div>
            <strong>Secure by Design</strong>
            <p className="note" style={{ margin: "2px 0 0" }}>
              All transactions require your approval.
            </p>
          </div>
        </div>
      </aside>

      <nav className="bottomnav" aria-label="Sections">
        <a href="#chat"><IconHome /> Home</a>
        <a href="#wallet"><IconWallet /> Wallet</a>
        <a href="#activity"><IconActivity /> Activity</a>
      </nav>
    </main>
  );
}
