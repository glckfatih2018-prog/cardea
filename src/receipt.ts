import {
  FeeBumpTransaction,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import type { Cardea } from "./service.ts";
import type { Intent, PoolAsset } from "./model.ts";
import { hex } from "./stellar.ts";

export type Receipt =
  | { state: "pending" | "invalid"; hash: string; network: string }
  | {
      state: "successful" | "closed" | "transferred";
      hash: string;
      network: string;
      recipient: string;
      ledger: number;
      observedLedger: number;
    };

const hashPattern = /^[a-f0-9]{64}$/;
export class ReceiptUnavailable extends Error {
  constructor() {
    super("Receipt unavailable");
  }
}
const unavailable = () => new ReceiptUnavailable();

/** A hash is eligible only if it belongs to a signed, public onboarding intent. */
async function publicIntent(app: Cardea, hash: string): Promise<Intent | null> {
  const state = await app.store.read();
  if (state.network !== app.networkProfile.passphrase) throw unavailable();
  const matches = state.intents.filter(
    (i) => i.hash === hash || i.innerHash === hash || i.landedHash === hash,
  );
  if (!matches.length) {
    const archived = await app.store.db.query(
      `SELECT data FROM cardea_archive WHERE namespace=$1
       AND (data->>'hash'=$2 OR data->>'innerHash'=$2 OR data->>'landedHash'=$2)
       LIMIT 2`,
      [app.store.namespace, hash],
    );
    matches.push(...archived.rows.map((r) => r.data as Intent));
  }
  if (matches.length !== 1) throw unavailable();
  const intent = matches[0];
  const pool = state.pools.find((p) => p.id === intent.pool);
  // Never expose a private admission or a pool whose current access is private.
  if (
    intent.kind !== "onboard" ||
    intent.admission !== "public" ||
    !intent.hash ||
    !intent.envelope ||
    !pool ||
    pool.access !== "public"
  )
    throw unavailable();
  return intent;
}

/** Compare the live envelope with the signed inner transaction stored by Cardea. */
function verifiedResult(
  app: Cardea,
  intent: Intent,
  result: NonNullable<Awaited<ReturnType<Cardea["chain"]["result"]>>>,
) {
  try {
    const network = app.networkProfile.passphrase;
    const expected = TransactionBuilder.fromXdr(intent.envelope!, network);
    const signed =
      expected instanceof FeeBumpTransaction
        ? expected.innerTransaction
        : expected;
    const live = TransactionBuilder.fromXdr(result.envelope_xdr, network);
    const inner =
      live instanceof FeeBumpTransaction ? live.innerTransaction : live;
    if (!(signed instanceof Transaction) || !(inner instanceof Transaction))
      return false;
    const innerHash = hex(inner.hash());
    const outerHash = hex(live.hash());
    if (
      innerHash !== hex(signed.hash()) ||
      inner.toXdr() !== signed.toXdr() ||
      (result.hash !== innerHash && result.hash !== outerHash) ||
      (result.inner_transaction &&
        result.inner_transaction.hash !== innerHash) ||
      (result.fee_bump_transaction &&
        result.fee_bump_transaction.hash !== outerHash) ||
      (result.fee_account &&
        result.fee_account !==
          (live instanceof FeeBumpTransaction ? live.feeSource : inner.source))
    )
      return false;
    return true;
  } catch {
    return false;
  }
}

function entrySponsors(
  account: NonNullable<Awaited<ReturnType<Cardea["chain"]["account"]>>>,
  intent: Intent,
  asset: PoolAsset | undefined,
  issuer: string,
) {
  const sponsors: string[] = intent.trustlineOnly
    ? []
    : [account.sponsor ?? ""];
  if (!intent.accountOnly)
    for (const expected of intent.assets ?? [
      asset ?? { code: "USDC", issuer },
    ]) {
      const matches = account.balances.filter(
        (b) =>
          b.asset_code === expected.code && b.asset_issuer === expected.issuer,
      );
      if (matches.length > 1) return null;
      sponsors.push(matches[0]?.sponsor ?? "");
    }
  return sponsors;
}

/** Read-only receipt: no caller-provided address, pool id, or network. */
export async function recipientReceipt(
  app: Cardea,
  hash: string,
): Promise<Receipt> {
  if (!hashPattern.test(hash)) throw unavailable();
  const intent = await publicIntent(app, hash);
  if (!intent) throw unavailable();
  const base = { hash, network: app.networkProfile.name };
  const snapshot = await app.chain.snapshot(); // Horizon verifies passphrase and freshness.
  const result =
    (await app.chain.result(hash)) ??
    (intent.innerHash && intent.innerHash !== hash
      ? await app.chain.result(intent.innerHash)
      : null);
  if (!result) return { ...base, state: "pending" };
  if (
    !verifiedResult(app, intent, result) ||
    !result.successful ||
    !Number.isSafeInteger(result.ledger) ||
    result.ledger <= 0
  )
    return { ...base, state: "invalid" };
  if (snapshot.ledger < result.ledger)
    throw new Error("Ledger observation unavailable");
  const observed = await app.chain.accountWithLedger(intent.recipient);
  const end = await app.chain.snapshot();
  if (
    observed.ledger === null ||
    observed.ledger < result.ledger ||
    observed.ledger !== snapshot.ledger ||
    end.ledger !== snapshot.ledger ||
    (observed.account && observed.account.account_id !== intent.recipient)
  )
    throw new Error("Ledger observation unavailable");
  const detail = {
    ...base,
    recipient: intent.recipient,
    ledger: result.ledger,
    observedLedger: observed.ledger,
  };
  if (!observed.account) return { ...detail, state: "closed" };
  const sponsors = entrySponsors(
    observed.account,
    intent,
    intent.asset,
    app.networkProfile.issuer,
  );
  if (!sponsors || sponsors.length === 0) return { ...base, state: "invalid" };
  if (sponsors.every((s) => s === intent.sponsor))
    return { ...detail, state: "successful" };
  if (sponsors.some((s) => s && s !== intent.sponsor))
    return { ...detail, state: "transferred" };
  return { ...detail, state: "closed" };
}
