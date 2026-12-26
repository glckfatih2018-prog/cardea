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
  assets?: { code: string; issuer: string; sac: string }[];
  asset?: { code: string; issuer: string; sac: string };
};

/**
 * An honest frontend must not ask Freighter to sign an arbitrary XDR supplied
 * by the API. Independently recognize the sponsored Classic asset onboarding body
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
  const invalid = () => {
    throw new Error("Unexpected onboarding transaction");
  };
  if (
    (accountOnly && (prepared.asset || prepared.assets)) ||
    (prepared.asset && prepared.assets)
  )
    invalid();
  const lines: Asset[] = [];
  if (!accountOnly) {
    const list =
      prepared.assets ?? (prepared.asset ? [prepared.asset] : undefined);
    if (!list) lines.push(new Asset("USDC", profile.issuer));
    else {
      if (!Array.isArray(list) || !list.length || list.length > 8) invalid();
      const unique = new Set<string>();
      for (const a of list) {
        if (
          !a ||
          !/^[A-Za-z0-9]{1,12}$/.test(a.code) ||
          !StrKey.isValidEd25519PublicKey(a.issuer) ||
          a.issuer === recipient ||
          !StrKey.isValidContract(a.sac) ||
          unique.has(a.sac)
        )
          invalid();
        if (
          a.code.toUpperCase() === "USDC" &&
          (!prepared.assets || a.code !== "USDC" || a.issuer !== profile.issuer)
        )
          invalid();
        const asset = new Asset(a.code, a.issuer);
        if (asset.contractId(profile.passphrase) !== a.sac) invalid();
        unique.add(a.sac);
        lines.push(asset);
      }
    }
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
    2 + lines.length + (ops[1]?.type === "createAccount" ? 1 : 0)
  )
    throw new Error("Unexpected onboarding transaction");
  const begin = ops[0],
    maybeCreate = ops[1]?.type === "createAccount" ? ops[1] : null,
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
  for (const asset of lines)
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
