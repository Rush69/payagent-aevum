"use client";

import { useCallback, useEffect, useState } from "react";
import { explorerTxUrl } from "@payagent/agent/config";

export interface AuditEvent {
  type: string;
  orderId?: string;
  intentHash?: string;
  payer?: string;
  payee?: string;
  amount?: string;
  reason?: string;
  name?: string;
  blockNumber: string;
  txHash: string;
}

// Deploy block (L11): the timeline scans from the deployment, not just the
// last ~5,000 blocks, when the env var is set.
const DEPLOY_BLOCK = process.env.NEXT_PUBLIC_DEPLOY_BLOCK;

/** On-chain audit timeline (intent → approval → execution), from eth_getLogs. */
export default function AuditTimeline({ refreshKey }: { refreshKey: number }) {
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [deployed, setDeployed] = useState<boolean | null>(null);
  const [note, setNote] = useState("");
  const [fromBlock, setFromBlock] = useState<string | null>(null);
  const [toBlock, setToBlock] = useState<string | null>(null);
  const [partial, setPartial] = useState(false);
  // I2: previously loaded events stay visible on a failed refresh, but they
  // are badged stale — never silently kept as if fresh.
  const [stale, setStale] = useState(false);

  const load = useCallback(async () => {
    try {
      const qs = DEPLOY_BLOCK ? `?fromBlock=${encodeURIComponent(DEPLOY_BLOCK)}` : "";
      const res = await fetch(`/api/audit${qs}`);
      const data = (await res.json()) as {
        deployed: boolean;
        events: AuditEvent[];
        note?: string;
        fromBlock?: string;
        toBlock?: string;
        partial?: boolean;
      };
      setDeployed(data.deployed);
      setEvents(data.events ?? []);
      setNote(data.note ?? "");
      setFromBlock(data.fromBlock ?? null);
      setToBlock(data.toBlock ?? null);
      setPartial(data.partial ?? false);
      setStale(false);
    } catch {
      setStale(true);
      setNote("Could not load the audit log (RPC unreachable) — showing stale events.");
    }
  }, []);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  return (
    <div className="card">
      <strong>Recent Activity</strong>{" "}
      <span className="note">on-chain events</span>{" "}
      <button className="secondary" style={{ padding: "8px 12px", fontSize: "0.85rem" }} onClick={load}>
        Refresh
      </button>
      {deployed === false && <p className="note">{note || "Contracts are not configured in this build."}</p>}
      {deployed === true && fromBlock !== null && toBlock !== null && (
        <p className="note">
          showing blocks {fromBlock}–{toBlock}
          {partial ? " · partial — some ranges failed to load" : ""}
          {stale ? " · stale — could not refresh" : ""}
        </p>
      )}
      {deployed === true && events.length === 0 && (
        <p className="note">No PaymentExecuted / registry events in the scanned range yet. (Blocks never appear here — a revert rolls logs back; block reasons come from the checkPayment() preview on the quote card.)</p>
      )}
      {deployed === true && events.length > 0 && (
        <ul className="timeline">
          {events.map((e, i) => (
            <li key={`${e.txHash}-${i}`}>
              <strong>{e.type}</strong>
              {e.orderId ? ` · order ${e.orderId.slice(0, 18)}…` : ""}
              {e.name ? ` · ${e.name}` : ""}
              {e.amount ? ` · ${Number(e.amount) / 1e6} tUSD8` : ""}
              {e.reason ? ` · ${e.reason}` : ""}
              <div className="t">
                block {e.blockNumber} ·{" "}
                <a href={explorerTxUrl(e.txHash)} target="_blank" rel="noreferrer" className="mono">
                  {e.txHash.slice(0, 18)}…
                </a>
              </div>
            </li>
          ))}
        </ul>
      )}
      {note && deployed === true && <p className="note">{note}</p>}
    </div>
  );
}
