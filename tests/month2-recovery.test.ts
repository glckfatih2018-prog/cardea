import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { userInfo } from "node:os";
import pg from "pg";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  makeBackup,
  openBundle,
  validateJournal,
  configs,
} from "../scripts/month2-backup.ts";
import { restore } from "../scripts/month2-restore.ts";
import { recoveryCheck } from "../scripts/month2-recovery-check.ts";
import { TESTNET, MAINNET } from "../src/network.ts";
import { passwordHash } from "../src/config.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cardea-m2-test-"));
  chmodSync(dir, 0o700);
  const roles = [Keypair.random(), Keypair.random(), Keypair.random()];
  const service = {
    network: TESTNET.passphrase,
    databaseUrl: "postgresql://user:private@127.0.0.1:5432/original",
    namespace: "recovery_fixture",
    origin: "http://localhost:4317",
    operatorHash: passwordHash("long-test-password"),
    keys: [],
    signerSocket: "/tmp/cardea-test-sign.sock",
    sponsors: [roles[0].publicKey()],
    channels: [roles[1].publicKey()],
    feePayer: roles[2].publicKey(),
    baseFee: 1000,
  };
  const signer = {
    ...service,
    keys: roles.map((r) => r.secret()),
    signerSocket: undefined,
  };
  const paths = {
    service: join(dir, "service.json"),
    signer: join(dir, "signer.json"),
    journal: join(dir, "journal.json"),
    key: join(dir, "key"),
    archive: join(dir, "backup.enc"),
  };
  writeFileSync(paths.service, JSON.stringify(service), { mode: 0o600 });
  writeFileSync(paths.signer, JSON.stringify(signer), { mode: 0o600 });
  writeFileSync(paths.journal, "[]", { mode: 0o600 });
  writeFileSync(paths.key, randomBytes(32), { mode: 0o600 });
  return {
    dir,
    paths,
    service,
    signer,
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}
function withFakeDump(dir: string, work: () => void) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const dump = join(bin, "pg_dump");
  writeFileSync(
    dump,
    '#!/bin/sh\nwhile [ "$1" != "--file" ]; do shift; done\nshift\nprintf \'synthetic dump\' > "$1"\n',
    { mode: 0o700 },
  );
  const old = process.env.PATH;
  process.env.PATH = bin + ":" + old;
  try {
    work();
  } finally {
    process.env.PATH = old;
  }
}
test("encrypted bundle authenticates all components and binds network, namespace, database", () => {
  const f = setup();
  try {
    withFakeDump(f.dir, () =>
      makeBackup({
        serviceConfig: f.paths.service,
        signerConfig: f.paths.signer,
        journal: f.paths.journal,
        out: f.paths.archive,
        keyFile: f.paths.key,
        quiesced: "yes",
      }),
    );
    const raw = readFileSync(f.paths.archive);
    assert.equal(raw.includes(Buffer.from("synthetic dump")), false);
    assert.equal(raw.includes(Buffer.from(f.signer.keys[0])), false);
    const stage = join(f.dir, "stage");
    const m = openBundle(f.paths.archive, f.paths.key, stage);
    assert.equal(m.network, TESTNET.passphrase);
    assert.equal(m.namespace, f.service.namespace);
    assert.equal(m.sourceDatabase, "127.0.0.1:5432/original");
    assert.equal(
      readFileSync(join(stage, "database.dump"), "utf8"),
      "synthetic dump",
    );
    assert.deepEqual(readdirSync(stage).sort(), [
      "database.dump",
      "journal.json",
      "service.json",
      "signer.json",
    ]);
    const tampered = Buffer.from(raw);
    tampered[tampered.length - 20] ^= 1;
    writeFileSync(join(f.dir, "tampered"), tampered);
    assert.throws(() =>
      openBundle(
        join(f.dir, "tampered"),
        f.paths.key,
        join(f.dir, "bad-stage"),
      ),
    );
    assert.equal(existsSync(join(f.dir, "bad-stage")), false);
    writeFileSync(join(f.dir, "wrong-key"), randomBytes(32), { mode: 0o600 });
    assert.throws(() =>
      openBundle(
        f.paths.archive,
        join(f.dir, "wrong-key"),
        join(f.dir, "wrong-stage"),
      ),
    );
    assert.equal(existsSync(join(f.dir, "wrong-stage")), false);
  } finally {
    f.close();
  }
});

