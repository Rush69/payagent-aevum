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

/** On-chain audit timeline (intent → approval → execution), from eth_getLogs. */
export default function AuditTimeline({ refreshKey }: { refreshKey: number }) {
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [deployed, setDeployed] = useState<boolean | null>(null);
  const [note, setNote] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/audit");
      const data = (await res.json()) as {
        deployed: boolean;
        events: AuditEvent[];
        note?: string;
      };
      setDeployed(data.deployed);
      setEvents(data.events ?? []);
      setNote(data.note ?? "");
    } catch {
      setNote("Could not load the audit log (RPC unreachable).");
    }
  }, []);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  return (
    <div className="card">
      <strong>Audit log — on-chain events</strong>{" "}
      <button className="secondary" style={{ padding: "4px 10px", fontSize: "0.85rem" }} onClick={load}>
        Refresh
      </button>
      {deployed === false && <p className="note">{note || "Contracts not deployed yet."}</p>}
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
