# Month-2 implementation guide

This page describes the month-2 code in this repository. The new paths have local automated coverage, but this page does **not** claim live mainnet acceptance of any month-2 flow. A successful test against a fake ledger or an isolated restore is not a wallet click-through, an on-chain handover, or a production recovery drill.

## Sponsorship choices

An operator can create three pool types with `POST /api/admin/pools`:

| Pool configuration                | Onboarding transaction                                                                               | Boundary                                                                                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Neither `accountOnly` nor `asset` | Sponsor a new account when needed and a trustline for the configured network's canonical USDC issuer | Existing behavior; no USDC is sent                                                                                                             |
| `accountOnly: true`               | Sponsor creation of a new account, with no `ChangeTrust` operation                                   | Requires a new wallet account; `asset` cannot be combined with this option                                                                     |
| `asset: { code, issuer, sac }`    | Sponsor a trustline for that Classic asset and create the account when needed                        | `sac` must equal the contract ID derived from the Classic code, issuer, and configured network; this does not deploy a contract or send tokens |

The custom Classic asset code must be 1–12 alphanumeric characters and cannot be `USDC`. The issuer must be a valid Stellar `G…` address and the SAC identity a valid `C…` address. Issuer authorization or other asset policy can still prevent the recipient from receiving tokens. The pool stores one asset identity; it is not a general token transfer service. Reserve amounts come from the current network base reserve rather than a fixed XLM figure. Newly created pools are paused until the operator activates their policy.

The recipient page offers Freighter and an xBull bridge path for extension or mobile use. Before signing, the browser validates the prepared operations, asset identity, recipient and server-selected network. The xBull path additionally checks that the returned signature covers the exact prepared transaction and network passphrase. The server independently verifies the recipient signature before institution signing. The added xBull signature tests do not establish completed live xBull wallet acceptance on mainnet.

## Public recipient receipt

`/receipt` accepts a transaction hash; `/receipt/:hash` opens that receipt directly. `GET /api/receipt/:hash` reads the installation's fixed Horizon profile, checks the live transaction envelope against Cardea's signed public onboarding intent, and checks the recipient's sponsorship in a coherent ledger observation. It can report `pending`, `invalid`, `successful`, `closed`, or `transferred`. A successful transaction can therefore have a later `closed` or `transferred` sponsorship state. Horizon or ledger-observation errors return an unavailable response; they are not proof of success.

Only a signed **public** admission in a pool that is **currently public** is eligible. Private admissions, unknown hashes and receipts for pools switched to private return the same unavailable response. The request accepts no recipient address or pool ID. A verified result may show the public recipient address, transaction ledger and observed ledger; it never returns a pool ID, allowlist, invitation or private membership. A receipt is a point-in-time ledger observation, not a promise that sponsorship will remain active.

## Operator API examples

These are illustrative HTTP requests, **not live credentials or valid Stellar addresses**. Replace angle-bracket placeholders only in an authorized installation. Admin routes require an operator session cookie; POST routes also require its CSRF token and the exact configured `Origin`. Keep actual session values out of shared logs and documentation. The examples use a reserved `.example` host.

Create an account-only pool:

```http
POST /api/admin/pools HTTP/1.1
Host: cardea.example
Origin: https://cardea.example
Cookie: cardea_session=<operator-session>
x-csrf-token: <session-csrf>
Content-Type: application/json

{"name":"Accounts","sponsor":"<configured-sponsor-G-address>","cap":"25","feeCap":"1","accountOnly":true}
```

Create a Classic asset trustline pool. The SAC placeholder must be replaced by the contract ID matching this code, issuer and installation network:

```http
POST /api/admin/pools HTTP/1.1
Host: cardea.example
Origin: https://cardea.example
Cookie: cardea_session=<operator-session>
x-csrf-token: <session-csrf>
Content-Type: application/json

{"name":"Example token","sponsor":"<configured-sponsor-G-address>","cap":"25","feeCap":"1","asset":{"code":"CARD","issuer":"<issuer-G-address>","sac":"<matching-SAC-C-address>"}}
```

After creation, the operator can activate either pool with `POST /api/admin/pools/:id/policy` and `{"active":true}`. The existing access endpoint `POST /api/admin/pools/:id/access` accepts `{"access":"public"}` or `{"access":"private"}`; this choice controls public admission, not the need for operator authentication.

Start a bulk handover to a configured target sponsor:

```http
POST /api/admin/bulk-handovers HTTP/1.1
Host: cardea.example
Origin: https://cardea.example
Cookie: cardea_session=<operator-session>
x-csrf-token: <session-csrf>
Content-Type: application/json

{"key":"example-handover-2026-12-01","pools":[{"id":"<pool-uuid>","target":"<configured-target-G-address>"}]}
```

`key` is an idempotency key of 16–100 characters. The same key and pool/target plan returns the existing job; the same key with a different plan conflicts. One request can name 1–20 distinct pools and at most 500 active sponsorship records. Only one unfinished bulk job may exist. The operator endpoints are:

| Method and path                             | Purpose                                                                            |
| ------------------------------------------- | ---------------------------------------------------------------------------------- |
| `GET /api/admin/bulk-handovers`             | List jobs and progress                                                             |
| `GET /api/admin/bulk-handovers/:id`         | Inspect a job, including its recipient items and error                             |
| `POST /api/admin/bulk-handovers/:id/pause`  | Stop preparing further items                                                       |
| `POST /api/admin/bulk-handovers/:id/resume` | Resume after inspecting a paused job; a terminal failed intent can then be retried |

The worker prepares at most one item per cycle, reconciles the corresponding on-chain intent, and completes the job only after every item is confirmed. A pause does not retract a transaction already signed or submitted. Ambiguous sponsorship, pending recipient work or a failed handover pauses the job for operator inspection. This is a sequential workflow, not an atomic transfer of every pool at once. These job details are admin-only and must not be copied into public receipts.

## Encrypted recovery

The month-2 backup script packages the **entire dedicated local PostgreSQL database**, service and signer configurations, and signer journal into one AES-256-GCM archive with an authenticated manifest. The 32-byte key file must be kept separately. Stop the API, worker and signer before backup; `--quiesced yes` is an operator attestation, not a process check. Restore is restricted to a distinct, empty loopback database and private staging directory. The read-only recovery gate verifies bindings, file hashes and selected state invariants and reports `signingEnabled: false`; it does not start the signer or perform live cutover.

See [Month-2 recovery package](month2-recovery.md) for the exact commands, key handling and isolated restore procedure. A valid archive and isolated gate do not establish an operational recovery on mainnet. Before any live cutover, reconcile against Horizon and review the matched database, config and journal with signing disabled. The package is not a live snapshot, automatic failover system or solution for installations sharing one PostgreSQL database.

## Verification scope

The month-2 test files exercise account-only and custom asset construction, wallet signature checks, public receipt states, bulk handover restart and pause paths, and recovery validation. A fresh isolated run on live Stellar testnet confirmed an account-only onboarding, a custom Classic asset trustline onboarding, both sponsor transfers, and the public receipts before and after transfer. See [the transaction and ledger evidence](evidence/month2-testnet-1796144838566-33613d4b.json). This proves the server-side testnet path, not a human Freighter or xBull signing flow. The existing mainnet pilot evidence predates these additions; do not treat it as evidence that the month-2 features have completed mainnet acceptance.
