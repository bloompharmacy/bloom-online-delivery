/**
 * One-off: copy the official branch list (`stores` collection) from the
 * branches project into this project, with IDENTICAL document IDs and fields,
 * so the driver app's "تحويل بين الفروع" dropdowns match the main Bloom
 * Delivery system 100%.
 *
 *   node functions/scripts/sync-stores.js            # DRY RUN (default): prints the plan, writes nothing
 *   node functions/scripts/sync-stores.js --commit   # writes (only after the dry run was reviewed)
 *
 * Source: SOURCE_PROJECT (default bloom-delivery-f9540)   — read only
 * Target: TARGET_PROJECT (default bloom-online-delivery)  — create/update only
 *
 * • Copies every field of each source doc verbatim (merge), doc id unchanged.
 * • NEVER deletes anything in the target. Target-only docs (e.g. 'Online',
 *   this app's own store_id) are listed and left as they are.
 * • Credentials: Application Default Credentials of the person running it
 *   (GOOGLE_APPLICATION_CREDENTIALS → an authorized-user file, or
 *   `gcloud auth application-default login`). Never a service-account key.
 */
"use strict";
const admin = require("firebase-admin");

const SOURCE = process.env.SOURCE_PROJECT || "bloom-delivery-f9540";
const TARGET = process.env.TARGET_PROJECT || "bloom-online-delivery";
const COMMIT = process.argv.includes("--commit");

const src = admin.initializeApp({credential: admin.credential.applicationDefault(), projectId: SOURCE}, "source").firestore();
const dst = admin.initializeApp({credential: admin.credential.applicationDefault(), projectId: TARGET}, "target").firestore();

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// Firestore values → plain JSON for comparing/printing (Timestamps → ISO).
const plain = (o) => JSON.parse(JSON.stringify(o, (k, v) => (v && typeof v.toDate === "function" ? v.toDate().toISOString() : v)));

(async () => {
  if (SOURCE === TARGET) throw new Error("SOURCE_PROJECT and TARGET_PROJECT must differ");
  const [s, t] = await Promise.all([src.collection("stores").get(), dst.collection("stores").get()]);
  if (s.empty) throw new Error(`No stores found in ${SOURCE} — nothing to copy (check credentials/project).`);
  const tMap = new Map(t.docs.map((d) => [d.id, d.data()]));

  console.log(`${COMMIT ? "COMMIT" : "DRY RUN"}: ${SOURCE}/stores (${s.size}) → ${TARGET}/stores (${t.size})\n`);
  const plan = [];
  for (const d of s.docs.sort((a, b) => a.id.localeCompare(b.id))) {
    const data = d.data();
    const cur = tMap.get(d.id);
    const action = !cur ? "CREATE" : same(plain({...cur, ...data}), plain(cur)) ? "same" : "UPDATE";
    plan.push({id: d.id, data, action});
    console.log(`${action.padEnd(6)}  ${d.id.padEnd(14)} ${String(data.name || "").padEnd(24)} status=${data.status ?? (data.active === false ? "inactive(active=false)" : "—")}`);
  }
  const targetOnly = t.docs.filter((d) => !s.docs.some((x) => x.id === d.id));
  for (const d of targetOnly) console.log(`keep    ${d.id.padEnd(14)} ${String(d.get("name") || "").padEnd(24)} (only in ${TARGET}; not touched)`);

  const writes = plan.filter((p) => p.action !== "same");
  console.log(`\n${writes.length} to write, ${plan.length - writes.length} already identical, ${targetOnly.length} target-only kept.`);
  if (!COMMIT) { console.log("Dry run only. Re-run with --commit to write."); return; }

  const batch = dst.batch();
  for (const p of writes) batch.set(dst.collection("stores").doc(p.id), p.data, {merge: true});
  if (writes.length) await batch.commit();
  const after = await dst.collection("stores").get();
  const bad = plan.filter((p) => { const d = after.docs.find((x) => x.id === p.id); return !d || !same(plain({...d.data(), ...p.data}), plain(d.data())); });
  console.log(bad.length ? `VERIFY FAILED for: ${bad.map((b) => b.id).join(", ")}` : `Written and verified: ${writes.length} doc(s).`);
  process.exit(bad.length ? 1 : 0);
})().catch((e) => { console.error("sync-stores failed:", e.message || e); process.exit(1); });
