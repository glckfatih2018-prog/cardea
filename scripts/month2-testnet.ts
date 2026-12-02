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
import { BulkHandover } from "../src/bulk-handover.ts";
import { passwordHash, validateConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { TESTNET } from "../src/network.ts";
import { server } from "../src/server.ts";
import { Cardea } from "../src/service.ts";
import { hex, sponsored, TestnetChain } from "../src/stellar.ts";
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
const namespace = `m2t_${randomUUID().replaceAll("-", "")}`;
const evidencePath = `docs/evidence/month2-testnet-${run}.json`;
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
const accountWallet = Keypair.random();
const assetWallet = Keypair.random();
const config = validateConfig({
  network: TESTNET.passphrase,
  databaseUrl,
  namespace,
  origin: "http://localhost:4317",
  operatorHash: passwordHash(randomUUID()),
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
const bulk = new BulkHandover(app);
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
  const classic = new Asset("M2CARD", issuer.publicKey());
  const assetIdentity = {
    code: classic.getCode(),
    issuer: issuer.publicKey(),
    sac: classic.contractId(TESTNET.passphrase),
  };
  const accountPool = await app.createPool(
    `Month 2 account ${run}`,
    sponsors[0].publicKey(),
    "100",
    "1",
    "",
    10,
    { accountOnly: true },
  );
  const assetPool = await app.createPool(
    `Month 2 asset ${run}`,
    sponsors[2].publicKey(),
    "100",
    "1",
    "",
    10,
    { asset: assetIdentity },
  );
  for (const pool of [accountPool, assetPool]) {
    await app.setAccess(pool.id, "public");
    await app.policy(pool.id, true);
  }
  evidence.pools = { accountOnly: accountPool.id, classicAsset: assetPool.id };
  evidence.asset = assetIdentity;
  pass("account-only and SAC-bound Classic asset pools activated");

  stage = "public account-only onboarding";
  const accountPrepared = await app.prepare(
    "",
    accountWallet.publicKey(),
    accountPool.id,
    "203.0.113.11",
  );
  assert.equal(accountPrepared.sponsorship, "account");
  assert.doesNotThrow(() =>
    validatePreparedOnboarding(
      accountPrepared,
      accountWallet.publicKey(),
      TESTNET,
    ),
  );
  const accountTx = TransactionBuilder.fromXdr(
    accountPrepared.xdr,
    TESTNET.passphrase,
  );
  assert(accountTx instanceof Transaction);
  accountTx.sign(accountWallet);
  await app.submit(
    accountPrepared.id,
    accountPrepared.token,
    accountTx.toXdr(),
  );
  const accountIntent = await settleIntent(
    accountPrepared.id,
    "account-only-onboard",
  );
  const account = await chain.account(accountWallet.publicKey());
  assert(account);
  assert.equal(account.num_sponsored, 2);
  assert.equal(account.sponsor, sponsors[0].publicKey());
  assert.equal(account.balances.length, 1);
  assert.equal(account.signers.length, 1);
  assert.equal(account.signers[0].key, accountWallet.publicKey());
  pass(
    "account-only recipient confirmed with two sponsored units and no trustline",
  );

  stage = "public custom asset onboarding";
  const assetPrepared = await app.prepare(
    "",
    assetWallet.publicKey(),
    assetPool.id,
    "203.0.113.12",
  );
  assert.deepEqual(assetPrepared.asset, assetIdentity);
  assert.doesNotThrow(() =>
    validatePreparedOnboarding(assetPrepared, assetWallet.publicKey(), TESTNET),
  );
  const assetTx = TransactionBuilder.fromXdr(
    assetPrepared.xdr,
    TESTNET.passphrase,
  );
  assert(assetTx instanceof Transaction);
  assetTx.sign(assetWallet);
  await app.submit(assetPrepared.id, assetPrepared.token, assetTx.toXdr());
  const assetIntent = await settleIntent(
    assetPrepared.id,
    "classic-asset-onboard",
  );
  const assetAccount = await chain.account(assetWallet.publicKey());
  assert(assetAccount);
  assert.equal(assetAccount.num_sponsored, 3);
  assert.equal(
    sponsored(assetAccount, sponsors[2].publicKey(), classic).units,
    3,
  );
  assert(
    assetAccount.balances.some(
      (b) =>
        b.asset_code === assetIdentity.code &&
        b.asset_issuer === assetIdentity.issuer &&
        b.sponsor === sponsors[2].publicKey(),
    ),
  );
  assert(!assetAccount.balances.some((b) => b.asset_code === "USDC"));
  pass("custom Classic asset trustline matches code, issuer and derived SAC");

  stage = "public ledger receipts";
  http = await server(app);
  const initialReceipts = {
    accountOnly: await publicReceipt(accountIntent.hash!),
    classicAsset: await publicReceipt(assetIntent.hash!),
  };
  assert.equal(initialReceipts.accountOnly.state, "successful");
  assert.equal(initialReceipts.classicAsset.state, "successful");
  assert.equal(
    initialReceipts.accountOnly.recipient,
    accountWallet.publicKey(),
  );
  assert.equal(initialReceipts.classicAsset.recipient, assetWallet.publicKey());
  evidence.receiptsBeforeHandover = initialReceipts;
  pass("public receipt route verified both live ledger transactions");

  stage = "bounded bulk handover";
  const job = await bulk.create(`month2-testnet-${run}`, [
    { id: accountPool.id, target: sponsors[1].publicKey() },
    { id: assetPool.id, target: sponsors[3].publicKey() },
  ]);
  assert.equal(job.progress.total, 2);
  let finished = false;
  for (let attempt = 0; attempt < 45; attempt++) {
    await app.tick();
    await bulk.advance();
    const status = await bulk.status(job.id);
    if (status.state === "paused")
      throw new Error(
        `Bulk handover paused: ${status.error ?? "unknown reason"}`,
      );
    if (status.state === "completed") {
      finished = true;
      break;
    }
    await delay(2500);
  }
  assert(finished, "Bulk handover did not complete within 113 seconds");
  const state = await store.read();
  const handovers = state.intents.filter(
    (i) =>
      i.kind === "handover" &&
      [accountWallet.publicKey(), assetWallet.publicKey()].includes(
        i.recipient,
      ),
  );
  assert.equal(handovers.length, 2);
  assert(handovers.every((i) => i.state === "CONFIRMED"));
  for (const intent of handovers) {
    assert(intent.hash && intent.ledger);
    transactions.push({
      kind: "bulk-handover",
      hash: intent.hash,
      ledger: intent.ledger,
      recipient: intent.recipient,
    });
  }
  const accountAfter = await chain.account(accountWallet.publicKey());
  const assetAfter = await chain.account(assetWallet.publicKey());
  assert(accountAfter && assetAfter);
  assert.equal(accountAfter.sponsor, sponsors[1].publicKey());
  assert.equal(
    sponsored(assetAfter, sponsors[3].publicKey(), classic).units,
    3,
  );
  evidence.bulk = {
    id: job.id,
    total: 2,
    completed: 2,
    handoverHashes: handovers.map((i) => i.hash),
  };
  pass("bounded bulk handover confirmed both reserve-owner transfers once");

  stage = "post-handover receipts";
  const transferredReceipts = {
    accountOnly: await publicReceipt(accountIntent.hash!),
    classicAsset: await publicReceipt(assetIntent.hash!),
  };
  assert.equal(transferredReceipts.accountOnly.state, "transferred");
  assert.equal(transferredReceipts.classicAsset.state, "transferred");
  evidence.receiptsAfterHandover = transferredReceipts;
  pass("public receipts report transferred ownership after handover");
  evidence.status = "passed";
  evidence.finishedAt = new Date().toISOString();
  save();
  console.log("PASS month-2 real testnet acceptance", evidencePath);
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
