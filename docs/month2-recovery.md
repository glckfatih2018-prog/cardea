# Month-2 recovery package

This package captures one Cardea installation's **entire dedicated local PostgreSQL database**, service and signer configuration, and signer journal in one AES-256-GCM archive. The authenticated manifest records SHA-256 and byte length for every member, plus the Stellar network passphrase, namespace and source database identity. A random 96-bit nonce is used for each archive. The 32-byte key is a raw file, separate from the archive. Keep both off-host in separate restricted storage. Losing the key makes the archive unrecoverable; possessing both reveals signing keys, database credentials and recipient data.

The commands below use `npx tsx` from the repository root. They do not contact Horizon, sign, submit, start services, alter a production database, or copy recovered secrets into live paths. PostgreSQL 17 client tools (`pg_dump`, `pg_restore`) must be on `PATH`. Use a matching client major version for the server. The operator must create and own the destination recovery database beforehand.

## Backup

1. Set a restrictive shell umask (`umask 077`). Create a key once with `openssl rand 32 > /secure/off-host/month2.key`; set mode `0600`. Do not place it in the repository or put its bytes on a command line. Preserve it independently of the archive.
2. Stop API, worker **and signer** for this installation; verify all three are stopped. This is the consistency boundary between the PostgreSQL state and signer journal. Do not run two signer processes against one journal. `--quiesced yes` is an operator attestation, not an automatic process check.
3. Run:

   ```sh
   npx tsx scripts/month2-backup.ts \
     --service-config /etc/cardea-mainnet/config.json \
     --signer-config /etc/cardea-mainnet-signer/config.json \
     --journal /var/lib/cardea-mainnet-signer/journal.json \
     --out /secure/off-host/cardea-month2.enc \
     --key-file /secure/off-host/month2.key \
     --quiesced yes
   ```

   All inputs must be regular files, not symlinks, and have no group or world permissions. The destination must not exist. The script creates the archive with mode `0600`, deletes its temporary plaintext dump, and deletes a partial archive on failure. PostgreSQL credentials travel to `pg_dump` in its process environment, not command arguments. The script suppresses subprocess diagnostics to avoid logging credentials. Keep local process access restricted while it runs.

4. Restart services only after the backup process finishes. Copy the archive off-host, record a checksum in a separate operator log, and protect the key independently. Periodically test decryption and restore on an isolated host. A host-local archive alone does not cover host loss.

The backup process does not prove that services were stopped. Do not treat a backup taken during signing as consistent even if the command succeeds.

## Isolated restore drill

1. Keep production API, worker and signer untouched. Provision a **new, empty PostgreSQL database** on loopback, with its own role and password. Its host, port and database name combination must differ from the source recorded in the archive. Do not supply the production URL. The restore command rejects a nonempty `public` schema.
2. Use a new private staging directory path that does not exist. The command decrypts and authenticates the whole archive before extracting members, verifies every member digest, checks service/signer and manifest bindings, then runs `pg_restore` in one transaction against the empty recovery database. It never installs or starts the signer.

   ```sh
   PGPASSFILE=/secure/recovery.pgpass npx tsx scripts/month2-restore.ts \
     --archive /secure/off-host/cardea-month2.enc \
     --key-file /secure/off-host/month2.key \
     --stage /secure/recovery-stage \
     --target-url 'postgresql://recovery-user@127.0.0.1:55434/cardea_recovery' \
     --expected-network 'Public Global Stellar Network ; September 2015' \
     --expected-namespace 'YOUR_DEDICATED_NAMESPACE'
   ```

   Use a mode `0600` libpq password file for the isolated recovery role (or another restricted local authentication method). The target URL is a command argument and may appear in shell history or process listings, so keep its password out of the URL. Never place the production URL in this argument. The staged `service.json`, `signer.json`, `journal.json` and `database.dump` remain private and must be shredded or removed after the drill according to local retention policy. On command failure the stage is removed; the isolated database may need disposal.

3. Repeat the read-only gate at any time:

   ```sh
   PGPASSFILE=/secure/recovery.pgpass npx tsx scripts/month2-recovery-check.ts \
     --stage /secure/recovery-stage \
     --target-url 'postgresql://recovery-user@127.0.0.1:55434/cardea_recovery' \
     --expected-network 'Public Global Stellar Network ; September 2015' \
     --expected-namespace 'YOUR_DEDICATED_NAMESPACE'
   ```

   The gate verifies staged file hashes, config and manifest bindings, exactly one state row for the requested namespace and network, no foreign audit/archive namespace, no halted or pending intents, and no unexpired signer reservations. It writes `recovery-check.json` with `isolatedValid: true` and **`signingEnabled: false`** only after a pass. Failure leaves signing disabled. A pass proves internal consistency of this isolated snapshot; it does not prove on-chain reconciliation.

4. Before any live cutover, independently compare pending transaction hashes, channel sequences, sponsor reserve counts and account balances against Horizon on the same network. Run the existing service and signer mainnet preflights with the intended restored config and validate the signer journal in the isolated environment. Confirm no newer production state or journal exists. Have the operator review and authorize cutover; install the matched database/config/journal together with services stopped, keep traffic blocked, and enable signing only after all checks pass. The scripts intentionally do **not** automate this irreversible step.

If the gate reports outstanding intents, a halt reason or unexpired journal reservations, keep the recovered installation isolated. Reconcile or wait for expiry as appropriate, then make a fresh isolated validation. Never clear the journal or delete pending intents merely to pass the gate. A restore can roll back events after the backup; this package cannot infer those events from local files.

## Scope and limits

The database dump is the whole dedicated database. The gate rejects other Cardea namespaces; installations sharing one database need a separate recovery design. The archive format is `CARDEA-M2-1` followed by a 12-byte nonce, AES-GCM ciphertext and a 16-byte authentication tag. The encrypted plaintext is a length-prefixed JSON manifest followed by the four named members in fixed order. No plaintext manifest or signing secret is written beside the archive. This package requires a genuinely quiesced source and an isolated, empty restore target; it is not a live snapshot or automatic failover system.
