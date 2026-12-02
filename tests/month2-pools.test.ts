import test from "node:test";
import assert from "node:assert/strict";
import { Asset, Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { fixture } from "./helpers.ts";
import { NETWORK } from "../src/stellar.ts";
import { TESTNET } from "../src/network.ts";
import { validatePreparedOnboarding } from "../web/src/onboarding-validation.ts";

test("account-only pool sponsors two reserve units without creating a trustline", async () => {
  const f = await fixture();
  try {
    const p = await f.app.createPool(
      "Accounts",
      f.config.sponsors[1],
      "100",
      "1",
      "",
      50,
      { accountOnly: true },
    );
    await f.app.setAccess(p.id, "public");
    await f.app.policy(p.id, true);
    const address = f.users[0].publicKey();
    const r = await f.publicPrepare(address, p.id);
    assert.equal(r.sponsorship, "account");
    assert.deepEqual(
      TransactionBuilder.fromXdr(r.xdr, NETWORK).operations.map((o) => o.type),
      [
        "beginSponsoringFutureReserves",
        "createAccount",
        "endSponsoringFutureReserves",
      ],
    );
    assert.doesNotThrow(() => validatePreparedOnboarding(r, address, TESTNET));
    await f.sign(r);
    await f.land();
    const user = await f.chain.account(address);
    assert.equal(user?.num_sponsored, 2);
    assert.equal(user?.balances.length, 1);
    assert.equal(
      (await f.store.read()).pools.find((row) => row.id === p.id)
        ?.sponsorships[0]?.units,
      2,
    );
    await assert.rejects(
      f.publicPrepare(address, p.id),
      /Account-only pool requires a new wallet|already/,
    );
    await f.app.maintenance(p.id, address, f.config.sponsors[0]);
    await f.land();
    assert.equal(
      (await f.chain.account(address))?.sponsor,
      f.config.sponsors[0],
    );
  } finally {
    await f.close();
  }
});

test("custom Classic asset requires a matching SAC and never silently uses USDC", async () => {
  const f = await fixture();
  try {
    const issuer = Keypair.random().publicKey();
    const asset = new Asset("CARD", issuer);
    const identity = {
      code: "CARD",
      issuer,
      sac: asset.contractId(TESTNET.passphrase),
    };
    await assert.rejects(
      f.app.createPool("Bad", f.config.sponsors[1], "100", "1", "", 50, {
        asset: {
          ...identity,
          sac: new Asset("BAD", issuer).contractId(TESTNET.passphrase),
        },
      }),
      /Invalid Classic asset identity/,
    );
    await assert.rejects(
      f.app.createPool("Bad", f.config.sponsors[1], "100", "1", "", 50, {
        accountOnly: true,
        asset: identity,
      }),
      /Account-only pool/,
    );
    const p = await f.app.createPool(
      "Token",
      f.config.sponsors[1],
      "100",
      "1",
      "",
      50,
      { asset: identity },
    );
    await f.app.setAccess(p.id, "public");
    await f.app.policy(p.id, true);
    const address = f.users[1].publicKey();
    const r = await f.publicPrepare(address, p.id);
    assert.deepEqual(r.asset, identity);
    assert.doesNotThrow(() => validatePreparedOnboarding(r, address, TESTNET));
    assert.throws(() =>
      validatePreparedOnboarding(
        { ...r, asset: { ...identity, issuer: f.config.sponsors[0] } },
        address,
        TESTNET,
      ),
    );
    await f.sign(r, 1);
    await f.land();
    const user = await f.chain.account(address);
    assert.equal(user?.num_sponsored, 3);
    assert.ok(
      user?.balances.some(
        (b) =>
          b.asset_code === "CARD" &&
          b.asset_issuer === issuer &&
          b.sponsor === p.sponsor,
      ),
    );
    assert.ok(!user?.balances.some((b) => b.asset_code === "USDC"));
    await f.app.maintenance(p.id, address, f.config.sponsors[0]);
    await f.land();
    assert.equal(
      (await f.chain.account(address))?.balances.find(
        (b) => b.asset_code === "CARD",
      )?.sponsor,
      f.config.sponsors[0],
    );
  } finally {
    await f.close();
  }
});

test("different Classic asset trustlines under one sponsor can be transferred independently", async () => {
  const f = await fixture();
  try {
    const recipient = f.users[2].publicKey();
    const sponsor = f.config.sponsors[0];
    const makePool = async (code: string) => {
      const issuer = Keypair.random().publicKey();
      const asset = {
        code,
        issuer,
        sac: new Asset(code, issuer).contractId(TESTNET.passphrase),
      };
      const p = await f.app.createPool(
        code + " pool",
        sponsor,
        "100",
        "1",
        "",
        50,
        { asset },
      );
      await f.app.setAccess(p.id, "public");
      await f.app.policy(p.id, true);
      return p;
    };
    const first = await makePool("FIRST");
    const second = await makePool("SECOND");
    const initial = await f.publicPrepare(recipient, first.id);
    await f.sign(initial, 2);
    await f.land();
    const additional = await f.publicPrepare(recipient, second.id);
    assert.equal(
      TransactionBuilder.fromXdr(additional.xdr, NETWORK).operations.length,
      3,
    );
    await f.sign(additional, 2);
    await f.land();
    await f.app.maintenance(first.id, recipient, f.config.sponsors[1]);
    await f.land();
    const account = await f.chain.account(recipient);
    assert.equal(account?.sponsor, f.config.sponsors[1]);
    assert.equal(
      account?.balances.find((b) => b.asset_code === "FIRST")?.sponsor,
      f.config.sponsors[1],
    );
    assert.equal(
      account?.balances.find((b) => b.asset_code === "SECOND")?.sponsor,
      sponsor,
    );
    await f.app.maintenance(second.id, recipient, f.config.sponsors[1]);
    await f.land();
    assert.equal(
      (await f.chain.account(recipient))?.balances.find(
        (b) => b.asset_code === "SECOND",
      )?.sponsor,
      f.config.sponsors[1],
    );
  } finally {
    await f.close();
  }
});
