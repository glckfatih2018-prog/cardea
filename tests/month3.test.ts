import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, Asset, TransactionBuilder } from "@stellar/stellar-sdk";
import { fixture } from "./helpers.ts";
import { TESTNET } from "../src/network.ts";
import { verifiedAssets } from "../src/stellar.ts";
import { server } from "../src/server.ts";
import { reportCsv } from "../web/src/report.ts";
import { validatePreparedOnboarding } from "../web/src/onboarding-validation.ts";
function asset(code: string, issuer = Keypair.random().publicKey()) {
  return {
    code,
    issuer,
    sac: new Asset(code, issuer).contractId(TESTNET.passphrase),
  };
}
const usdc = asset("USDC", TESTNET.issuer);
const other = asset("PASS");
const list = [usdc, other];
async function bundle(
  f: Awaited<ReturnType<typeof fixture>>,
  assets = list,
  cap = "20",
) {
  const p = await f.app.createPool(
    "Community",
    f.config.sponsors[1],
    cap,
    "1",
    "",
    10,
    { assets },
  );
  await f.app.setAccess(p.id, "public");
  await f.app.policy(p.id, true);
  return p;
}
test("bundle identity pins canonical USDC, supports same code with different issuers and rejects duplicate, mismatched or oversized lists", () => {
  assert.equal(verifiedAssets([other, asset("PASS")], TESTNET).length, 2);
  for (const assets of [
    [],
    [other, other],
    [asset("USDC")],
    [asset("usdc")],
    [{ ...other, sac: usdc.sac }],
    Array.from({ length: 9 }, () => asset("A")),
  ])
    assert.throws(() => verifiedAssets(assets, TESTNET));
});
test("bundle validates all operations and reserves before one signature, then transfers and releases the complete set", async () => {
  const f = await fixture();
  try {
    const p = await bundle(f);
    const address = f.users[0].publicKey();
    const r = await f.publicPrepare(address, p.id);
    assert.equal(r.reserve, "20000000");
    assert.equal(r.maxFee, "6000");
    validatePreparedOnboarding(r, address, TESTNET);
    for (const assets of [
      [other],
      list.slice().reverse(),
      [usdc, usdc],
      [usdc, { ...other, sac: usdc.sac }],
    ])
      assert.throws(() =>
        validatePreparedOnboarding({ ...r, assets }, address, TESTNET),
      );
    const held = await f.app.report(p.id);
    assert.equal(held.held, r.reserve);
    assert.equal(held.remaining, "180000000");
    assert.equal(held.slots, 9);
    assert.equal(held.fees, "0");
    await f.sign(r);
    await f.land();
    const report = await f.app.report(p.id);
    assert.equal(report.active, 1);
    assert.equal(report.participants, 1);
    assert.equal(report.fees, "6000");
    assert.equal(report.held, "0");
    assert.equal(report.committed, r.reserve);
    assert.equal(report.slots, 9);
    assert.match(
      reportCsv(report),
      /2\.0000000,0\.0000000,18\.0000000,0\.0006000/,
    );
    assert.ok(!reportCsv(report).includes(r.token));
    await f.app.maintenance(p.id, address, f.config.sponsors[0]);
    await f.land();
    const a = f.chain.accounts.get(address)!;
    assert.equal(a.sponsor, f.config.sponsors[0]);
    assert.equal(a.balances.filter((b) => b.sponsor === a.sponsor).length, 2);
    a.balances[0].balance = "4.0000000";
    await f.app.maintenance(p.id, address);
    await f.land();
    assert.equal((await f.app.report(p.id)).committed, "0");
    assert.equal((await f.app.report(p.id)).active, 0);
  } finally {
    await f.close();
  }
});
test("a pre-existing USDC line is skipped and ownership stays with its original pool", async () => {
  const f = await fixture();
  try {
    await f.sign(await f.prepare());
    await f.land();
    const p = await bundle(f);
    const address = f.users[0].publicKey();
    const r = await f.publicPrepare(address, p.id);
    assert.deepEqual(r.assets, [other]);
    assert.equal(r.reserve, "5000000");
    assert.equal(r.maxFee, "4000");
    assert.equal(
      TransactionBuilder.fromXdr(r.xdr, TESTNET.passphrase).operations.length,
      3,
    );
    validatePreparedOnboarding(r, address, TESTNET);
    await f.sign(r);
    await f.land();
    assert.equal((await f.app.report(f.p.id)).committed, "15000000");
    assert.equal((await f.app.report(p.id)).committed, "5000000");
  } finally {
    await f.close();
  }
});
test("bundle cannot overcommit a pool or mix mutually exclusive modes", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      f.app.createPool("Mixed", f.config.sponsors[1], "20", "1", "", 10, {
        assets: list,
        asset: other,
      }),
    );
    await assert.rejects(
      f.app.createPool("Mixed", f.config.sponsors[1], "20", "1", "", 10, {
        assets: list,
        accountOnly: true,
      }),
    );
    const p = await bundle(f, list, "1.5");
    await assert.rejects(
      f.publicPrepare(f.users[0].publicKey(), p.id),
      /reserve cap/,
    );
  } finally {
    await f.close();
  }
});
test("widget only discloses public metadata and pool reports require an operator session", async () => {
  const f = await fixture(),
    api = await server(f.app);
  try {
    const p = await bundle(f);
    const get = (url: string) => api.inject({ method: "GET", url });
    const r = await get("/api/onboarding/widget/" + p.id);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(Object.keys(r.json()).sort(), [
      "assets",
      "availability",
      "id",
      "name",
      "network",
    ]);
    assert.equal(r.headers["access-control-allow-origin"], "*");
    assert.equal(
      (await get("/api/onboarding/widget/" + f.p.id)).statusCode,
      404,
    );
    const secret = await get("/api/admin/pools/" + p.id + "/report");
    assert.equal(secret.statusCode, 401);
    assert.equal(secret.headers["access-control-allow-origin"], undefined);
  } finally {
    await api.close();
    await f.close();
  }
});
test("archived ledger charges remain counted once and only in their own pool", async () => {
  const f = await fixture();
  try {
    const p = await bundle(f);
    await f.sign(await f.publicPrepare(f.users[0].publicKey(), p.id));
    await f.land();
    const before = await f.app.report(p.id);
    await f.store.change((s, _audit, archive) => {
      const i = s.intents.find((x) => x.pool === p.id)!;
      archive([i]);
      s.intents = s.intents.filter((x) => x.id !== i.id);
    });
    assert.deepEqual(await f.app.report(p.id), before);
    assert.equal((await f.app.report(f.p.id)).fees, "0");
  } finally {
    await f.store.db.query("DELETE FROM cardea_archive WHERE namespace=$1", [
      f.config.namespace,
    ]);
    await f.close();
  }
});

test("external closure releases one bundle entry and handover moves only the remaining entries", async () => {
  const f = await fixture();
  try {
    const p = await bundle(f);
    const address = f.users[0].publicKey();
    await f.sign(await f.publicPrepare(address, p.id));
    await f.land();
    const user = f.chain.accounts.get(address)!;
    user.balances = user.balances.filter((b) => b.asset_code !== other.code);
    user.num_sponsored--;
    user.subentry_count--;
    f.chain.accounts.get(p.sponsor)!.num_sponsoring--;
    await f.app.monitor();
    const record = (await f.store.read()).pools.find((q) => q.id === p.id)!
      .sponsorships[0];
    assert.deepEqual(record.owned, { account: true, assets: [usdc] });
    assert.equal(record.units, 3);
    await f.app.maintenance(p.id, address, f.config.sponsors[0]);
    await f.land();
    assert.equal((await f.app.report(p.id)).committed, "15000000");
    assert.equal(f.chain.accounts.get(f.config.sponsors[0])!.num_sponsoring, 3);
  } finally {
    await f.close();
  }
});
