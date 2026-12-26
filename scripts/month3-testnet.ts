import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  Account,
  Asset,
  Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

import { passwordHash, validateConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { TESTNET } from "../src/network.ts";
import { server } from "../src/server.ts";
import { Cardea } from "../src/service.ts";
import { hex, TestnetChain } from "../src/stellar.ts";
import { validatePreparedOnboarding } from "../web/src/onboarding-validation.ts";

/** Real, disposable testnet acceptance. Never load a deployment config or key file. */
const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl)
  throw new Error(
    "Set TEST_DATABASE_URL to a local PostgreSQL URL on 127.0.0.1:55434",
  );
const database = new URL(databaseUrl);
if (
  !["postgres:", "postgresql:"].includes(database.protocol) ||
  database.hostname !== "127.0.0.1" ||
  database.port !== "55434" ||
  !database.pathname ||
  database.pathname === "/" ||
  database.hash
)
  throw new Error(
    "TEST_DATABASE_URL must name local PostgreSQL at 127.0.0.1:55434",
  );

const run = `${Date.now()}-${randomUUID().slice(0, 8)}`;
const namespace = `m3t_${randomUUID().replaceAll("-", "")}`;
const evidencePath = `docs/evidence/month3-testnet-${run}.json`;
const startedAt = new Date().toISOString();
const checks: string[] = [];
const transactions: {
  kind: string;
  hash: string;
  ledger: number;
  recipient?: string;
}[] = [];
const evidence: Record<string, unknown> = {
  status: "running",
  run,
  startedAt,
  network: "testnet",
  namespace,
  database: "127.0.0.1:55434",
  checks,
  transactions,
};
function save() {
  mkdirSync("docs/evidence", { recursive: true });
  writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + "\n", {
    mode: 0o644,
  });
}
function pass(label: string) {
  checks.push(label);
  console.log("PASS", label);
  save();
}
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function safeMessage(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/S[A-Z2-7]{55}/g, "[redacted key]")
    .replace(/postgres(?:ql)?:\/\/[^@\s]+@/g, "postgresql://[redacted]@");
}

const treasury = Keypair.random();
const sponsors = Array.from({ length: 4 }, () => Keypair.random());
const channels = Array.from({ length: 3 }, () => Keypair.random());
const feePayer = Keypair.random();
const issuer = Keypair.random();

const assetWallet = Keypair.random();
const operator = randomUUID();
const config = validateConfig({
  network: TESTNET.passphrase,
  databaseUrl,
  namespace,
  origin: "http://127.0.0.1:4317",
  operatorHash: passwordHash(operator),
  keys: [...sponsors, ...channels, feePayer].map((key) => key.secret()),
  sponsors: sponsors.map((key) => key.publicKey()),
  channels: channels.map((key) => key.publicKey()),
  feePayer: feePayer.publicKey(),
  baseFee: 1000,
  autoGraduate: false,
  publicDailyAdmissions: null,
});
const store = new Store(databaseUrl, namespace, TESTNET.passphrase);
const chain = new TestnetChain();
const app = new Cardea(store, chain, config);

let http: Awaited<ReturnType<typeof server>> | undefined;
let stage = "database initialization";

async function waitForAccount(address: string) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const account = await chain.account(address);
    if (account) return account;
    await delay(2000);
  }
  throw new Error("Funded account not visible in Horizon after 60 seconds");
}
async function waitForTransaction(hash: string) {
  for (let attempt = 0; attempt < 45; attempt++) {
    const result = await chain.result(hash);
    if (result) {
      assert(result.successful, `Ledger rejected transaction ${hash}`);
      return result;
    }
    await delay(2000);
  }
  throw new Error(
    `Transaction ${hash} not visible in Horizon after 90 seconds`,
  );
}
async function settleIntent(id: string, kind: string) {
  for (let attempt = 0; attempt < 50; attempt++) {
    await app.tick();
    const intent = (await store.read()).intents.find((i) => i.id === id);
    if (!intent) throw new Error(`${kind} intent disappeared from hot state`);
    if (intent.state === "CONFIRMED") {
      assert(intent.hash);
      const result = await waitForTransaction(intent.hash);
      transactions.push({
        kind,
        hash: intent.hash,
        ledger: result.ledger,
        recipient: intent.recipient,
      });
      save();
      return intent;
    }
    if (["FAILED", "EXPIRED", "REJECTED"].includes(intent.state))
      throw new Error(
        `${kind} intent ended ${intent.state}: ${intent.reason ?? "no reason"}`,
      );
    await delay(2500);
  }
  throw new Error(`${kind} intent did not confirm within 125 seconds`);
}
async function publicReceipt(hash: string) {
  assert(http);
  const response = await http.inject({
    method: "GET",
    url: `/api/receipt/${hash}`,
  });
  assert.equal(
    response.statusCode,
    200,
    `Receipt route returned ${response.statusCode}`,
  );
  return response.json() as {
    state: string;
    recipient?: string;
    ledger?: number;
    observedLedger?: number;
  };
}

