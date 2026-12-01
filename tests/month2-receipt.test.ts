import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./helpers.ts";
import { recipientReceipt, ReceiptUnavailable } from "../src/receipt.ts";
import { server } from "../src/server.ts";

test("public receipt verifies the live transaction and current sponsorship", async () => {
  const f = await fixture();
  try {
    await f.app.setAccess(f.p.id, "public");
    const prepared = await f.publicPrepare(f.users[0].publicKey());
    const signed = await f.sign(prepared);
    assert.equal(
      (await recipientReceipt(f.app, signed.hash!)).state,
      "pending",
    );
    await f.land();
    const receipt = await recipientReceipt(f.app, signed.hash!);
    assert.deepEqual(receipt, {
      hash: signed.hash,
      network: "testnet",
      recipient: f.users[0].publicKey(),
      ledger: f.chain.ledger,
      observedLedger: f.chain.ledger,
      state: "successful",
    });
    assert.equal("pool" in receipt, false);
    assert.equal("allowlist" in receipt, false);
    const http = await server(f.app);
    try {
      const response = await http.inject({
        method: "GET",
        url:
          "/api/receipt/" +
          signed.hash +
          "?recipient=" +
          f.users[2].publicKey(),
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(response.json().recipient, f.users[0].publicKey());
    } finally {
      await http.close();
    }

    const account = f.chain.accounts.get(f.users[0].publicKey())!;
    account.sponsor = f.config.sponsors[1];
    account.balances.find((b) => b.asset_code === "USDC")!.sponsor =
      f.config.sponsors[1];
    assert.equal(
      (await recipientReceipt(f.app, signed.hash!)).state,
      "transferred",
    );
    account.sponsor = undefined;
    account.balances.find((b) => b.asset_code === "USDC")!.sponsor = undefined;
    assert.equal((await recipientReceipt(f.app, signed.hash!)).state, "closed");
    account.sponsor = f.config.sponsors[0];
    assert.equal((await recipientReceipt(f.app, signed.hash!)).state, "closed");
    f.chain.accounts.delete(f.users[0].publicKey());
    assert.equal((await recipientReceipt(f.app, signed.hash!)).state, "closed");
  } finally {
    await f.close();
  }
});

test("failed, forged, private and unknown transactions reveal no recipient", async () => {
  const f = await fixture();
  try {
    const privatePrepared = await f.prepare(0);
    const privateSigned = await f.sign(privatePrepared);
    await f.land();
    await assert.rejects(
      recipientReceipt(f.app, privateSigned.hash!),
      ReceiptUnavailable,
    );
    await f.app.setAccess(f.p.id, "public");
    const prepared = await f.publicPrepare(f.users[1].publicKey());
    const signed = await f.sign(prepared, 1);
    await f.land();
    const live = f.chain.results.get(signed.hash!)!;
    live.successful = false;
    const failed = await recipientReceipt(f.app, signed.hash!);
    assert.deepEqual(failed, {
      state: "invalid",
      hash: signed.hash,
      network: "testnet",
    });
    live.successful = true;
    live.hash = "a".repeat(64);
    assert.equal(
      (await recipientReceipt(f.app, signed.hash!)).state,
      "invalid",
    );
    await assert.rejects(
      recipientReceipt(f.app, "b".repeat(64)),
      ReceiptUnavailable,
    );
    await f.app.setAccess(f.p.id, "private");
    await assert.rejects(
      recipientReceipt(f.app, signed.hash!),
      ReceiptUnavailable,
    );
    const http = await server(f.app);
    try {
      const response = await http.inject({
        method: "GET",
        url:
          "/api/receipt/" +
          signed.hash +
          "?recipient=" +
          f.users[2].publicKey(),
      });
      assert.equal(response.statusCode, 404);
      assert.deepEqual(response.json(), { error: "Receipt unavailable" });
    } finally {
      await http.close();
    }
  } finally {
    await f.close();
  }
});

test("public receipts remain verifiable after hot intents are archived", async () => {
  const f = await fixture();
  try {
    await f.app.setAccess(f.p.id, "public");
    const prepared = await f.publicPrepare(f.users[0].publicKey());
    const signed = await f.sign(prepared);
    await f.land();
    const intent = (await f.store.read()).intents.find(
      (i) => i.id === signed.id,
    )!;
    await f.store.change((state, _audit, archive) => {
      state.intents = state.intents.filter((i) => i.id !== intent.id);
      archive([intent]);
    });
    assert.equal(
      (await recipientReceipt(f.app, signed.hash!)).state,
      "successful",
    );
  } finally {
    await f.close();
  }
});

test("a lagging account read cannot claim current sponsorship", async () => {
  const f = await fixture();
  try {
    await f.app.setAccess(f.p.id, "public");
    const prepared = await f.publicPrepare(f.users[0].publicKey());
    const signed = await f.sign(prepared);
    await f.land();
    const original = f.chain.accountWithLedger.bind(f.chain);
    f.chain.accountWithLedger = async (id) => {
      const read = await original(id);
      return { ...read, ledger: read.ledger - 1 };
    };
    await assert.rejects(
      recipientReceipt(f.app, signed.hash!),
      /Ledger observation unavailable/,
    );
  } finally {
    await f.close();
  }
});
