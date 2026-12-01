/** Restore only into a distinct, empty loopback database. Stages signer files. */
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import {
  databaseId,
  isMain,
  openBundle,
  options,
  runPg,
  type Manifest,
} from "./month2-backup.ts";
import { recoveryCheck } from "./month2-recovery-check.ts";

export async function restore(o: {
  archive: string;
  keyFile: string;
  stage: string;
  targetUrl: string;
  expectedNetwork: string;
  expectedNamespace: string;
}) {
  const target = new URL(o.targetUrl);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(target.hostname))
    throw new Error("Recovery target must be loopback");
  const m = openBundle(o.archive, o.keyFile, o.stage);
  try {
    if (
      m.network !== o.expectedNetwork ||
      m.namespace !== o.expectedNamespace ||
      databaseId(o.targetUrl) === m.sourceDatabase
    )
      throw new Error("Recovery binding mismatch");
    const client = new pg.Client({
      connectionString: o.targetUrl,
      connectionTimeoutMillis: 5000,
    });
    try {
      await client.connect();
      const r = await client.query(
        "SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')",
      );
      if (r.rows[0].n !== 0) throw new Error("Recovery target is not empty");
    } finally {
      await client.end().catch(() => {});
    }
    runPg(
      "pg_restore",
      [
        "--single-transaction",
        "--exit-on-error",
        "--no-owner",
        "--no-acl",
        "--dbname",
        new URL(o.targetUrl).pathname.slice(1),
        join(o.stage, "database.dump"),
      ],
      o.targetUrl,
    );
    // Keep the original manifest in the private staging directory for repeatable checks.
    writeFileSync(join(o.stage, "manifest.json"), JSON.stringify(m) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    const result = await recoveryCheck(
      o.stage,
      o.targetUrl,
      o.expectedNetwork,
      o.expectedNamespace,
    );
    writeFileSync(
      join(o.stage, "recovery-check.json"),
      JSON.stringify(result) + "\n",
      { mode: 0o600, flag: "wx" },
    );
    return result;
  } catch (e) {
    rmSync(o.stage, { recursive: true, force: true });
    throw e;
  }
}
if (isMain(import.meta.url)) {
  try {
    const o = options(process.argv.slice(2), [
      "archive",
      "key-file",
      "stage",
      "target-url",
      "expected-network",
      "expected-namespace",
    ]);
    const result = await restore({
      archive: o.archive,
      keyFile: o["key-file"],
      stage: o.stage,
      targetUrl: o["target-url"],
      expectedNetwork: o["expected-network"],
      expectedNamespace: o["expected-namespace"],
    });
    console.log(JSON.stringify(result));
  } catch {
    console.error(
      "Month-2 restore failed; no signing files installed. Isolated target may need disposal.",
    );
    process.exitCode = 1;
  }
}
