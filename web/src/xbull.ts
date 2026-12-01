import { Keypair, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";

/** xBull supports an extension and a web/mobile popup. It does not expose a
 * reliable getNetwork call; the returned signature is verified against the
 * exact server-selected Stellar passphrase before it leaves this browser. */
export async function connectXBull(): Promise<string> {
  const { xBullWalletConnect } =
    await import("@creit.tech/xbull-wallet-connect");
  const bridge = new xBullWalletConnect({ preferredTarget: "extension" });
  try {
    const address = await bridge.connect();
    Keypair.fromPublicKey(address);
    return address;
  } finally {
    bridge.closeConnections();
  }
}

export function verifyWalletSignature(
  unsignedXdr: string,
  signedXdr: string,
  recipient: string,
  passphrase: string,
): void {
  const unsigned = TransactionBuilder.fromXdr(unsignedXdr, passphrase);
  const signed = TransactionBuilder.fromXdr(signedXdr, passphrase);
  if (
    !(unsigned instanceof Transaction) ||
    !(signed instanceof Transaction) ||
    unsigned.signatures.length !== 0 ||
    signed.signatures.length !== 1 ||
    signedXdr.length > 20000
  )
    throw new Error("Wallet returned an unexpected transaction");
  const expected = unsigned.signatureBase();
  const actual = signed.signatureBase();
  const key = Keypair.fromPublicKey(recipient);
  if (
    expected.length !== actual.length ||
    !expected.every((byte, n) => byte === actual[n]) ||
    !key.verify(unsigned.hash(), signed.signatures[0].signature) ||
    !key
      .signatureHint()
      .every((byte, n) => byte === signed.signatures[0].hint.value[n])
  )
    throw new Error("Wallet returned an unexpected transaction");
}

export async function signXBull(
  xdr: string,
  recipient: string,
  passphrase: string,
): Promise<string> {
  const { xBullWalletConnect } =
    await import("@creit.tech/xbull-wallet-connect");
  const bridge = new xBullWalletConnect({ preferredTarget: "extension" });
  try {
    const signed = await bridge.sign({
      xdr,
      publicKey: recipient,
      network: passphrase,
    });
    verifyWalletSignature(xdr, signed, recipient, passphrase);
    return signed;
  } finally {
    bridge.closeConnections();
  }
}
