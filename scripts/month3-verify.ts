import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import {
  FeeBumpTransaction,
  Keypair,
  TransactionBuilder,
  Transaction,
} from "@stellar/stellar-sdk";
import { TESTNET } from "../src/network.ts";
import { verifiedAssets, hex } from "../src/stellar.ts";

const samples = [
  "month3-stage",
  "month3-testnet-1798296889072-67dc9b43",
  "month3-testnet-1798296554464-cb5d463e",
];
for (const name of samples) {
  const path = "docs/evidence/" + name;
  const { receipt, assets, report } = JSON.parse(
    readFileSync(path + ".json", "utf8"),
  );
  assert.equal(receipt.network, "testnet");
  assert.match(receipt.hash, /^[0-9a-f]{64}$/);
  const location = path + "-ledger.json";
  if (process.argv.includes("--fetch")) {
    const url = TESTNET.horizon + "/transactions/" + receipt.hash;
    const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
    assert.equal(res.status, 200);
    const { hash, ledger, successful, fee_charged, created_at, envelope_xdr } =
      (await res.json()) as any;
    writeFileSync(
      location,
      JSON.stringify(
        {
          url,
          hash,
          ledger,
          successful,
          fee_charged,
          created_at,
          envelope_xdr,
        },
        null,
        2,
      ) + "\n",
    );
  }
  const record = JSON.parse(readFileSync(location, "utf8"));
  assert(record.successful);
  assert.equal(record.hash, receipt.hash);
  assert.equal(record.ledger, receipt.ledger);
  assert.equal(record.fee_charged, report.fees);
  const tx = TransactionBuilder.fromXdr(
    record.envelope_xdr,
    TESTNET.passphrase,
  );
  assert.equal(hex(tx.hash()), receipt.hash);
  assert(tx instanceof FeeBumpTransaction);
  const inner = tx.innerTransaction;
  assert(inner instanceof Transaction);
  const recipient = Keypair.fromPublicKey(receipt.recipient);
  const matches = inner.signatures.filter((s) =>
    recipient.verify(inner.hash(), s.signature),
  );
  assert.equal(matches.length, 1);
  const lines = verifiedAssets(assets, TESTNET);
  assert.equal(lines.length, 2);
  assert.deepEqual(
    inner.operations.map((o) => o.type),
    [
      "beginSponsoringFutureReserves",
      "createAccount",
      "changeTrust",
      "changeTrust",
      "endSponsoringFutureReserves",
    ],
  );
  const [begin, create, ...ops] = inner.operations;
  assert(
    begin.type === "beginSponsoringFutureReserves" &&
      begin.sponsoredId === receipt.recipient,
  );
  assert(
    create.type === "createAccount" &&
      create.source === begin.source &&
      create.destination === receipt.recipient &&
      create.startingBalance === "0.0000000",
  );
  for (const [i, line] of lines.entries()) {
    const change = ops[i];
    assert(
      change.type === "changeTrust" &&
        change.source === receipt.recipient &&
        line.equals(change.line as typeof line),
    );
  }
  assert.equal(ops.at(-1)?.source, receipt.recipient);
  console.log(
    "PASS",
    name,
    record.hash,
    "ledger",
    record.ledger,
    "one recipient signature, two Classic trustlines, fee",
    record.fee_charged,
    "stroops",
  );
}
