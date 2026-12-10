# Bloom Online Store — Delivery

The Bloom Online Store's delivery system: Shopify orders are handed over to drivers, delivered, and reconciled.
Static pages served by GitHub Pages at `https://bloompharmacy.github.io/bloom-online-delivery/`, backed by the
Firebase project **`bloom-online-delivery`** (separate from the branches system).

| Page | Who | What |
|---|---|---|
| `portal.html` — **Bloom Online Manager** | staff, managers | One sign-in (username + passcode). Managers see all 3 apps; staff see Handover + Delivery. Installable (PWA, `manifest.json`). |
| `handover.html` — Online Handover | staff, managers | Scan Shopify barcodes, assign a route (`MAIN_ROUTES`) and driver, history with delivery details + WhatsApp. |
| `delivery.html` — Online Delivery | drivers | Passcode login, Shopify-hydrated assigned orders, confirm / return, cash settlement, transfers. Installable on its own (PWA, `manifest-driver.json` + `sw-driver.js`, both scoped to `delivery.html`). |
| `admin.html` — Online Delivery Manager | managers, data entry | Dashboard, Orders (+ return approval), Analytics, Reports, Users, Drivers, Zones, Payout Matrix. Tabs are linkable (`#/orders`, …). |
| `reset-passcode.html` | anyone with a reset email | "Forgot passcode?" lands here (Firebase email sign-in link) to set a new passcode. |

## Roles
| Role | Handover | Admin dashboard |
|---|---|---|
| `staff` | full desk access | — |
| `data_entry` (Data Entry) | same as staff | Orders + Transfers (view), Settlements report (view), Payout Matrix (record and re-save trips; matrix prices stay with managers) |
| `store_admin` / `super_admin` | full | full |

`firestore.rules` enforce the same limits (`isStaff()` includes `data_entry`; `agent_payout` create/update with the exact trip shape, no delete).

## Sign-in
- **Staff / managers:** username + passcode everywhere. Passcodes are hashed server-side (`user_secrets`);
  the `login` callable returns a custom token. Email is used only for the reset link.
- **Drivers:** passcode → `login` callable (`agent_secrets`). The driver session runs in its own Firebase app
  (`online-driver`) so it never replaces a manager's session on the same device.
- Sessions live under `bloom_os_*` localStorage keys (the branches system shares this origin).

## Backend
- **Cloud Functions** (`functions/`, europe-west1, Node 24): `login`, `saveUser`, `setOwnPasscode`,
  `createAgent`, `setUserStatus`, `provisionUserAuth`, `selfEnrollEmail`, `translateAddress`
  (Gemini, key in the `GEMINI_API_KEY` secret; model in the `GEMINI_MODEL` param, default `gemini-3.1-flash-lite`).
  Deploy one at a time, e.g. `firebase deploy --only functions:login --project bloom-online-delivery`.
- **Firestore rules:** `firestore.rules`, published manually in the Firebase Console
  (rollback: `firestore.rules.rollback`). `firebase.json` deliberately does not deploy rules.
- **Shopify sync:** the `shopifyWebhook` Cloud Function (`functions/src/shopifyWebhook.ts`,
  europe-west1, moved from Vercel 2026-12-09) receives Shopify's `orders/create`, `orders/updated`
  and `orders/cancelled` webhooks and writes `orders` with the Admin SDK. See
  [`SHOPIFY_CONTRACT.md`](SHOPIFY_CONTRACT.md) for everything that must keep working.

## Driver settlement (handover → Settlement tab)
Settlement lives on each order's `delivery_confirm/{order_id}_{date}` doc. Delivery status, `handover_log` and `agent_payout` are never touched.

| Field | Written by | Meaning |
|---|---|---|
| `settlement_status` | handover desk `settled`; manager `deferred` | absent = money not settled yet |
| `settled_at`, `settled_by`, `settlement_id` | handover desk | links to `settlements/{id}` |
| `deferral_status` | desk `Pending`; manager `Approved` / `Rejected` | deferral request flow |
| `deferral_note`, `deferral_requested_by`, `deferral_requested_at` | handover desk | the request |
| `deferred_since`, `deferral_decided_by`, `deferral_decided_at` | manager (admin dashboard) | the decision; age badge counts from `deferred_since` |
| `cash_settled` | driver's own tick (and the desk) | a hint only; it never hides an order from the desk |
| `originalPaymentMethod`, `settledPaymentMethod`, `paymentMethodChanged` | handover desk, only while settling | how the driver recorded it vs how they paid the desk; `payment_method` itself is never changed |

`settlements/{auto}` holds one record per money handover (agent_id, agent_name, settled_by/at, order_keys, count, total, cash_due, by_method by settled method, deferred_included, method_changes, and `orders[]` with each order's original vs settled method and wasDeferred). Staff create and read it; nobody edits or deletes it. Managers review it in Admin → Settlements · تسويات الحساب (filters, KPIs, per-settlement order list, open deferrals, CSV/Excel export).

## Tests
```
node tools/check-syntax.mjs
node tools/tests/storage-isolation.test.js
node tools/tests/pwa-driver.test.js        # driver app installability (manifest, icons, service worker)
npm i --prefix /tmp/websdk firebase@10.12.0          # once
printf 'GEMINI_API_KEY=emulator-test-key\nSHOPIFY_WEBHOOK_SECRET=emulator-shopify-secret\n' > functions/.secret.local   # once (gitignored)
cd functions && npm ci && npm run build && cd ..
firebase emulators:exec --project demo-bloom-online --only auth,firestore,functions "node functions/test/emulator.test.js"
firebase emulators:exec --project demo-bloom-online --only auth,firestore,functions "node functions/test/e2e-apps.emulator.test.js"
firebase emulators:exec --project demo-bloom-online --only auth,firestore "node functions/test/rules.emulator.test.js"
firebase emulators:exec --project demo-bloom-online --only firestore,functions "node functions/test/shopify-webhook.emulator.test.js"
```

## Still to do
- Cleanup (after everyone has signed in once): set `LEGACY_MIRROR = false` (`createAgent.ts`) and
  `LEGACY_PASSCODE_ONLY = false` (`login.ts`), redeploy, then strip plain `passcode` / `password`
  fields from `/agents` and `/users` (dry run first).
