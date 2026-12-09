#!/usr/bin/env node
/**
 * migrate-user-secrets.js — hash every staff/manager passcode into the
 * server-only /user_secrets store and add username_lc (Step 6a).
 *
 * DRY RUN BY DEFAULT. Nothing is written unless you pass --commit.
 *
 *   cd functions && npm run build
 *   node scripts/migrate-user-secrets.js            # dry run: prints the plan
 *   node scripts/migrate-user-secrets.js --commit   # writes /user_secrets + username_lc
 *
 * Per /users/{id}:
 *   - passcode = profile.passcode field, else the doc id when it is 3–10 digits
 *     (the original schema keyed users by passcode)
 *   - /user_secrets/{id} already exists -> skip (never overwritten)
 *   - otherwise -> create {algo:'scrypt', salt, hash}
 *   - username_lc is added when the username is present and unique
 * It reports accounts that cannot use the new login yet: no username, a
 * username shared with another account, no passcode, or no email (no reset).
 *
 * It never deletes or edits the legacy passcode field or doc ids (cleanup step),
 * and never touches the Shopify-synced `orders` collection.
 *
 * Target project: bloom-online-delivery (override with --project <id>).
 * --emulator points at a local Firestore emulator (127.0.0.1:8080).
 */
"use strict";

const admin = require("firebase-admin");
const {FieldValue} = require("firebase-admin/firestore");
const {hashPasscode} = require("../lib/userCredentials");

const args = process.argv.slice(2);
const COMMIT = args.includes("--commit");
const projIdx = args.indexOf("--project");
const PROJECT = projIdx >= 0 ? args[projIdx + 1] : "bloom-online-delivery";
if (args.includes("--emulator") && !process.env.FIRESTORE_EMULATOR_HOST) {
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
}

admin.initializeApp({projectId: PROJECT});
const db = admin.firestore();

const lc = (v) => String(v == null ? "" : v).trim().toLowerCase();
function legacyPasscode(id, p) {
  const f = p.passcode;
  if (typeof f === "string" && f.trim()) return f.trim();
  if (typeof f === "number") return String(f);
  return /^\d{3,10}$/.test(id) ? id : null;
}

async function main() {
  console.log(`Project: ${PROJECT}${process.env.FIRESTORE_EMULATOR_HOST ? " (EMULATOR)" : ""}`);
  console.log(COMMIT ? "MODE: COMMIT — writing /user_secrets" : "MODE: DRY RUN — nothing will be written (pass --commit to write)");

  const [usersSnap, secretsSnap] = await Promise.all([
    db.collection("users").get(),
    db.collection("user_secrets").get(),
  ]);
  const hasSecret = new Set(secretsSnap.docs.map((d) => d.id));
  const byName = new Map();
  usersSnap.forEach((d) => {
    const n = lc(d.data().username);
    if (!n) return;
    if (!byName.has(n)) byName.set(n, []);
    byName.get(n).push(d.id);
  });

  const plan = {hash: [], already: [], noPasscode: [], noUsername: [], dupUsername: [], noEmail: [], addLc: []};
  for (const d of usersSnap.docs) {
    const p = d.data();
    const label = `${d.id === legacyPasscode(d.id, p) ? "(passcode-keyed doc)" : d.id} ${p.username || "?"}`;
    const name = lc(p.username);
    if (!name) plan.noUsername.push(label);
    else if (byName.get(name).length > 1) plan.dupUsername.push(label);
    else if (p.username_lc !== name) plan.addLc.push({id: d.id, name});
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lc(p.email))) plan.noEmail.push(label);
    if (hasSecret.has(d.id)) { plan.already.push(d.id); continue; }
    const pc = legacyPasscode(d.id, p);
    if (!pc) { plan.noPasscode.push(label); continue; }
    plan.hash.push({id: d.id, pc});
  }

  const list = (a) => (a.length ? "  -> " + a.join(", ") : "");
  console.log(`\n/users: ${usersSnap.size} · /user_secrets: ${secretsSnap.size}`);
  console.log(`  passcodes to hash      : ${plan.hash.length}`);
  console.log(`  already hashed         : ${plan.already.length}`);
  console.log(`  username_lc to add     : ${plan.addLc.length}`);
  console.log(`  NO PASSCODE (set one in admin)     : ${plan.noPasscode.length}${list(plan.noPasscode)}`);
  console.log(`  NO USERNAME (cannot sign in)       : ${plan.noUsername.length}${list(plan.noUsername)}`);
  console.log(`  DUPLICATE USERNAME (cannot sign in): ${plan.dupUsername.length}${list(plan.dupUsername)}`);
  console.log(`  no email (no self-service reset)   : ${plan.noEmail.length}${list(plan.noEmail)}`);

  if (!COMMIT) {
    console.log("\nDry run complete. Re-run with --commit to write.");
    return;
  }
  let hashed = 0;
  for (const x of plan.hash) {
    await db.doc(`user_secrets/${x.id}`).set({
      ...(await hashPasscode(x.pc)),
      updated_at: FieldValue.serverTimestamp(),
      migrated_by: "migrate-user-secrets.js",
    });
    hashed++;
  }
  for (const x of plan.addLc) {
    await db.doc(`users/${x.id}`).set({username_lc: x.name}, {merge: true});
  }
  console.log(`\nCommitted: ${hashed} passcode hash(es), ${plan.addLc.length} username_lc. Legacy fields untouched.`);
}

main().then(() => process.exit(0)).catch((e) => {
  console.error("FAILED:", e && e.message ? e.message : e);
  process.exit(1);
});
