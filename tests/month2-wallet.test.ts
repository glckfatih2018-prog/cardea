import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { onboarding } from "../src/stellar.ts";
import { TESTNET, MAINNET } from "../src/network.ts";
import { verifyWalletSignature } from "../web/src/xbull.ts";

test("second-wallet signature must cover the exact request and configured network", () => {
  const recipient = Keypair.random();
  const input = {
    channel: Keypair.random().publicKey(),
    sponsor: Keypair.random().publicKey(),
    recipient: recipient.publicKey(),
    sequence: "1",
    expires: Math.floor(Date.now() / 1000) + 100,
  };
  const original = onboarding(input, TESTNET);
  const signed = TransactionBuilder.fromXdr(
    original.toXdr(),
    TESTNET.passphrase,
  );
  signed.sign(recipient);
  assert.doesNotThrow(() =>
    verifyWalletSignature(
      original.toXdr(),
      signed.toXdr(),
      recipient.publicKey(),
      TESTNET.passphrase,
    ),
  );
  assert.throws(() =>
    verifyWalletSignature(
      original.toXdr(),
      signed.toXdr(),
      Keypair.random().publicKey(),
      TESTNET.passphrase,
    ),
  );
  assert.throws(() =>
    verifyWalletSignature(
      original.toXdr(),
      signed.toXdr(),
      recipient.publicKey(),
      MAINNET.passphrase,
    ),
  );
  const extra = TransactionBuilder.fromXdr(
    original.toXdr(),
    TESTNET.passphrase,
  );
  extra.sign(recipient, Keypair.random());
  assert.throws(() =>
    verifyWalletSignature(
      original.toXdr(),
      extra.toXdr(),
      recipient.publicKey(),
      TESTNET.passphrase,
    ),
  );
  const modified = onboarding(
    { ...input, expires: input.expires + 1 },
    TESTNET,
  );
  modified.sign(recipient);
  assert.throws(() =>
    verifyWalletSignature(
      original.toXdr(),
      modified.toXdr(),
      recipient.publicKey(),
      TESTNET.passphrase,
    ),
  );
});
