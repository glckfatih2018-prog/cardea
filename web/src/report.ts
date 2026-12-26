import type { Cardea } from "../../src/service.ts";
export type PoolReport = Awaited<ReturnType<Cardea["report"]>>;
const xlm = (s: string) =>
  (BigInt(s) / 10000000n).toString() +
  "." +
  (BigInt(s) % 10000000n).toString().padStart(7, "0");
// Only system-controlled identifiers and numbers. Never export invite URLs or user-entered names.
export function reportCsv(r: PoolReport) {
  const rows = [
    [
      "pool_id",
      "network",
      "snapshot_ledger",
      "recipients",
      "active_sponsorships",
      "pending_recipients",
      "remaining_slots",
      "cap_xlm",
      "committed_xlm",
      "pending_xlm",
      "remaining_xlm",
      "fees_paid_xlm",
    ],
    [
      r.id,
      r.network,
      r.ledger,
      r.participants,
      r.active,
      r.pendingParticipants,
      r.slots ?? "unlimited",
      xlm(r.cap),
      xlm(r.committed),
      xlm(r.held),
      xlm(r.remaining),
      xlm(r.fees),
    ],
    [],
    ["kind", "state", "ledger", "transaction_hash", "fee_paid_xlm"],
    ...r.transactions.map((tx) => [
      tx.kind,
      tx.state,
      tx.ledger,
      tx.hash,
      xlm(tx.fee),
    ]),
  ];
  return (
    rows
      .map((row) =>
        row
          .map((value) => {
            const cell = String(value ?? "");
            if (!/^[a-zA-Z0-9_.-]*$/.test(cell) || cell.startsWith("-"))
              throw new Error("Invalid report cell");
            return cell;
          })
          .join(","),
      )
      .join("\r\n") + "\r\n"
  );
}
