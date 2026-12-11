/*
 * Firestore rules test (Step 7). Loads ../../firestore.rules into the
 * Firestore emulator and checks each identity's allowed / denied access.
 *
 *   firebase emulators:exec --project demo-bloom-online --only auth,firestore \
 *     "node functions/test/rules.emulator.test.js"
 */
const fs = require("fs");
const path = require("path");
const admin = require("firebase-admin");
const {initializeApp, deleteApp} = require("firebase/app");
const {getAuth, connectAuthEmulator, signInWithCustomToken, signInAnonymously} = require("firebase/auth");
const {getFirestore, connectFirestoreEmulator, doc, getDoc, setDoc, updateDoc, deleteDoc, addDoc,
  collection, query, where, getDocs, serverTimestamp} = require("firebase/firestore");

const PROJECT = process.env.GCLOUD_PROJECT || "demo-bloom-online";
const RULES = fs.readFileSync(path.join(__dirname, "..", "..", "firestore.rules"), "utf8");
admin.initializeApp({projectId: PROJECT});
const adb = admin.firestore();

let fails = 0, n = 0;
const ok = (c, m) => { n++; console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const allowed = async (p, m) => { try { await p; ok(true, "allow " + m); } catch (e) { ok(false, "allow " + m + " — " + e.code); } };
const denied = async (p, m) => { try { await p; ok(false, "deny " + m + " — was allowed"); } catch (e) { ok(e.code === "permission-denied", "deny " + m + (e.code === "permission-denied" ? "" : " — " + e.code)); } };

async function loadRules() {
  const r = await fetch(`http://127.0.0.1:8080/emulator/v1/projects/${PROJECT}:securityRules`, {
    method: "PUT", headers: {"Content-Type": "application/json"},
    body: JSON.stringify({rules: {files: [{name: "firestore.rules", content: RULES}]}}),
  });
  if (!r.ok) throw new Error("rules load failed: " + (await r.text()));
}

let appN = 0;
async function client(uid, claims) {
  const app = initializeApp({projectId: PROJECT, apiKey: "fake-key"}, "c" + (appN++));
  const auth = getAuth(app);
  connectAuthEmulator(auth, "http://127.0.0.1:9099", {disableWarnings: true});
  if (uid === null) await signInAnonymously(auth);
  else if (uid) await signInWithCustomToken(auth, await admin.auth().createCustomToken(uid, claims || {}));
  const db = getFirestore(app);
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
  return {app, db};
}

(async () => {
  await loadRules();
  const T = admin.firestore.Timestamp.now();
  const NOW = new Date();
  const K1 = "260100001_2026-12-09", K2 = "260100002_2026-12-09";
  const b = adb.batch();
  b.set(adb.doc("users/2222"), {username: "os.mgr", role: "store_admin", store_id: "Online", uid: "u-mgr", email: "mgr@bloom.test"});
  b.set(adb.doc("users/u_staff"), {username: "staff1", role: "staff", store_id: "Online", uid: "u-staff", email: "staff1@bloom.test"});
  b.set(adb.doc("users/u_other"), {username: "staff2", role: "staff", store_id: "Online", uid: "u-other", email: "staff2@bloom.test"});
  b.set(adb.doc("agents/DRV1"), {agent_id: "DRV1", name: "D1", store_id: "Online", status: "active"});
  b.set(adb.doc("agents/DRV2"), {agent_id: "DRV2", name: "D2", store_id: "Online", status: "active"});
  b.set(adb.doc("agent_secrets/DRV1"), {password: "7001"});
  b.set(adb.doc("user_secrets/2222"), {hash: "x"});
  b.set(adb.doc("login_attempts/user:os.mgr"), {count: 1});
  b.set(adb.doc("orders/6784571605300"), {shopifyOrderName: "#B260100001", total_price: "100"});
  b.set(adb.doc(`handover_log/${K1}`), {order_id: "260100001", agent_id: "DRV1", store_id: "Online", status: "Handed Over", handover_ts: T});
  b.set(adb.doc(`handover_log/${K2}`), {order_id: "260100002", agent_id: "DRV2", store_id: "Online", status: "Handed Over", handover_ts: T});
  b.set(adb.doc(`order_index/${K1}`), {store_id: "Online"});
  b.set(adb.doc(`delivery_confirm/${K2}`), {order_id: "260100002", agent_id: "DRV2", status: "Delivered"});
  b.set(adb.doc("zones/Z1"), {name: "Z1", store_id: "Online"});
  b.set(adb.doc("config/shippingMatrix"), {matrix: {}});
  b.set(adb.doc("agent_payout/p1"), {agent_id: "DRV1", shipping_fee: 10});
  b.set(adb.doc("transfers/t1"), {created_by_agent: "DRV1", status: "Pending"});
  b.set(adb.doc("audit_log/a1"), {action: "x"});
  await b.commit();

  const mgr = await client("u-mgr", {role: "store_admin", store_id: "Online", user_id: "2222"});
  const sa = await client("u-sa", {role: "super_admin", store_id: "*", user_id: "1111"});
  const staff = await client("u-staff", {role: "staff", store_id: "Online", user_id: "u_staff"});
  const drv = await client("anon-drv1", {role: "agent", store_id: "Online", agent_id: "DRV1"});
  const anon = await client(null);
  const none = await client(undefined);

  // Secrets: nobody
  for (const [who, c] of [["manager", mgr], ["super_admin", sa], ["staff", staff], ["driver", drv], ["anonymous", anon]]) {
    await denied(getDoc(doc(c.db, "agent_secrets/DRV1")), `${who} reads agent_secrets`);
    await denied(getDoc(doc(c.db, "user_secrets/2222")), `${who} reads user_secrets`);
    await denied(getDoc(doc(c.db, "login_attempts/user:os.mgr")), `${who} reads login_attempts`);
    await denied(getDoc(doc(c.db, "address_translations/x")), `${who} reads address_translations`);
    await denied(setDoc(doc(c.db, "translate_quota/x"), {count: 0}), `${who} writes translate_quota`);
  }
  await denied(setDoc(doc(sa.db, "agent_secrets/X"), {password: "1"}), "super_admin writes agent_secrets");
  await denied(setDoc(doc(sa.db, "user_secrets/X"), {hash: "1"}), "super_admin writes user_secrets");

  // Signed-out / claim-less clients see no app data
  await denied(getDoc(doc(none.db, "orders/6784571605300")), "signed-out reads orders");
  await denied(getDoc(doc(anon.db, `handover_log/${K1}`)), "anonymous (no claims) reads handover_log");
  await denied(getDocs(collection(anon.db, "users")), "anonymous lists users");
  await denied(getDoc(doc(anon.db, "zones/Z1")), "anonymous reads zones");
  await denied(getDoc(doc(anon.db, "unknown_collection/x")), "anything outside the listed collections");

  // Shopify sync keeps today's access to orders + dailyStats
  // The Shopify sync uses the Admin SDK (bypasses rules); no browser may write orders.
  await allowed(adb.doc("orders/999").set({shopifyOrderName: "#B1"}), "Shopify sync (Admin SDK) writes orders");
  for (const [who, c] of [["anonymous", anon], ["staff", staff], ["super_admin", sa], ["driver", drv]]) {
    await denied(setDoc(doc(c.db, "orders/998"), {shopifyOrderName: "#B2"}), `${who} writes orders`);
  }
  await denied(setDoc(doc(anon.db, "dailyStats/2026-12-09_Online"), {total: 1}), "anonymous writes dailyStats");
  await allowed(setDoc(doc(mgr.db, "dailyStats/2026-12-09_Online"), {total: 1}), "manager writes dailyStats (admin dashboard cache)");
  await allowed(getDocs(query(collection(drv.db, "orders"), where("shopifyOrderName", "==", "#B260100001"))), "driver looks up a Shopify order");

  // Users
  await allowed(getDocs(collection(mgr.db, "users")), "manager lists users");
  await allowed(getDoc(doc(staff.db, "users/u_staff")), "staff reads own profile by id");
  await allowed(getDocs(query(collection(staff.db, "users"), where("uid", "==", "u-staff"))), "staff finds own profile by uid");
  await denied(getDoc(doc(staff.db, "users/u_other")), "staff reads another user's profile");
  await denied(getDocs(collection(staff.db, "users")), "staff lists all users");
  await denied(getDoc(doc(drv.db, "users/2222")), "driver reads users");
  await denied(updateDoc(doc(mgr.db, "users/u_staff"), {role: "super_admin"}), "manager edits a profile directly (callables only)");

  // Agents
  await allowed(getDocs(query(collection(staff.db, "agents"), where("store_id", "==", "Online"))), "staff lists drivers (handover)");
  await allowed(getDoc(doc(drv.db, "agents/DRV1")), "driver reads own profile");
  await denied(getDoc(doc(drv.db, "agents/DRV2")), "driver reads another driver");
  await allowed(updateDoc(doc(mgr.db, "agents/DRV2"), {status: "inactive", last_updated: NOW}), "manager (de)activates a driver");
  await denied(updateDoc(doc(mgr.db, "agents/DRV2"), {passcode: "1"}), "manager writes a driver passcode directly");
  await denied(updateDoc(doc(drv.db, "agents/DRV1"), {status: "active"}), "driver edits own profile");

  // Handover chain
  const K3 = "260100003_2026-12-09";
  await allowed(setDoc(doc(staff.db, `handover_log/${K3}`), {order_id: "260100003", agent_id: "DRV1", store_id: "Online", status: "Handed Over"}), "staff creates handover_log");
  await allowed(setDoc(doc(staff.db, `order_index/${K3}`), {store_id: "Online"}), "staff creates order_index");
  await denied(setDoc(doc(staff.db, `order_index/${K1}`), {store_id: "X"}, {merge: true}), "order_index overwrite");
  await allowed(deleteDoc(doc(staff.db, `handover_log/${K3}`)), "staff deletes an undelivered handover_log");
  const K3b = "260100033_2026-12-09";
  await adb.doc(`handover_log/${K3b}`).set({order_id: "260100033", agent_id: "DRV1", store_id: "Online", status: "Handed Over", handover_ts: T});
  await allowed(deleteDoc(doc(mgr.db, `handover_log/${K3b}`)), "manager deletes an undelivered handover_log");
  await denied(setDoc(doc(drv.db, `handover_log/X_2026-12-09`), {agent_id: "DRV1"}), "driver creates handover_log");
  await allowed(getDocs(query(collection(drv.db, "handover_log"), where("agent_id", "==", "DRV1"), where("status", "==", "Handed Over"))), "driver lists own assignments");
  await denied(getDocs(collection(drv.db, "handover_log")), "driver lists all handovers");
  await allowed(updateDoc(doc(drv.db, `handover_log/${K1}`), {status: "Delivered", last_updated: NOW}), "driver sets status on own handover");
  await denied(updateDoc(doc(drv.db, `handover_log/${K2}`), {status: "Delivered"}), "driver updates another driver's handover");
  await denied(updateDoc(doc(drv.db, `handover_log/${K1}`), {agent_id: "DRV2"}), "driver reassigns a handover");
  await adb.doc("handover_log/260100009_2026-12-01").set({order_id: "260100009", agent_id: "DRV1", store_id: "Online", status: "Handed Over", handover_ts: T});
  await allowed(updateDoc(doc(staff.db, "handover_log/260100009_2026-12-01"), {status: "Reassigned", reassigned_to: "DRV2", reassigned_by: "staff1", reassigned_at: NOW, reassigned_key: "260100009_2026-12-09", last_updated: NOW}), "staff marks an earlier-day entry Reassigned");
  await denied(updateDoc(doc(drv.db, "handover_log/260100009_2026-12-01"), {status: "Delivered", last_updated: NOW}), "old driver can't confirm a Reassigned entry");

  // Bulk reassign / delete from handover History (PR 25): undelivered only
  const drv2 = await client("anon-drv2", {role: "agent", store_id: "Online", agent_id: "DRV2"});
  const B1 = "260100041_2026-12-09", B2 = "260100042_2026-12-09", B3 = "260100043_2026-12-09", B4 = "260100044_2026-12-09", B5 = "260100045_2026-12-09";
  for (const [k, st] of [[B1, "Handed Over"], [B2, "Delivered"], [B3, "Handed Over"], [B4, "Handed Over"], [B5, "Returned"]]) {
    await adb.doc(`handover_log/${k}`).set({order_id: k.split("_")[0], agent_id: "DRV1", store_id: "Online", status: st, handover_ts: T});
    await adb.doc(`order_index/${k}`).set({store_id: "Online"});
  }
  await adb.doc(`delivery_confirm/${B2}`).set({order_id: B2.split("_")[0], agent_id: "DRV1", status: "Delivered"});
  await adb.doc(`delivery_confirm/${B3}`).set({order_id: B3.split("_")[0], agent_id: "DRV1", status: "Delivered"}); // confirm landed, status not yet synced
  await allowed(updateDoc(doc(staff.db, `handover_log/${B1}`), {agent_id: "DRV2", reassigned_from_agent: "DRV1", reassigned_by: "staff1", reassigned_at: NOW, last_updated: NOW}), "staff reassigns an undelivered order to another driver");
  await denied(updateDoc(doc(staff.db, `handover_log/${B2}`), {agent_id: "DRV2", last_updated: NOW}), "staff reassigns a delivered order");
  await denied(updateDoc(doc(staff.db, `handover_log/${B3}`), {agent_id: "DRV2", last_updated: NOW}), "staff reassigns an order that already has a driver confirmation");
  await denied(updateDoc(doc(staff.db, `handover_log/${B5}`), {agent_id: "DRV2", last_updated: NOW}), "staff reassigns a returned order");
  await denied(updateDoc(doc(staff.db, `handover_log/${B4}`), {status: "Delivered", last_updated: NOW}), "staff marks a handover Delivered");
  await denied(updateDoc(doc(staff.db, `handover_log/${B4}`), {isVoided: true, last_updated: NOW}), "staff voids a handover (manager-only)");
  await denied(setDoc(doc(drv.db, `delivery_confirm/${B1}`), {order_id: "260100041", agent_id: "DRV1", status: "Delivered"}), "old driver confirms an order moved to another driver");
  await allowed(setDoc(doc(drv2.db, `delivery_confirm/${B1}`), {order_id: "260100041", agent_id: "DRV2", status: "Delivered", payment_method: "Cash", amount_collected: 10}), "new driver confirms the moved order");
  await denied(deleteDoc(doc(staff.db, `handover_log/${B2}`)), "staff deletes a delivered handover");
  await denied(deleteDoc(doc(mgr.db, `handover_log/${B2}`)), "manager deletes a delivered handover");
  await denied(deleteDoc(doc(staff.db, `handover_log/${B3}`)), "staff deletes a handover that has a driver confirmation");
  await denied(deleteDoc(doc(staff.db, `order_index/${B2}`)), "staff deletes the index of a delivered order");
  {
    const {writeBatch} = require("firebase/firestore");
    const bt = writeBatch(staff.db);
    bt.delete(doc(staff.db, `handover_log/${B4}`)); bt.delete(doc(staff.db, `order_index/${B4}`));
    await allowed(bt.commit(), "staff deletes an undelivered handover + its order_index together");
  }
  await deleteApp(drv2.app);

  // Delivery confirmations
  await allowed(getDoc(doc(drv.db, `delivery_confirm/${K1}`)), "driver checks a not-yet-confirmed order");
  await allowed(setDoc(doc(drv.db, `delivery_confirm/${K1}`), {order_id: "260100001", agent_id: "DRV1", status: "Returned", return_approval_status: "Pending"}), "driver confirms own order");
  await denied(setDoc(doc(drv.db, `delivery_confirm/X_2026-12-09`), {agent_id: "DRV2"}), "driver confirms as another driver");
  await denied(setDoc(doc(drv.db, "delivery_confirm/260100021_2026-12-09"), {order_id: "260100021", agent_id: "DRV1", status: "Delivered", settlement_status: "settled"}), "driver creates a confirm pre-marked settled");
  await denied(setDoc(doc(drv.db, "delivery_confirm/260100022_2026-12-09"), {order_id: "260100022", agent_id: "DRV1", status: "Delivered", deferral_status: "Approved", settlement_status: "deferred"}), "driver creates a confirm pre-approved as deferred");
  await denied(setDoc(doc(drv.db, "delivery_confirm/260100023_2026-12-09"), {order_id: "260100023", agent_id: "DRV1", status: "Returned", return_approval_status: "Approved", fee_finalized: true}), "driver creates a pre-approved return");
  await denied(setDoc(doc(drv.db, "delivery_confirm/260100024_2026-12-09"), {order_id: "260100024", agent_id: "DRV1", status: "Delivered", settledPaymentMethod: "Visa"}), "driver creates a confirm with a settled payment method");
  await denied(getDoc(doc(drv.db, `delivery_confirm/${K2}`)), "driver reads another driver's confirmation");
  await allowed(getDocs(query(collection(drv.db, "delivery_confirm"), where("agent_id", "==", "DRV1"))), "driver lists own history");
  await allowed(updateDoc(doc(drv.db, `delivery_confirm/${K1}`), {cash_settled: true, last_updated: NOW}), "driver saves cash settlement");
  await denied(updateDoc(doc(drv.db, `delivery_confirm/${K1}`), {return_approval_status: "Approved"}), "driver approves own return");
  await allowed(updateDoc(doc(mgr.db, `delivery_confirm/${K1}`), {return_approval_status: "Approved", fee_finalized: true}), "manager approves a return");
  await denied(updateDoc(doc(staff.db, `delivery_confirm/${K1}`), {return_approval_status: "Rejected"}), "staff decides a return");
  await allowed(getDoc(doc(staff.db, `delivery_confirm/${K2}`)), "staff reads confirmations (handover history)");

  // Settlement + deferral (handover desk = staff, approval = manager)
  const S1 = "260100011_2026-12-08", S2 = "260100012_2026-12-08", S3 = "260100013_2026-12-08";
  for (const k of [S1, S2, S3]) await adb.doc(`delivery_confirm/${k}`).set({order_id: k.split("_")[0], agent_id: "DRV1", store_id: "Online", status: "Delivered", amount_collected: 100, payment_method: "Cash"});
  await allowed(updateDoc(doc(staff.db, `delivery_confirm/${S1}`), {deferral_status: "Pending", deferral_note: "customer pays tomorrow", deferral_requested_by: "staff1", deferral_requested_at: NOW, last_updated: NOW}), "staff requests a settlement deferral");
  await denied(updateDoc(doc(staff.db, `delivery_confirm/${S1}`), {deferral_status: "Approved", settlement_status: "deferred", deferred_since: NOW}), "staff approves a deferral");
  await denied(updateDoc(doc(staff.db, `delivery_confirm/${S2}`), {deferral_status: "Approved", last_updated: NOW}), "staff sets a deferral straight to Approved");
  await denied(updateDoc(doc(staff.db, `delivery_confirm/${S2}`), {settlement_status: "deferred", last_updated: NOW}), "staff marks money deferred without approval");
  await denied(updateDoc(doc(staff.db, `delivery_confirm/${S2}`), {status: "Returned", last_updated: NOW}), "staff changes delivery status via settlement");
  await denied(updateDoc(doc(staff.db, `delivery_confirm/${S2}`), {amount_collected: 0, last_updated: NOW}), "staff edits the collected amount");
  await allowed(updateDoc(doc(mgr.db, `delivery_confirm/${S1}`), {deferral_status: "Approved", settlement_status: "deferred", deferred_since: NOW, deferral_decided_by: "os.mgr", deferral_decided_at: NOW, last_updated: NOW}), "manager approves a deferral");
  await denied(updateDoc(doc(drv.db, `delivery_confirm/${S1}`), {cash_settled: true, last_updated: NOW}), "driver ticks a deferred order as settled");
  await allowed(updateDoc(doc(staff.db, `delivery_confirm/${S2}`), {settlement_status: "settled", cash_settled: true, settled_at: NOW, settled_by: "staff1", settlement_id: "st1", last_updated: NOW}), "staff settles a due order");
  await allowed(updateDoc(doc(staff.db, `delivery_confirm/${S1}`), {settlement_status: "settled", cash_settled: true, settled_at: NOW, settled_by: "staff1", settlement_id: "st2", last_updated: NOW}), "staff settles a deferred order");
  await denied(updateDoc(doc(drv.db, `delivery_confirm/${S2}`), {cash_settled: false, last_updated: NOW}), "driver un-ticks a desk-settled order");
  await denied(updateDoc(doc(staff.db, `delivery_confirm/${S2}`), {settlement_status: "deferred", last_updated: NOW}), "staff moves a settled order back to deferred");
  await allowed(updateDoc(doc(mgr.db, `delivery_confirm/${S3}`), {deferral_status: "Rejected", deferral_decided_by: "os.mgr", last_updated: NOW}), "manager rejects a deferral");
  await allowed(updateDoc(doc(staff.db, `delivery_confirm/${S3}`), {deferral_status: "Pending", deferral_note: "again", last_updated: NOW}), "staff re-requests after a rejection");
  await denied(updateDoc(doc(drv.db, `delivery_confirm/${K1}`), {deferral_status: "Pending"}), "driver requests a deferral");
  const S4 = "260100014_2026-12-08";
  await adb.doc(`delivery_confirm/${S4}`).set({order_id: "260100014", agent_id: "DRV1", store_id: "Online", status: "Delivered", amount_collected: 90, payment_method: "Cash"});
  await denied(updateDoc(doc(staff.db, `delivery_confirm/${S4}`), {settledPaymentMethod: "Visa", originalPaymentMethod: "Cash", paymentMethodChanged: true, last_updated: NOW}), "staff changes the payment method without settling");
  await allowed(updateDoc(doc(staff.db, `delivery_confirm/${S4}`), {settlement_status: "settled", cash_settled: true, settled_at: NOW, settled_by: "staff1", settlement_id: "st3",
    originalPaymentMethod: "Cash", settledPaymentMethod: "Visa", paymentMethodChanged: true, last_updated: NOW}), "staff settles with a changed payment method (audit fields)");
  await denied(updateDoc(doc(staff.db, `delivery_confirm/${S4}`), {payment_method: "Visa", last_updated: NOW}), "staff overwrites the driver-recorded payment_method");
  await denied(updateDoc(doc(drv.db, `delivery_confirm/${S4}`), {settledPaymentMethod: "Cash"}), "driver edits the settled payment method");
  await allowed(getDocs(collection(mgr.db, "settlements")), "manager lists settlements (admin report)");
  await allowed(getDocs(query(collection(mgr.db, "delivery_confirm"), where("settlement_status", "==", "deferred"))), "manager lists open deferrals (admin report)");
  await allowed(setDoc(doc(staff.db, "settlements/st1"), {agent_id: "DRV1", settled_by: "staff1", order_keys: [S2], total: 100}), "staff records a settlement");
  await allowed(getDoc(doc(staff.db, "settlements/st1")), "staff reads a settlement");
  await denied(updateDoc(doc(staff.db, "settlements/st1"), {total: 1}), "staff edits a settlement");
  await denied(deleteDoc(doc(mgr.db, "settlements/st1")), "manager deletes a settlement");
  await denied(getDoc(doc(drv.db, "settlements/st1")), "driver reads settlements");
  await denied(setDoc(doc(drv.db, "settlements/st9"), {settled_by: "x"}), "driver records a settlement");

  // Transfers
  await allowed(addDoc(collection(drv.db, "transfers"), {created_by_agent: "DRV1", status: "Pending", value: null}), "driver creates a transfer");
  await denied(addDoc(collection(drv.db, "transfers"), {created_by_agent: "DRV1", status: "Approved", value: 99}), "driver creates a pre-approved transfer");
  await denied(updateDoc(doc(drv.db, "transfers/t1"), {status: "Approved"}), "driver approves a transfer");
  await allowed(updateDoc(doc(mgr.db, "transfers/t1"), {status: "Approved", value: 30}), "manager approves a transfer");

  // Ledgers + reference data
  await allowed(setDoc(doc(mgr.db, "agent_payout/p2"), {agent_id: "DRV1", shipping_fee: 20}), "manager saves agent_payout");
  await denied(getDoc(doc(staff.db, "agent_payout/p1")), "staff reads agent_payout");
  await denied(getDoc(doc(drv.db, "agent_payout/p1")), "driver reads agent_payout");
  await allowed(addDoc(collection(staff.db, "audit_log"), {action: "login"}), "staff writes audit_log");
  await denied(getDoc(doc(staff.db, "audit_log/a1")), "staff reads audit_log");
  await allowed(getDoc(doc(mgr.db, "audit_log/a1")), "manager reads audit_log");
  await denied(updateDoc(doc(sa.db, "audit_log/a1"), {action: "y"}), "audit_log edit");
  await allowed(getDoc(doc(drv.db, "zones/Z1")), "driver reads zones");
  await denied(setDoc(doc(staff.db, "zones/Z9"), {name: "x"}), "staff writes zones");
  await allowed(setDoc(doc(mgr.db, "zones/Z9"), {name: "x"}), "manager writes zones");
  await allowed(getDoc(doc(mgr.db, "config/shippingMatrix")), "manager reads the payout matrix");
  await denied(setDoc(doc(drv.db, "config/shippingMatrix"), {matrix: {}}), "driver writes config");

  // ── PR 29/30: data_entry (Data Entry) = staff + limited dashboard ──
  const de = await client("u-de", {role: "data_entry", store_id: "Online", user_id: "u_de"});
  await adb.doc("users/u_de").set({username: "cs1", role: "data_entry", store_id: "Online", uid: "u-de", email: "cs1@bloom.test"});
  const KD = "260100031_2026-12-09", KD2 = "260100032_2026-12-09";
  await adb.doc(`delivery_confirm/${KD2}`).set({order_id: "260100032", agent_id: "DRV2", status: "Delivered", amount_collected: 50});
  await adb.doc(`handover_log/${KD2}`).set({order_id: "260100032", agent_id: "DRV2", store_id: "Online", status: "Delivered", handover_ts: T});
  // Handover desk: same as staff
  await allowed(setDoc(doc(de.db, `handover_log/${KD}`), {order_id: "260100031", agent_id: "DRV1", store_id: "Online", status: "Handed Over", handover_ts: NOW}), "data_entry hands over an order");
  await allowed(setDoc(doc(de.db, `order_index/${KD}`), {store_id: "Online"}), "data_entry writes order_index");
  await allowed(getDocs(query(collection(de.db, "handover_log"), where("agent_id", "==", "DRV1"))), "data_entry lists handover_log");
  await allowed(updateDoc(doc(de.db, `handover_log/${KD}`), {agent_id: "DRV2", reassigned_by: "cs1"}), "data_entry bulk-reassigns an undelivered handover");
  await denied(updateDoc(doc(de.db, `handover_log/${KD}`), {isVoided: true}), "data_entry voids a handover");
  await denied(updateDoc(doc(de.db, `handover_log/${KD2}`), {status: "Handed Over"}), "data_entry edits a delivered handover");
  await denied(deleteDoc(doc(de.db, `handover_log/${KD2}`)), "data_entry deletes a delivered handover");
  await allowed(updateDoc(doc(de.db, `delivery_confirm/${KD2}`), {settlement_status: "settled", settled_by: "cs1", settled_at: NOW,
    originalPaymentMethod: "Cash", settledPaymentMethod: "InstaPay", paymentMethodChanged: true}), "data_entry settles cash (with method override)");
  await allowed(addDoc(collection(de.db, "settlements"), {settled_by: "cs1", agent_id: "DRV2", total: 50}), "data_entry records a settlement");
  await allowed(getDocs(collection(de.db, "settlements")), "data_entry reads settlements (report)");
  await denied(updateDoc(doc(de.db, `delivery_confirm/${KD2}`), {return_approval_status: "Approved"}), "data_entry decides a return");
  await denied(updateDoc(doc(de.db, `delivery_confirm/${KD2}`), {deferral_status: "Approved"}), "data_entry approves a deferral");
  await allowed(deleteDoc(doc(de.db, `order_index/${KD}`)), "data_entry removes an undelivered order's index");
  await allowed(deleteDoc(doc(de.db, `handover_log/${KD}`)), "data_entry deletes an undelivered handover");
  // Dashboard reads: orders, transfers, reference data, payout ledger
  await allowed(getDoc(doc(de.db, "orders/6784571605300")), "data_entry reads orders");
  await allowed(getDoc(doc(de.db, "transfers/t1")), "data_entry reads transfers");
  await denied(updateDoc(doc(de.db, "transfers/t1"), {status: "Approved", value: 30}), "data_entry approves a transfer");
  await allowed(getDoc(doc(de.db, "config/shippingMatrix")), "data_entry reads the payout matrix");
  await allowed(getDocs(collection(de.db, "deliveryAreas")), "data_entry reads delivery areas");
  await allowed(getDoc(doc(de.db, "agent_payout/p1")), "data_entry reads agent_payout");
  // Payout trips: record once, exact shape
  const trip = (over) => Object.assign({agent_id: "DRV1", doc_key: KD2, order_id: "260100032", date: "2026-12-09", zone_name: "Line 1",
    order_total: 50, from_zone: "Maadi", to_zone: "Haram", base_fee: 40, extra_fees: 10, shipping_fee: 50,
    saved_by: "cs1", saved_at: serverTimestamp(), store_id: "Online"}, over || {});
  await allowed(setDoc(doc(de.db, `agent_payout/DRV1_${KD2}`), trip()), "data_entry records a payout trip (from/to + extra fees)");
  await allowed(setDoc(doc(de.db, `agent_payout/DRV1_${KD2}`), trip({from_zone: "Haram", to_zone: "Maadi", extra_fees: 20, shipping_fee: 60})), "data_entry re-saves (edits) a recorded trip");
  await allowed(setDoc(doc(mgr.db, `agent_payout/DRV1_${KD2}`), trip({saved_by: "os.mgr", saved_at: NOW})), "manager re-saves a data_entry trip");
  await denied(setDoc(doc(de.db, `agent_payout/DRV1_${KD2}`), trip({is_paid: true})), "data_entry re-save with extra fields");
  await denied(setDoc(doc(de.db, `agent_payout/DRV1_${KD2}`), trip({shipping_fee: -1})), "data_entry re-save with a negative fee");
  await denied(setDoc(doc(de.db, `agent_payout/DRV1_${KD2}`), trip({store_id: "WN01"})), "data_entry re-save moving the trip to another store");
  // PR 35: Bulk Clear — data_entry may remove a recorded trip (Online store only); staff/drivers may not
  await denied(deleteDoc(doc(staff.db, `agent_payout/DRV1_${KD2}`)), "staff clears a payout trip");
  await denied(deleteDoc(doc(drv.db, `agent_payout/DRV1_${KD2}`)), "driver clears a payout trip");
  await allowed(deleteDoc(doc(de.db, `agent_payout/DRV1_${KD2}`)), "data_entry clears (deletes) a recorded payout trip");
  await allowed(setDoc(doc(de.db, `agent_payout/DRV1_${KD2}`), trip()), "data_entry records the trip again after clearing");
  await allowed(setDoc(doc(mgr.db, "agent_payout/WN_x"), {agent_id: "DRV1", doc_key: "x", store_id: "WN01", shipping_fee: 1}), "manager seeds another store's trip");
  await denied(deleteDoc(doc(de.db, "agent_payout/WN_x")), "data_entry clears another store's trip");
  await allowed(deleteDoc(doc(mgr.db, "agent_payout/WN_x")), "manager clears a payout trip");
  await denied(setDoc(doc(de.db, "agent_payout/DRV1_other"), trip({doc_key: "x_2026-12-09"})), "data_entry trip with a mismatched doc id");
  await denied(setDoc(doc(de.db, `agent_payout/DRV2_${K2}`), trip({agent_id: "DRV2", doc_key: K2, is_paid: true})), "data_entry trip with extra fields");
  await denied(setDoc(doc(de.db, `agent_payout/DRV2_${K2}`), trip({agent_id: "DRV2", doc_key: K2, shipping_fee: -5})), "data_entry trip with a negative fee");
  await denied(setDoc(doc(de.db, `agent_payout/DRV2_${K2}`), trip({agent_id: "DRV2", doc_key: K2, store_id: "WN01"})), "data_entry trip for another store");
  await denied(setDoc(doc(staff.db, `agent_payout/DRV2_${K2}`), trip({agent_id: "DRV2", doc_key: K2})), "staff records a payout trip");
  // Blocked admin actions
  await denied(setDoc(doc(de.db, "config/shippingMatrix"), {matrix: {}}), "data_entry edits the payout matrix prices");
  await denied(setDoc(doc(de.db, "deliveryAreas/A9"), {name: "x"}), "data_entry edits delivery areas");
  // PR 34: price versions (⚙️ Edit Prices) — managers only
  const VER = {effective_from: "2026-12-11", matrix: {A: {B: 50}}, selfFees: {A: 20}, kind: "route", summary: "x", created_ms: 1, undone: false};
  await allowed(setDoc(doc(mgr.db, "shipping_matrix_versions/v1"), VER), "branch manager creates a price version");
  await allowed(setDoc(doc(sa.db, "shipping_matrix_versions/v2"), VER), "super_admin creates a price version");
  await allowed(getDocs(collection(de.db, "shipping_matrix_versions")), "data_entry reads price versions (prices trips by date)");
  await denied(setDoc(doc(de.db, "shipping_matrix_versions/v3"), VER), "data_entry creates a price version");
  await denied(updateDoc(doc(de.db, "shipping_matrix_versions/v1"), {undone: true}), "data_entry undoes a price change");
  await denied(setDoc(doc(staff.db, "shipping_matrix_versions/v4"), VER), "staff creates a price version");
  await denied(getDocs(collection(staff.db, "shipping_matrix_versions")), "staff reads price versions");
  await denied(getDocs(collection(drv.db, "shipping_matrix_versions")), "driver reads price versions");
  await denied(setDoc(doc(mgr.db, "shipping_matrix_versions/v5"), {...VER, undone: true}), "manager creates an already-undone version");
  await denied(updateDoc(doc(mgr.db, "shipping_matrix_versions/v1"), {matrix: {A: {B: 1}}}), "manager rewrites a saved version's prices");
  await allowed(updateDoc(doc(mgr.db, "shipping_matrix_versions/v1"), {undone: true, undone_by: "os.mgr"}), "manager marks a version undone");
  await denied(deleteDoc(doc(mgr.db, "shipping_matrix_versions/v1")), "manager deletes a price version");
  await allowed(setDoc(doc(mgr.db, "config/shippingMatrix"), {matrix: {A: {B: 50}}}), "branch manager writes the live matrix");
  await allowed(setDoc(doc(mgr.db, "deliveryAreas/NEW1"), {areaId: "NEW1", name: "New", selfFee: 20, isActive: true}), "branch manager adds a delivery area");
  await denied(updateDoc(doc(de.db, "deliveryAreas/NEW1"), {selfFee: 1}), "data_entry changes a same-area fee");
  await denied(getDocs(collection(de.db, "users")), "data_entry lists users");
  await allowed(getDoc(doc(de.db, "users/u_de")), "data_entry reads own profile");
  await denied(updateDoc(doc(de.db, "users/u_de"), {role: "super_admin"}), "data_entry changes a role");
  await denied(setDoc(doc(de.db, "users/new1"), {role: "staff"}), "data_entry creates a user");
  await denied(updateDoc(doc(de.db, "agents/DRV1"), {status: "inactive"}), "data_entry deactivates a driver");
  await denied(setDoc(doc(de.db, "zones/Z8"), {name: "x"}), "data_entry writes zones");
  await denied(setDoc(doc(de.db, "stores/S9"), {name: "x"}), "data_entry writes stores");
  await denied(getDoc(doc(de.db, "audit_log/a1")), "data_entry reads audit_log");
  await allowed(addDoc(collection(de.db, "audit_log"), {action: "login"}), "data_entry writes audit_log");
  await denied(deleteDoc(doc(de.db, "orders/6784571605300")), "data_entry deletes an order");
  await denied(setDoc(doc(de.db, "dailyStats/2026-12-09"), {totalOrders: 0}), "data_entry writes dailyStats");
  await denied(getDoc(doc(de.db, "user_secrets/2222")), "data_entry reads user_secrets");
  await deleteApp(de.app);

  for (const c of [mgr, sa, staff, drv, anon, none]) await deleteApp(c.app);
  console.log(fails ? `\n${fails} of ${n} FAILED` : `\nALL ${n} PASSED`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