test("backup rejects unquiesced operation and malformed journal; restore refuses source target", async () => {
  const f = setup();
  try {
    const args = {
      serviceConfig: f.paths.service,
      signerConfig: f.paths.signer,
      journal: f.paths.journal,
      out: f.paths.archive,
      keyFile: f.paths.key,
      quiesced: "no",
    };
    assert.throws(() => makeBackup(args), /Stop API/);
    assert.equal(existsSync(f.paths.archive), false);
    writeFileSync(
      f.paths.journal,
      JSON.stringify([{ network: MAINNET.passphrase }]),
      { mode: 0o600 },
    );
    assert.throws(
      () => withFakeDump(f.dir, () => makeBackup({ ...args, quiesced: "yes" })),
      /journal/,
    );
    writeFileSync(f.paths.journal, "[]", { mode: 0o600 });
    withFakeDump(f.dir, () => makeBackup({ ...args, quiesced: "yes" }));
    await assert.rejects(
      restore({
        archive: f.paths.archive,
        keyFile: f.paths.key,
        stage: join(f.dir, "restore"),
        targetUrl: f.service.databaseUrl,
        expectedNetwork: TESTNET.passphrase,
        expectedNamespace: f.service.namespace,
      }),
      /binding/,
    );
    assert.equal(existsSync(join(f.dir, "restore")), false);
    await assert.rejects(
      restore({
        archive: f.paths.archive,
        keyFile: f.paths.key,
        stage: join(f.dir, "wrong-network"),
        targetUrl: "postgresql://user:private@127.0.0.1:5432/recovery",
        expectedNetwork: MAINNET.passphrase,
        expectedNamespace: f.service.namespace,
      }),
      /binding/,
    );
  } finally {
    f.close();
  }
});

test("journal reservations and staged mutations fail closed before database access", async () => {
  const f = setup();
  try {
    const future = Math.floor(Date.now() / 1000) + 180;
    const journal = [
      {
        key: f.service.channels[0] + ":1",
        hash: "a".repeat(64),
        expires: future,
        day: new Date().toISOString().slice(0, 10),
        fee: "1000",
        network: TESTNET.passphrase,
      },
    ];
    assert.equal(
      validateJournal(Buffer.from(JSON.stringify(journal)), TESTNET.passphrase)
        .length,
      1,
    );
    assert.throws(() =>
      validateJournal(Buffer.from(JSON.stringify(journal)), MAINNET.passphrase),
    );
    writeFileSync(f.paths.journal, JSON.stringify(journal), { mode: 0o600 });
    withFakeDump(f.dir, () =>
      makeBackup({
        serviceConfig: f.paths.service,
        signerConfig: f.paths.signer,
        journal: f.paths.journal,
        out: f.paths.archive,
        keyFile: f.paths.key,
        quiesced: "yes",
      }),
    );
    const stage = join(f.dir, "stage");
    const m = openBundle(f.paths.archive, f.paths.key, stage);
    writeFileSync(join(stage, "manifest.json"), JSON.stringify(m), {
      mode: 0o600,
    });
    const target = "postgresql://user:private@127.0.0.1:5432/recovery";
    await assert.rejects(
      recoveryCheck(stage, target, TESTNET.passphrase, f.service.namespace),
      /Unexpired/,
    );
    writeFileSync(join(stage, "journal.json"), "[]");
    await assert.rejects(
      recoveryCheck(stage, target, TESTNET.passphrase, f.service.namespace),
      /integrity/,
    );
  } finally {
    f.close();
  }
});

test("role config mismatch and permissive secret files are rejected", () => {
  const f = setup();
  try {
    assert.doesNotThrow(() =>
      configs(readFileSync(f.paths.service), readFileSync(f.paths.signer)),
    );
    assert.throws(
      () =>
        configs(
          readFileSync(f.paths.service),
          Buffer.from(JSON.stringify({ ...f.signer, namespace: "other" })),
        ),
      /bindings/,
    );
    chmodSync(f.paths.key, 0o644);
    assert.throws(
      () =>
        withFakeDump(f.dir, () =>
          makeBackup({
            serviceConfig: f.paths.service,
            signerConfig: f.paths.signer,
            journal: f.paths.journal,
            out: f.paths.archive,
            keyFile: f.paths.key,
            quiesced: "yes",
          }),
        ),
      /private/,
    );
  } finally {
    f.close();
  }
});

