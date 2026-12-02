/** Read-only gate for an isolated restore. A pass never starts the signer. */
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import {
  configs,
  databaseId,
  isMain,
  options,
  sha,
  validateJournal,
  type Manifest,
} from "./month2-backup.ts";

export type CheckResult = {
  isolatedValid: true;
  signingEnabled: false;
  network: string;
  namespace: string;
  stateRows: number;
  auditRows: number;
  archiveRows: number;
  journalRows: number;
};
export async function recoveryCheck(
  stage: string,
  targetUrl: string,
  expectedNetwork: string,
  expectedNamespace: string,
): Promise<CheckResult> {
  if ((statSync(stage).mode & 0o077) !== 0)
    throw new Error("Stage directory must be private");
  const manifest = JSON.parse(
    readFileSync(join(stage, "manifest.json"), "utf8"),
  ) as Manifest;
  for (const name of [
    "database.dump",
    "service.json",
    "signer.json",
    "journal.json",
  ] as const)
    if (sha(join(stage, name)) !== manifest.files?.[name]?.sha256)
      throw new Error("Staged file integrity failure");
  const { service } = configs(
    readFileSync(join(stage, "service.json")),
    readFileSync(join(stage, "signer.json")),
  );
  if (
    manifest.network !== expectedNetwork ||
    manifest.namespace !== expectedNamespace ||
    service.network !== expectedNetwork ||
    service.namespace !== expectedNamespace ||
    manifest.sourceDatabase !== databaseId(service.databaseUrl) ||
    databaseId(targetUrl) === manifest.sourceDatabase
  )
    throw new Error("Recovery binding mismatch");
  const target = new URL(targetUrl);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(target.hostname))
    throw new Error("Recovery target must be loopback");
  const rows = validateJournal(
    readFileSync(join(stage, "journal.json")),
    expectedNetwork,
  );
  if (rows.some((r) => Number(r.expires) > Math.floor(Date.now() / 1000)))
    throw new Error(
      "Unexpired signer journal reservations require reconciliation",
    );
  const client = new pg.Client({
    connectionString: targetUrl,
    connectionTimeoutMillis: 5000,
  });
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    const state = await client.query("SELECT id,data FROM cardea_state");
    if (
      state.rowCount !== 1 ||
      state.rows[0].id !== expectedNamespace ||
      state.rows[0].data?.network !== expectedNetwork ||
      state.rows[0].data?.version !== 1 ||
      !Array.isArray(state.rows[0].data?.pools) ||
      !Array.isArray(state.rows[0].data?.intents)
    )
      throw new Error("Restored state binding invalid");
    const data = state.rows[0].data;
    if (
      data.haltReason ||
      data.intents.some((i: any) =>
        ["AWAITING_SIGNATURE", "READY", "UNKNOWN"].includes(i.state),
      )
    )
      throw new Error("Outstanding or halted state requires reconciliation");
    const audits = await client.query(
      "SELECT DISTINCT namespace FROM cardea_audit",
    );
    const archives = await client.query(
      "SELECT DISTINCT namespace FROM cardea_archive",
    );
    if (
      [...audits.rows, ...archives.rows].some(
        (r) => r.namespace !== expectedNamespace,
      )
    )
      throw new Error("Foreign namespace in restored database");
    const counts = await client.query(
      "SELECT (SELECT count(*)::int FROM cardea_audit) AS audit, (SELECT count(*)::int FROM cardea_archive) AS archive",
    );
    await client.query("COMMIT");
    return {
      isolatedValid: true,
      signingEnabled: false,
      network: expectedNetwork,
      namespace: expectedNamespace,
      stateRows: 1,
      auditRows: counts.rows[0].audit,
      archiveRows: counts.rows[0].archive,
      journalRows: rows.length,
    };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end().catch(() => {});
  }
}
if (isMain(import.meta.url)) {
  try {
    const o = options(process.argv.slice(2), [
      "stage",
      "target-url",
      "expected-network",
      "expected-namespace",
    ]);
    const result = await recoveryCheck(
      o.stage,
      o["target-url"],
      o["expected-network"],
      o["expected-namespace"],
    );
    writeFileSync(
      join(o.stage, "recovery-check.json"),
      JSON.stringify(result) + "\n",
      { mode: 0o600, flag: "w" },
    );
    console.log(JSON.stringify(result));
  } catch {
    console.error(
      "Recovery check failed; signing remains disabled. Inspect isolated state and reconcile outstanding work.",
    );
    process.exitCode = 1;
  }
}
