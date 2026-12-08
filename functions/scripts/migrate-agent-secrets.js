#!/usr/bin/env node
/**
 * migrate-agent-secrets.js — copy each driver's legacy passcode from /agents
 * into the server-only /agent_secrets store (Online Store parity, Step 2).
 *
 * DRY RUN BY DEFAULT. Nothing is written unless you pass --commit.
 *
 *   cd functions
 *   gcloud auth application-default login         # or GOOGLE_APPLICATION_CREDENTIALS=<key.json>
 *   node scripts/migrate-agent-secrets.js          # dry run: prints the plan
 *   node scripts/migrate-agent-secrets.js --commit # writes /agent_secrets
 *
 * What it does, per /agents/{id}:
 *   - secret = profile.passcode || profile.password (online admin writes both)
 *   - no /agent_secrets/{id} yet  -> create {agent_id, store_id, password, last_updated, migrated_at}
 *   - secret doc already matches  -> skip
 *   - secret doc DIFFERS          -> CONFLICT, reported, never overwritten
 *   - no legacy secret on profile -> reported (driver cannot log in today either)
 * It also reports passcodes shared by two drivers, or shared with a /users
 * account, because login() refuses those (it never guesses).
 *
 * It NEVER deletes or edits /agents. The legacy fields stay until the cleanup
 * step after Step 3, because today's delivery.html still reads them.
 * It never touches the Shopify-synced `orders` collection.
 *
 * Target project: bloom-online-delivery (override with --project <id>).
 * Use --emulator to point at a local Firestore emulator (127.0.0.1:8080).
 */
"use strict";

const admin = require("firebase-admin");
const {FieldValue} = require("firebase-admin/firestore");

const args = process.argv.slice(2);
const COMMIT = args.includes("--commit");
const projIdx = args.indexOf("--project");
const PROJECT = projIdx >= 0 ? args[projIdx + 1] : "bloom-online-delivery";
if (args.includes("--emulator") && !process.env.FIRESTORE_EMULATOR_HOST) {
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
}

admin.initializeApp({projectId: PROJECT});
const db = admin.firestore();

function legacySecret(p) {
  for (const v of [p.passcode, p.password]) {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number") return String(v);
  }
  return null;
}

async function main() {
  console.log(`Project: ${PROJECT}${process.env.FIRESTORE_EMULATOR_HOST ? " (EMULATOR)" : ""}`);
  console.log(COMMIT ? "MODE: COMMIT — writing /agent_secrets" : "MODE: DRY RUN — nothing will be written (pass --commit to write)");

  const [agentsSnap, secretsSnap, usersSnap] = await Promise.all([
    db.collection("agents").get(),
    db.collection("agent_secrets").get(),
    db.collection("users").get(),
  ]);
  const secrets = new Map(secretsSnap.docs.map((d) => [d.id, d.data()]));
  const userPasscodes = new Set();
  usersSnap.forEach((d) => {
    userPasscodes.add(d.id);
    const pc = d.data().passcode;
    if (pc != null && String(pc).trim()) userPasscodes.add(String(pc).trim());
  });

  const plan = {create: [], same: [], conflict: [], missing: []};
  const bySecret = new Map();

  for (const d of agentsSnap.docs) {
    const p = d.data();
    const secret = legacySecret(p);
    if (!secret) {
      plan.missing.push(d.id);
      continue;
    }
    if (!bySecret.has(secret)) bySecret.set(secret, []);
    bySecret.get(secret).push(d.id);

    const existing = secrets.get(d.id);
    if (!existing) plan.create.push({id: d.id, store_id: p.store_id || null, secret});
    else if (existing.password === secret) plan.same.push(d.id);
    else plan.conflict.push(d.id);
  }

  const shared = [...bySecret.entries()].filter(([, ids]) => ids.length > 1);
  const userClash = [...bySecret.entries()].filter(([s]) => userPasscodes.has(s));

  console.log(`\n/agents: ${agentsSnap.size} · /agent_secrets: ${secretsSnap.size}`);
  console.log(`  to create : ${plan.create.length}${plan.create.length ? "  -> " + plan.create.map((x) => x.id).join(", ") : ""}`);
  console.log(`  up to date: ${plan.same.length}`);
  console.log(`  CONFLICT  : ${plan.conflict.length}${plan.conflict.length ? "  -> " + plan.conflict.join(", ") + "  (secret doc differs from profile; left alone — fix by re-saving the driver in admin)" : ""}`);
  console.log(`  no secret : ${plan.missing.length}${plan.missing.length ? "  -> " + plan.missing.join(", ") : ""}`);
  console.log(`  shared passcode between drivers: ${shared.length}${shared.length ? "  -> " + shared.map(([, ids]) => ids.join("+")).join("; ") + "  (login() refuses these on fresh devices)" : ""}`);
  console.log(`  passcode equal to a /users account: ${userClash.length}${userClash.length ? "  -> " + userClash.map(([, ids]) => ids.join("+")).join("; ") : ""}`);

  if (!COMMIT) {
    console.log("\nDry run complete. Re-run with --commit to write.");
    return;
  }

  let written = 0;
  for (let i = 0; i < plan.create.length; i += 400) {
    const batch = db.batch();
    for (const x of plan.create.slice(i, i + 400)) {
      batch.set(db.doc(`agent_secrets/${x.id}`), {
        agent_id: x.id,
        store_id: x.store_id,
        password: x.secret,
        last_updated: FieldValue.serverTimestamp(),
        migrated_at: FieldValue.serverTimestamp(),
        migrated_by: "migrate-agent-secrets.js",
      }, {merge: true});
    }
    await batch.commit();
    written += Math.min(400, plan.create.length - i);
  }
  console.log(`\nCommitted: ${written} /agent_secrets doc(s) created. /agents untouched.`);
}

main().then(() => process.exit(0)).catch((e) => {
  console.error("FAILED:", e && e.message ? e.message : e);
  process.exit(1);
});
