# Cardea integration and verification

[Watch the demo](https://cardea.website/evidence/month3/index.html) · [Open Community Pass](https://stage.cardea.website/example/index.html?pool=e8e3ec6e-89a5-4045-904a-a99781d3231f) · [Verify the hosted receipt](https://stage.cardea.website/receipt/c1b54d447b073466ff7ab920d0f6b8af21fbd30b5f9a73bdf554cfa1a154279f)

Both the example and the public installation use Stellar Testnet. The published demo uses a disposable SDK wallet. It records an engineering acceptance run. No personal wallet or participant interview was recorded.

## Add the component

Paste this into a page that allows scripts and connections to the selected Cardea installation.

```html
<script defer src="https://stage.cardea.website/cardea-join.js"></script>
<cardea-join pool="e8e3ec6e-89a5-4045-904a-a99781d3231f" lang="en"></cardea-join>
```

1. For another installation change the script origin and the pool UUID together. Find the UUID in the public pool URL after `/receive/`. The script uses its own origin for metadata, joining and receipts. Load one installation per page. The example source is in [web/public/example](../web/public/example).
2. Choose an optional language from en, tr, fr, es or de. Style `cardea-join` and `.cardea-action` in the host stylesheet. If your site uses a content security policy, allow the trusted installation in `script-src` and `connect-src`. Review third-party scripts before adding them to a wallet application.
3. The component uses an anonymous GET to `/api/onboarding/widget/{pool}` and only offers participation for open public pools. Preserve the widget script's cross-origin resource header and the metadata route's CORS header at the reverse proxy. Keep operator routes private.
4. The join link opens Cardea in the same tab. The recipient checks the network, assets and reserve, then signs once in Freighter or xBull. Select **View ledger receipt** after confirmation. The host page never receives a wallet secret or a signing token.
5. The component also links to the receipt lookup page. Set the optional `receipt` attribute to a known public transaction hash for a direct link. No recipient data is sent to the referring site. The receipt follows the pool's current visibility and checks every sponsored entry from the signed transaction.

## Configure the sponsor

Open **Organization → Create a pool → Multiple Classic assets**. Add 2–8 assets, enter the code, G-address of the issuer and the corresponding Stellar Asset Contract C-address, then set the reserve budget, daily fee ceiling and participant limit. Check issuer identity separately. A matching SAC verifies the code, issuer and network, without endorsing the issuer. Activate the pool and choose public access to use the component.

The authenticated `POST /api/admin/pools` route accepts an `assets` array of `{code, issuer, sac}` objects. See [sample identities](evidence/month3-stage.json). Each identity must be unique. USDC must use the configured network issuer. The existing single `asset`, default USDC and account-only modes remain available separately. A Classic issuer cannot hold its own trustline.

Only missing trustlines are requested. A new account adds two reserve units and each missing trustline adds one. At the observed 0.5 XLM base reserve, opening an account with two lines commits 2 XLM. A funded wallet that already has one of those lines needs only 0.5 XLM more. The quote shows the maximum fee-bump charge before signing. The ledger determines the final charge. No token payout is included.

## Read the report

Open **Organization → select a pool → Pool report → Download CSV**. The authenticated `GET /api/admin/pools/{id}/report` returns amounts in stroops. The CSV expresses them in XLM with seven fractional digits. The first block is the pool snapshot and the second contains ledger references. The report excludes invitation links, session tokens and wallet lists.

- Recipients count distinct successful enrollments. Active sponsorships count records that still commit reserve, including transferred sponsorships. A partial release reduces the reserve by the entries released.
- Remaining participant slots subtract completed and pending enrollments. Available reserve subtracts active and pending onboarding commitments from the pool cap. Both metrics are independent of actual sponsor liquidity and fee limits.
- Fees include actual charges on settled attempts across current and archived records. External fee payers contribute zero to Cardea's fee total. Pending fee ceilings are excluded.
- Compare the hash, ledger, fee charged and sponsored operations against Horizon. The dashboard shows the most recently observed state. Use the receipt for a fresh check.

## Evidence

| Run | Ledger record | Supporting material |
| --- | --- | --- |
| Hosted example | [6454703](https://horizon-testnet.stellar.org/transactions/c1b54d447b073466ff7ab920d0f6b8af21fbd30b5f9a73bdf554cfa1a154279f) | [Receipt snapshot](evidence/month3-stage.json) · [CSV](evidence/month3-stage.csv) |
| Recorded UI flow | [6454654](https://horizon-testnet.stellar.org/transactions/dadbc8db5928a631de50b499e9bc01a1cc98ff65e8beaee1421528b4329afd86) | [Demo](https://cardea.website/evidence/month3/demo.mp4) · [Dashboard](../web/public/evidence/month3/dashboard.png) · [Download CSV](https://cardea.website/evidence/month3/report.csv) · [Receipt](../web/public/evidence/month3/receipt.png) |
| Isolated SDK run | [6454583](https://horizon-testnet.stellar.org/transactions/9fcc5e70a74106226f8130ed3773e0112e85007862c35a4d8b6e1da3dc0116dc) | [Results](evidence/month3-testnet-1798296554464-cb5d463e.json) · [Test output](evidence/month3-results.txt) |

The recording and hosted example use separate test pools. Match each CSV and receipt to the transaction in its row. The 20 XLM example budget covers ten new two-line enrollments before any releases. At capture, one recipient was active, 18 XLM remained available, nine slots remained and fees paid totaled 0.00006 XLM.

## Reproduce

Use Node 24 and run `npm ci`, `npm run build`, `npm run verify:month3`. The verifier decodes the archived envelopes, recomputes outer hashes, checks both trustlines and verifies exactly one recipient signature. Archived snapshots preserve evidence after Testnet resets. Only a live network response independently establishes current ledger state.

For database tests set `TEST_DATABASE_URL` to a disposable local PostgreSQL instance, then run `npm test` and `node --test tests/selfhost-gateway.test.mjs`. To generate fresh evidence, use a separate local PostgreSQL database at 127.0.0.1 port 55434 and run `npm run test:month3`. This requests test funding from Friendbot and writes a newly timestamped result. Never target a production database.

Upgrade the API, worker, gateway and frontend together. Earlier workers cannot interpret multi-asset ownership. Once a bundle is active, pause new onboarding and preserve the current state before any rollback. Keep a compatible worker until outstanding sponsorships are reconciled.