try {
  await store.init();
  stage = "testnet preflight";
  const snapshot = await chain.snapshot();
  assert(snapshot.ledger > 0 && snapshot.reserve !== "0");
  pass("fresh namespace bound to live Stellar testnet");

  stage = "Friendbot treasury funding";
  assert(TESTNET.friendbot);
  const funded = await fetch(
    `${TESTNET.friendbot}?addr=${treasury.publicKey()}`,
    {
      signal: AbortSignal.timeout(30000),
    },
  );
  if (!funded.ok) throw new Error(`Friendbot returned HTTP ${funded.status}`);
  const treasuryAccount = await waitForAccount(treasury.publicKey());
  pass("Friendbot funded disposable treasury");

  stage = "disposable role funding";
  const roles = [
    ...sponsors.map((key) => ({ key, amount: "100" })),
    ...channels.map((key) => ({ key, amount: "5" })),
    { key: feePayer, amount: "20" },
    { key: issuer, amount: "5" },
  ];
  let builder = new TransactionBuilder(
    new Account(treasuryAccount.account_id, treasuryAccount.sequence),
    { fee: "1000", networkPassphrase: TESTNET.passphrase },
  );
  for (const role of roles)
    builder = builder.addOperation(
      Operation.createAccount({
        destination: role.key.publicKey(),
        startingBalance: role.amount,
      }),
    );
  const funding = builder.setTimeout(180).build();
  funding.sign(treasury);
  const fundingHash = hex(funding.hash());
  try {
    await chain.submit(funding.toXdr());
  } catch {
    /* Resolve ambiguous HTTP by hash. */
  }
  const fundingResult = await waitForTransaction(fundingHash);
  transactions.push({
    kind: "role-funding",
    hash: fundingHash,
    ledger: fundingResult.ledger,
  });
  for (const role of roles) await waitForAccount(role.key.publicKey());
  evidence.roles = {
    treasury: treasury.publicKey(),
    sponsors: sponsors.map((key) => key.publicKey()),
    channels: channels.map((key) => key.publicKey()),
    feePayer: feePayer.publicKey(),
    issuer: issuer.publicKey(),
  };
  pass("disposable sponsor, channel, fee-payer and issuer accounts funded");

  stage = "pool configuration";
  await app.tick();
  const assets = ["M3CARD", "M3PASS"].map((code) => ({
    code,
    issuer: issuer.publicKey(),
    sac: new Asset(code, issuer.publicKey()).contractId(TESTNET.passphrase),
  }));
  const pool = await app.createPool(
    "Cardea · Community Pass",
    sponsors[0].publicKey(),
    "20",
    "1",
    "Open both community trustlines in one step.",
    10,
    { assets },
  );
  await app.setAccess(pool.id, "public");
  await app.policy(pool.id, true);
  evidence.pool = pool.id;
  evidence.assets = assets;
  http = await server(app);
  stage = "multi-asset sponsorship";
  const recipient = assetWallet.publicKey();
  const r = await app.prepare("", recipient, pool.id, "203.0.113.12");
  assert.equal(r.reserve, (4n * BigInt(snapshot.reserve)).toString());
  assert.equal(r.maxFee, "6000");
  assert.deepEqual(r.assets, assets);
  validatePreparedOnboarding(r, recipient, TESTNET);
  const tx = TransactionBuilder.fromXdr(r.xdr, TESTNET.passphrase);
  assert(tx instanceof Transaction);
  assert.equal(tx.operations.filter((o) => o.type === "changeTrust").length, 2);
  tx.sign(assetWallet);
  assert.equal(tx.signatures.length, 1);
  await app.submit(r.id, r.token, tx.toXdr());
  const intent = await settleIntent(r.id, "multi-asset-onboarding");
  const account = await waitForAccount(recipient);
  assert.equal(account.num_sponsored, 4);
  for (const a of assets)
    assert(
      account.balances.some(
        (b) =>
          b.asset_code === a.code &&
          b.asset_issuer === a.issuer &&
          b.sponsor === pool.sponsor,
      ),
    );
  pass(
    "one recipient signature, two selected trustlines, four sponsored reserve units",
  );
  stage = "report and receipt";
  const receipt = await publicReceipt(intent.hash!);
  assert.equal(receipt.state, "successful");
  evidence.receipt = receipt;
  const report = await app.report(pool.id);
  assert.equal(report.participants, 1);
  assert.equal(report.active, 1);
  assert.equal(report.committed, r.reserve);
  assert.equal(
    report.fees,
    (await waitForTransaction(intent.hash!)).fee_charged,
  );
  evidence.report = report;
  pass(
    "pool reserve, actual fee and public verification receipt matched the ledger",
  );
  evidence.status = "passed";
  evidence.finishedAt = new Date().toISOString();
  save();
  console.log("PASS month-3 real testnet acceptance", evidencePath);
} catch (error) {
  evidence.status = "blocked";
  evidence.finishedAt = new Date().toISOString();
  evidence.blocker = { stage, message: safeMessage(error) };
  save();
  console.error("BLOCKED", stage, safeMessage(error), evidencePath);
  process.exitCode = 1;
} finally {
  if (http) await http.close();
  await store.close();
}