const postgresAvailable = ["initdb", "pg_ctl", "pg_dump", "pg_restore"].every(
  (name) => spawnSync(name, ["--version"], { stdio: "ignore" }).status === 0,
);
test(
  "real PostgreSQL dump restores into an isolated database and gate rejects pending state",
  { skip: !postgresAvailable },
  async () => {
    const f = setup();
    const cluster = join(f.dir, "cluster");
    let started = false;
    let admin: pg.Client | undefined;
    let source: pg.Client | undefined;
    let target: pg.Client | undefined;
    try {
      const port = await freePort();
      const init = spawnSync(
        "initdb",
        ["-D", cluster, "-A", "trust", "--no-instructions"],
        { stdio: "ignore" },
      );
      assert.equal(init.status, 0, "temporary PostgreSQL cluster initialized");
      const start = spawnSync(
        "pg_ctl",
        [
          "-D",
          cluster,
          "-o",
          `-h 127.0.0.1 -p ${port} -k ${f.dir}`,
          "-w",
          "start",
        ],
        { stdio: "ignore" },
      );
      assert.equal(start.status, 0, "temporary PostgreSQL cluster started");
      started = true;
      const base = `postgresql://${userInfo().username}@127.0.0.1:${port}/`;
      admin = new pg.Client({ connectionString: base + "postgres" });
      await admin.connect();
      await admin.query("CREATE DATABASE cardea_source");
      await admin.query("CREATE DATABASE cardea_recovery");
      const sourceUrl = base + "cardea_source",
        targetUrl = base + "cardea_recovery";
      source = new pg.Client({ connectionString: sourceUrl });
      await source.connect();
      await source.query(
        "CREATE TABLE cardea_state (id text PRIMARY KEY, data jsonb NOT NULL)",
      );
      await source.query(
        "CREATE TABLE cardea_audit (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, namespace text NOT NULL, at timestamptz NOT NULL DEFAULT now(), event jsonb NOT NULL)",
      );
      await source.query(
        "CREATE TABLE cardea_archive (namespace text NOT NULL, id text NOT NULL, token_hash text NOT NULL, archived_at timestamptz NOT NULL DEFAULT now(), data jsonb NOT NULL, PRIMARY KEY (namespace,id))",
      );
      await source.query("INSERT INTO cardea_state VALUES ($1,$2)", [
        f.service.namespace,
        {
          version: 1,
          network: TESTNET.passphrase,
          pools: [],
          intents: [],
          sessions: [],
          workerAt: 0,
        },
      ]);
      await source.query(
        "INSERT INTO cardea_audit(namespace,event) VALUES ($1,$2)",
        [f.service.namespace, { action: "test" }],
      );
      writeFileSync(
        f.paths.service,
        JSON.stringify({ ...f.service, databaseUrl: sourceUrl }),
        { mode: 0o600 },
      );
      writeFileSync(
        f.paths.signer,
        JSON.stringify({ ...f.signer, databaseUrl: sourceUrl }),
        { mode: 0o600 },
      );
      makeBackup({
        serviceConfig: f.paths.service,
        signerConfig: f.paths.signer,
        journal: f.paths.journal,
        out: f.paths.archive,
        keyFile: f.paths.key,
        quiesced: "yes",
      });
      const stage = join(f.dir, "real-restore");
      const result = await restore({
        archive: f.paths.archive,
        keyFile: f.paths.key,
        stage,
        targetUrl,
        expectedNetwork: TESTNET.passphrase,
        expectedNamespace: f.service.namespace,
      });
      assert.equal(result.isolatedValid, true);
      assert.equal(result.signingEnabled, false);
      assert.equal(result.auditRows, 1);
      target = new pg.Client({ connectionString: targetUrl });
      await target.connect();
      const row = await target.query(
        "SELECT data FROM cardea_state WHERE id=$1",
        [f.service.namespace],
      );
      assert.equal(row.rows[0].data.network, TESTNET.passphrase);
      const pending = {
        version: 1,
        network: TESTNET.passphrase,
        pools: [],
        intents: [{ state: "UNKNOWN" }],
        sessions: [],
        workerAt: 0,
      };
      await target.query("UPDATE cardea_state SET data=$1 WHERE id=$2", [
        pending,
        f.service.namespace,
      ]);
      await assert.rejects(
        recoveryCheck(
          stage,
          targetUrl,
          TESTNET.passphrase,
          f.service.namespace,
        ),
        /Outstanding/,
      );
      await target.query("UPDATE cardea_state SET data=$1 WHERE id=$2", [
        { ...pending, intents: [], network: MAINNET.passphrase },
        f.service.namespace,
      ]);
      await assert.rejects(
        recoveryCheck(
          stage,
          targetUrl,
          TESTNET.passphrase,
          f.service.namespace,
        ),
        /binding/,
      );
      await target.query("UPDATE cardea_state SET data=$1 WHERE id=$2", [
        { ...pending, intents: [] },
        f.service.namespace,
      ]);
      await target.query(
        "INSERT INTO cardea_audit(namespace,event) VALUES ('foreign', '{}')",
      );
      await assert.rejects(
        recoveryCheck(
          stage,
          targetUrl,
          TESTNET.passphrase,
          f.service.namespace,
        ),
        /Foreign namespace/,
      );
      await assert.rejects(
        restore({
          archive: f.paths.archive,
          keyFile: f.paths.key,
          stage: join(f.dir, "second-stage"),
          targetUrl,
          expectedNetwork: TESTNET.passphrase,
          expectedNamespace: f.service.namespace,
        }),
        /not empty/,
      );
    } finally {
      await target?.end().catch(() => {});
      await source?.end().catch(() => {});
      await admin?.end().catch(() => {});
      if (started)
        spawnSync("pg_ctl", ["-D", cluster, "-m", "immediate", "-w", "stop"], {
          stdio: "ignore",
        });
      f.close();
    }
  },
);

async function freePort() {
  const net = await import("node:net");
  const server = net.createServer();
  return await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        address && typeof address !== "string"
          ? resolve(address.port)
          : reject(new Error("No port")),
      );
    });
  });
}
