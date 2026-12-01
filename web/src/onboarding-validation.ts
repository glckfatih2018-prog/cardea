import {
  Account,
  Asset,
  StrKey,
  Transaction,
  TransactionBuilder,
  Operation,
} from "@stellar/stellar-sdk";
import { parseNetworkInfo, type NetworkInfo } from "./network.ts";

const TRUST_LIMIT = "922337203685.4775807";

export type PreparedOnboarding = {
  xdr: string;
  expires: number;
  network: string;
  sponsorship?: "account" | "trustline";
  asset?: { code: string; issuer: string; sac: string };
};

/**
 * An honest frontend must not ask Freighter to sign an arbitrary XDR supplied
 * by the API. Independently recognize the one sponsored USDC onboarding body
 * the user expects, then compare its complete signature base to a rebuilt
 * transaction. The institution signer separately validates its own policy.
 */
export function validatePreparedOnboarding(
  prepared: PreparedOnboarding,
  recipient: string,
  network: NetworkInfo,
  at = Math.floor(Date.now() / 1000),
): void {
  const profile = parseNetworkInfo(network);
  const accountOnly = prepared?.sponsorship === "account";
  if (
    prepared?.sponsorship &&
    !["account", "trustline"].includes(prepared.sponsorship)
  )
    throw new Error("Unexpected onboarding transaction");
  if (accountOnly && prepared.asset)
    throw new Error("Unexpected onboarding transaction");
  let asset: Asset | undefined;
  if (!accountOnly) {
    if (prepared.asset) {
      if (
        !/^[A-Za-z0-9]{1,12}$/.test(prepared.asset.code) ||
        prepared.asset.code.toUpperCase() === "USDC" ||
        !StrKey.isValidEd25519PublicKey(prepared.asset.issuer) ||
        !StrKey.isValidContract(prepared.asset.sac)
      )
        throw new Error("Unexpected onboarding transaction");
      asset = new Asset(prepared.asset.code, prepared.asset.issuer);
      if (asset.contractId(profile.passphrase) !== prepared.asset.sac)
        throw new Error("Unexpected onboarding transaction");
    } else asset = new Asset("USDC", profile.issuer);
  }
  if (
    !prepared ||
    typeof prepared.xdr !== "string" ||
    prepared.xdr.length > 20000 ||
    prepared.network !== profile.passphrase ||
    !StrKey.isValidEd25519PublicKey(recipient) ||
    !Number.isSafeInteger(prepared.expires) ||
    prepared.expires <= at ||
    prepared.expires > Math.min(at + 180, (Math.floor(at / 86400) + 1) * 86400)
  )
    throw new Error("Unexpected onboarding transaction");

  let tx: ReturnType<typeof TransactionBuilder.fromXdr>;
  try {
    tx = TransactionBuilder.fromXdr(prepared.xdr, profile.passphrase);
  } catch {
    throw new Error("Unexpected onboarding transaction");
  }
  if (
    !(tx instanceof Transaction) ||
    tx.signatures.length !== 0 ||
    tx.fee !== "0" ||
    !StrKey.isValidEd25519PublicKey(tx.source) ||
    tx.source === recipient ||
    !/^\d+$/.test(tx.sequence) ||
    BigInt(tx.sequence) < 1n ||
    tx.timeBounds?.minTime !== "0" ||
    tx.timeBounds.maxTime !== String(prepared.expires)
  )
    throw new Error("Unexpected onboarding transaction");

  const ops = tx.operations as Array<Record<string, any>>;
  if (
    ops.length !==
    (accountOnly ? 3 : ops.some((op) => op.type === "createAccount") ? 4 : 3)
  )
    throw new Error("Unexpected onboarding transaction");
  const begin = ops[0],
    maybeCreate = ops[1]?.type === "createAccount" ? ops[1] : null,
    change = accountOnly ? null : ops[maybeCreate ? 2 : 1],
    end = ops[ops.length - 1];
  const sponsor = begin?.source;
  if (
    begin?.type !== "beginSponsoringFutureReserves" ||
    !StrKey.isValidEd25519PublicKey(sponsor) ||
    sponsor === recipient ||
    sponsor === tx.source ||
    begin.sponsoredId !== recipient ||
    (maybeCreate &&
      (maybeCreate.type !== "createAccount" ||
        maybeCreate.source !== sponsor ||
        maybeCreate.destination !== recipient ||
        maybeCreate.startingBalance !== "0.0000000")) ||
    (accountOnly && !maybeCreate) ||
    (!accountOnly &&
      (change?.type !== "changeTrust" ||
        change.source !== recipient ||
        change.limit !== TRUST_LIMIT ||
        !(change.line instanceof Asset) ||
        change.line.getCode() !== asset!.getCode() ||
        change.line.getIssuer() !== asset!.getIssuer())) ||
    end?.type !== "endSponsoringFutureReserves" ||
    end.source !== recipient
  )
    throw new Error("Unexpected onboarding transaction");

  let expected = new TransactionBuilder(
    new Account(tx.source, (BigInt(tx.sequence) - 1n).toString()),
    { fee: "0", networkPassphrase: profile.passphrase },
  ).addOperation(
    Operation.beginSponsoringFutureReserves({
      source: sponsor,
      sponsoredId: recipient,
    }),
  );
  if (maybeCreate)
    expected = expected.addOperation(
      Operation.createAccount({
        source: sponsor,
        destination: recipient,
        startingBalance: "0",
      }),
    );
  if (asset)
    expected = expected.addOperation(
      Operation.changeTrust({
        source: recipient,
        asset,
        limit: TRUST_LIMIT,
      }),
    );
  const rebuilt = expected
    .addOperation(Operation.endSponsoringFutureReserves({ source: recipient }))
    .setTimebounds(0, prepared.expires)
    .build();
  const actualBytes = tx.signatureBase();
  const expectedBytes = rebuilt.signatureBase();
  if (
    actualBytes.length !== expectedBytes.length ||
    !actualBytes.every((byte, index) => byte === expectedBytes[index])
  )
    throw new Error("Unexpected onboarding transaction");
}
