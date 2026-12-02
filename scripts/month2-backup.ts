/** Offline, single-installation recovery bundle. Importable helpers live here so
 * restore and the read-only gate use exactly the same format and checks. */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import {
  constants,
  chmodSync,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { validateConfig, type Config } from "../src/config.ts";
import { resolveNetwork } from "../src/network.ts";

const MAGIC = Buffer.from("CARDEA-M2-1\n");
const FILES = [
  "database.dump",
  "service.json",
  "signer.json",
  "journal.json",
] as const;
export type BundleFile = (typeof FILES)[number];
export type Manifest = {
  version: 1;
  network: string;
  namespace: string;
  sourceDatabase: string;
  files: Record<BundleFile, { bytes: number; sha256: string }>;
};
export const isMain = (url: string) =>
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(url);
export function options(argv: string[], names: string[]) {
  const result: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    if (
      !name?.startsWith("--") ||
      !names.includes(name.slice(2)) ||
      !argv[i + 1] ||
      result[name.slice(2)]
    )
      throw new Error("Invalid or missing option");
    result[name.slice(2)] = argv[i + 1];
  }
  for (const name of names)
    if (!result[name]) throw new Error("Missing required option: " + name);
  return result;
}
export function privateFile(path: string, maxBytes = 1024 * 1024): Buffer {
  const s = lstatSync(path);
  if (!s.isFile() || (s.mode & 0o077) !== 0 || s.size > maxBytes)
    throw new Error("Input must be a private regular file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const now = fstatSync(fd);
    if (!now.isFile() || now.ino !== s.ino || now.dev !== s.dev)
      throw new Error("Input changed during open");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function keyFrom(path: string) {
  const key = privateFile(path, 32);
  if (key.length !== 32)
    throw new Error("Key file must contain exactly 32 raw bytes");
  return key;
}
export function configs(
  serviceData: Buffer,
  signerData: Buffer,
): { service: Config; signer: Config } {
  const service = validateConfig(
    JSON.parse(serviceData.toString("utf8")),
    "service",
  );
  const signer = validateConfig(
    JSON.parse(signerData.toString("utf8")),
    "signer",
  );
  if (
    service.network !== signer.network ||
    service.namespace !== signer.namespace ||
    JSON.stringify(service.sponsors) !== JSON.stringify(signer.sponsors) ||
    JSON.stringify(service.channels) !== JSON.stringify(signer.channels) ||
    service.feePayer !== signer.feePayer ||
    service.baseFee !== signer.baseFee
  )
    throw new Error("Service and signer bindings disagree");
  resolveNetwork(service.network);
  return { service, signer };
}
export function databaseId(url: string) {
  const u = new URL(url);
  if (
    !["postgres:", "postgresql:"].includes(u.protocol) ||
    !u.hostname ||
    !u.pathname ||
    u.pathname === "/"
  )
    throw new Error("Dedicated PostgreSQL URL required");
  return `${u.hostname.toLowerCase()}:${u.port || "5432"}${decodeURIComponent(u.pathname)}`;
}
export function pgEnv(url: string) {
  const u = new URL(url);
  databaseId(url);
  if (u.search || u.hash)
    throw new Error("PostgreSQL URL query parameters are unsupported");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PGHOST: u.hostname,
    PGPORT: u.port || "5432",
    PGDATABASE: decodeURIComponent(u.pathname.slice(1)),
    PGUSER: decodeURIComponent(u.username),
    PGCONNECT_TIMEOUT: "5",
  };
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  else delete env.PGPASSWORD;
  return env;
}
export function runPg(binary: string, args: string[], url: string) {
  const r = spawnSync(binary, args, {
    env: pgEnv(url),
    stdio: "ignore",
    timeout: 30 * 60 * 1000,
  });
  if (r.error || r.status !== 0)
    throw new Error(binary + " failed (details suppressed)");
}
export function sha(path: string) {
  const h = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const b = Buffer.alloc(65536);
    let n: number;
    while ((n = readSync(fd, b, 0, b.length, null)) > 0)
      h.update(b.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return h.digest("hex");
}
export function validateJournal(data: Buffer, network: string) {
  const rows: unknown = JSON.parse(data.toString("utf8"));
  if (!Array.isArray(rows)) throw new Error("Invalid signer journal");
  const keys = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object")
      throw new Error("Invalid signer journal row");
    const r = row as Record<string, unknown>;
    if (
      r.network !== network ||
      typeof r.key !== "string" ||
      !/^G[A-Z2-7]{55}:[0-9]+$/.test(r.key) ||
      typeof r.hash !== "string" ||
      !/^[a-f0-9]{64}$/.test(r.hash) ||
      typeof r.day !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(r.day) ||
      typeof r.expires !== "number" ||
      !Number.isSafeInteger(r.expires) ||
      typeof r.fee !== "string" ||
      !/^\d+$/.test(r.fee) ||
      keys.has(r.key)
    )
      throw new Error("Invalid or mismatched signer journal row");
    keys.add(r.key);
  }
  return rows as Record<string, unknown>[];
}
function writeAll(fd: number, b: Buffer) {
  let at = 0;
  while (at < b.length) at += writeSync(fd, b, at, b.length - at);
}
function copyIntoCipher(path: string, update: (b: Buffer) => void) {
  const fd = openSync(path, "r");
  try {
    const b = Buffer.alloc(65536);
    let n: number;
    while ((n = readSync(fd, b, 0, b.length, null)) > 0)
      update(b.subarray(0, n));
  } finally {
    closeSync(fd);
  }
}
export function makeBackup(o: {
  serviceConfig: string;
  signerConfig: string;
  journal: string;
  out: string;
  keyFile: string;
  quiesced: string;
}) {
  if (o.quiesced !== "yes")
    throw new Error("Stop API, worker and signer first; pass --quiesced yes");
  const key = keyFrom(o.keyFile);
  const serviceData = privateFile(o.serviceConfig),
    signerData = privateFile(o.signerConfig),
    journalData = privateFile(o.journal);
  const { service } = configs(serviceData, signerData);
  validateJournal(journalData, service.network);
  const dir = mkdtempSync(join(tmpdir(), "cardea-month2-"));
  chmodSync(dir, 0o700);
  let outputCreated = false;
  try {
    const paths: Record<BundleFile, string> = {
      "database.dump": join(dir, "database.dump"),
      "service.json": join(dir, "service.json"),
      "signer.json": join(dir, "signer.json"),
      "journal.json": join(dir, "journal.json"),
    };
    runPg(
      "pg_dump",
      [
        "--format=custom",
        "--no-owner",
        "--no-acl",
        "--file",
        paths["database.dump"],
      ],
      service.databaseUrl,
    );
    for (const [name, data] of [
      ["service.json", serviceData],
      ["signer.json", signerData],
      ["journal.json", journalData],
    ] as const) {
      const fd = openSync(
        paths[name],
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600,
      );
      try {
        writeAll(fd, data);
      } finally {
        closeSync(fd);
      }
    }
    const files = Object.fromEntries(
      FILES.map((name) => [
        name,
        { bytes: statSync(paths[name]).size, sha256: sha(paths[name]) },
      ]),
    ) as Manifest["files"];
    const manifest: Manifest = {
      version: 1,
      network: service.network,
      namespace: service.namespace,
      sourceDatabase: databaseId(service.databaseUrl),
      files,
    };
    const header = Buffer.from(JSON.stringify(manifest));
    if (header.length > 65536) throw new Error("Manifest too large");
    const iv = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", key, iv);
    const fd = openSync(
      o.out,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600,
    );
    outputCreated = true;
    try {
      writeAll(fd, MAGIC);
      writeAll(fd, iv);
      const update = (b: Buffer) => writeAll(fd, cipher.update(b));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(header.length);
      update(length);
      update(header);
      for (const name of FILES) copyIntoCipher(paths[name], update);
      writeAll(fd, cipher.final());
      writeAll(fd, cipher.getAuthTag());
    } finally {
      closeSync(fd);
    }
    return {
      network: manifest.network,
      namespace: manifest.namespace,
      archive: o.out,
    };
  } catch (e) {
    if (outputCreated) rmSync(o.out, { force: true });
    throw e;
  } finally {
    rmSync(dir, { recursive: true, force: true });
    key.fill(0);
  }
}
export function openBundle(
  archive: string,
  keyFile: string,
  stage: string,
): Manifest {
  const key = keyFrom(keyFile);
  const source = openSync(archive, constants.O_RDONLY | constants.O_NOFOLLOW);
  let created = false;
  try {
    const size = fstatSync(source).size;
    if (size < MAGIC.length + 12 + 4 + 16 || !fstatSync(source).isFile())
      throw new Error("Invalid archive");
    const prefix = Buffer.alloc(MAGIC.length + 12),
      tag = Buffer.alloc(16);
    readSync(source, prefix, 0, prefix.length, 0);
    readSync(source, tag, 0, 16, size - 16);
    if (!prefix.subarray(0, MAGIC.length).equals(MAGIC))
      throw new Error("Invalid archive format");
    mkdirSync(stage, { mode: 0o700 });
    created = true;
    const plain = join(stage, "bundle.plain");
    const out = openSync(
      plain,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      0o600,
    );
    try {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        key,
        prefix.subarray(MAGIC.length),
      );
      decipher.setAuthTag(tag);
      const b = Buffer.alloc(65536);
      let pos = prefix.length;
      while (pos < size - 16) {
        const n = readSync(
          source,
          b,
          0,
          Math.min(b.length, size - 16 - pos),
          pos,
        );
        if (!n) throw new Error("Truncated archive");
        writeAll(out, decipher.update(b.subarray(0, n)));
        pos += n;
      }
      writeAll(out, decipher.final());
    } finally {
      closeSync(out);
    }
    const fd = openSync(plain, "r");
    try {
      const len = Buffer.alloc(4);
      if (readSync(fd, len, 0, 4, 0) !== 4 || len.readUInt32BE(0) > 65536)
        throw new Error("Invalid manifest");
      const hb = Buffer.alloc(len.readUInt32BE(0));
      if (readSync(fd, hb, 0, hb.length, 4) !== hb.length)
        throw new Error("Invalid manifest");
      const m = JSON.parse(hb.toString("utf8")) as Manifest;
      if (
        m.version !== 1 ||
        !m.namespace ||
        !m.sourceDatabase ||
        !m.files ||
        !FILES.every(
          (n) =>
            Number.isSafeInteger(m.files[n]?.bytes) &&
            m.files[n].bytes >= 0 &&
            /^[a-f0-9]{64}$/.test(m.files[n].sha256),
        )
      )
        throw new Error("Invalid manifest");
      resolveNetwork(m.network);
      let pos = 4 + hb.length;
      for (const name of FILES) {
        const target = openSync(
          join(stage, name),
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
          0o600,
        );
        try {
          let remaining = m.files[name].bytes;
          const b = Buffer.alloc(65536);
          while (remaining > 0) {
            const n = readSync(fd, b, 0, Math.min(remaining, b.length), pos);
            if (!n) throw new Error("Truncated bundle");
            writeAll(target, b.subarray(0, n));
            pos += n;
            remaining -= n;
          }
        } finally {
          closeSync(target);
        }
        if (sha(join(stage, name)) !== m.files[name].sha256)
          throw new Error("Bundle integrity failure");
      }
      if (pos !== fstatSync(fd).size) throw new Error("Unexpected bundle data");
      const { service } = configs(
        readFileSync(join(stage, "service.json")),
        readFileSync(join(stage, "signer.json")),
      );
      if (
        service.network !== m.network ||
        service.namespace !== m.namespace ||
        databaseId(service.databaseUrl) !== m.sourceDatabase
      )
        throw new Error("Manifest binding mismatch");
      validateJournal(readFileSync(join(stage, "journal.json")), m.network);
      rmSync(plain);
      return m;
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if (created) rmSync(stage, { recursive: true, force: true });
    throw e;
  } finally {
    closeSync(source);
    key.fill(0);
  }
}
if (isMain(import.meta.url)) {
  try {
    const o = options(process.argv.slice(2), [
      "service-config",
      "signer-config",
      "journal",
      "out",
      "key-file",
      "quiesced",
    ]);
    const result = makeBackup({
      serviceConfig: o["service-config"],
      signerConfig: o["signer-config"],
      journal: o.journal,
      out: o.out,
      keyFile: o["key-file"],
      quiesced: o.quiesced,
    });
    console.log(JSON.stringify(result));
  } catch {
    console.error(
      "Month-2 backup failed; no archive retained. Check private inputs, stopped services and PostgreSQL access.",
    );
    process.exitCode = 1;
  }
}
