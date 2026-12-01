import React, { useEffect, useState, useSyncExternalStore } from "react";
import { explorerLink, getNetworkInfo, subscribeNetwork } from "./network.ts";
import type { Receipt } from "../../src/receipt.ts";
import { t } from "./i18n.ts";

const validHash = /^[a-f0-9]{64}$/;
const messages: Record<Receipt["state"], string> = {
  pending:
    "No matching transaction is in a live ledger yet. Check again later.",
  invalid: "The transaction failed or could not be verified.",
  successful: "The transaction succeeded and sponsorship is active.",
  closed:
    "The transaction succeeded, but sponsorship is no longer fully active.",
  transferred: "The transaction succeeded, but sponsorship was transferred.",
};
const labels: Record<Receipt["state"], string> = {
  pending: "Pending",
  invalid: "Invalid",
  successful: "Successful",
  closed: "Closed",
  transferred: "Transferred",
};

export function ReceiptPage() {
  const network = useSyncExternalStore(subscribeNetwork, getNetworkInfo);
  const pathHash = location.pathname.split("/")[2] ?? "";
  const [input, setInput] = useState(pathHash);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!validHash.test(pathHash)) return;
    let active = true;
    setBusy(true);
    fetch("/api/receipt/" + pathHash, {
      cache: "no-store",
      signal: AbortSignal.timeout(16000),
    })
      .then(async (response) => {
        if (!response.ok)
          throw new Error(
            response.status === 404
              ? "Receipt unavailable"
              : "Ledger verification unavailable. Try again later.",
          );
        return response.json() as Promise<Receipt>;
      })
      .then((data) => {
        if (active) {
          setReceipt(data);
          setError("");
        }
      })
      .catch((cause) => {
        if (active) {
          setReceipt(null);
          setError((cause as Error).message);
        }
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [pathHash]);
  return (
    <main className="recipient">
      <p className="eyebrow">{t("Public recipient receipt")}</p>
      <h1>{t("Verify sponsorship on the ledger")}</h1>
      <p className="intro">
        {t(
          "Enter a public onboarding transaction hash. Cardea checks the transaction and current sponsorship with Horizon.",
        )}
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (validHash.test(input)) location.assign("/receipt/" + input);
        }}
      >
        <label htmlFor="receipt-hash">{t("Transaction hash")}</label>
        <input
          id="receipt-hash"
          value={input}
          maxLength={64}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) =>
            setInput(event.target.value.trim().toLowerCase())
          }
        />
        <button type="submit" disabled={!validHash.test(input)}>
          {t("Verify")}
        </button>
      </form>
      {busy && <p role="status">{t("Checking live ledger…")}</p>}
      {error && (
        <p role="alert" className="notice">
          {t(error)}
        </p>
      )}
      {receipt && (
        <section className="panel" aria-label={t("Ledger receipt")}>
          <h2>{t(labels[receipt.state])}</h2>
          <p>{t(messages[receipt.state])}</p>
          <p>
            {t("Network")}: {receipt.network}
          </p>
          <p>
            {t("Transaction")}: <code>{receipt.hash}</code>
          </p>
          {"recipient" in receipt && (
            <>
              <p>
                {t("Recipient")}: <code>{receipt.recipient}</code>
              </p>
              <p>
                {t("Transaction ledger")}: {receipt.ledger}
              </p>
              <p>
                {t("Observed ledger")}: {receipt.observedLedger}
              </p>
            </>
          )}
          {network?.name === receipt.network && (
            <p>
              <a
                href={explorerLink(network, "tx", receipt.hash)}
                target="_blank"
                rel="noreferrer"
              >
                {t("View transaction ↗")}
              </a>
            </p>
          )}
        </section>
      )}
    </main>
  );
}
