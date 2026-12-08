/**
 * Emulator test for the online-store auth callables + agent_secrets migration.
 *   cd functions && npm run build
 *   firebase emulators:exec --project demo-bloom-online --only auth,firestore,functions "node test/emulator.test.js"
 * Uses a demo-* project id so it can never reach the real Firebase project.
 */
"use strict";
const {execFileSync} = require("child_process");
const path = require("path");
const admin = require("firebase-admin");
const {initializeApp} = require("firebase/app");
const {getAuth, connectAuthEmulator, signInAnonymously, signOut} = require("firebase/auth");
const {getFunctions, connectFunctionsEmulator, httpsCallable} = require("firebase/functions");

const PROJECT = process.env.GCLOUD_PROJECT || "demo-bloom-online";
admin.initializeApp({projectId: PROJECT});
const db = admin.firestore();

let fails = 0, n = 0;
const ok = (c, m) => { n++; console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
async function expectErr(p, code, m) {
  try { await p; ok(false, `${m} (expected ${code}, got success)`); }
  catch (e) { ok(e.code === `functions/${code}`, `${m} -> ${e.code}`); }
}

let appN = 0;
function client() {
  const app = initializeApp({apiKey: "demo", projectId: PROJECT, authDomain: "x"}, "c" + (appN++));
  const auth = getAuth(app);
  connectAuthEmulator(auth, "http://127.0.0.1:9099", {disableWarnings: true});
  const fns = getFunctions(app, "europe-west1");
  connectFunctionsEmulator(fns, "127.0.0.1", 5001);
  const call = (name, data) => httpsCallable(fns, name)(data).then((r) => r.data);
  return {auth, call};
}
async function loggedIn(data) {
  const c = client();
  await signInAnonymously(c.auth);
  const res = await c.call("login", data);
  await c.auth.currentUser.getIdToken(true);
  return {...c, res};
}

async function seed() {
  const b = db.batch();
  b.set(db.doc("users/1111"), {username: "sa", role: "super_admin", store_id: "*", status: "active", email: "sa@bloom.com.eg"});
  b.set(db.doc("users/2222"), {username: "mgr", role: "store_admin", store_id: "Online", status: "active", email: "mgr@bloom.com.eg"});
  b.set(db.doc("users/u_staff"), {username: "staff1", role: "staff", store_id: "Online", status: "active", passcode: "3333"});
  b.set(db.doc("users/4444"), {username: "gone", role: "staff", store_id: "Online", status: "inactive"});
  b.set(db.doc("users/5555"), {username: "noemail", role: "staff", store_id: "Online", status: "active"});
  b.set(db.doc("agents/drv1"), {agent_id: "drv1", name: "Driver 1", store_id: "Online", status: "active", passcode: "7001", password: "7001"});
  b.set(db.doc("agents/drv2"), {agent_id: "drv2", name: "Driver 2", store_id: "Online", status: "active", passcode: "7002"});
  b.set(db.doc("agents/drv_off"), {agent_id: "drv_off", name: "Off", store_id: "Online", status: "inactive", passcode: "7003"});
  b.set(db.doc("orders/6784571605300"), {shopifyOrderName: "#B260136718", total_price: "350.00", financial_status: "pending"});
  await b.commit();
}

(async () => {
  await seed();
  const ordersBefore = JSON.stringify((await db.doc("orders/6784571605300").get()).data());

  // ---- login: users ----
  let c = await loggedIn({kind: "user", identifier: "2222"});
  let claims = (await c.auth.currentUser.getIdTokenResult()).claims;
  ok(claims.role === "store_admin" && claims.store_id === "Online" && claims.passcode === "2222", "user login by doc id mints {role, store_id, passcode}");
  const mgr = c;

  c = await loggedIn({kind: "user", identifier: "3333"});
  claims = (await c.auth.currentUser.getIdTokenResult()).claims;
  ok(claims.passcode === "u_staff" && claims.role === "staff", "user login by passcode FIELD mints passcode = doc id");
  const staff = c;

  c = client(); await signInAnonymously(c.auth);
  await expectErr(c.call("login", {kind: "user", identifier: "4444"}), "permission-denied", "inactive user refused");
  await expectErr(c.call("login", {kind: "user", identifier: "users/1111"}), "permission-denied", "path-like identifier refused");
  for (let i = 0; i < 5; i++) await c.call("login", {kind: "user", identifier: "9999"}).catch(() => {});
  await expectErr(c.call("login", {kind: "user", identifier: "9999"}), "resource-exhausted", "5 bad attempts lock the identifier");

  // ---- login: agents (legacy secret on /agents, before migration) ----
  c = await loggedIn({kind: "agent", identifier: "drv2", secret: "7002"});
  claims = (await c.auth.currentUser.getIdTokenResult()).claims;
  ok(claims.role === "agent" && claims.agent_id === "drv2" && claims.store_id === "Online", "driver login via legacy /agents.passcode");
  c = await loggedIn({kind: "agent", secret: "7001"});
  ok(c.res.agent_id === "drv1", "driver password-only login resolves agent_id (passcode+password mirror counted once)");
  c = client(); await signInAnonymously(c.auth);
  await expectErr(c.call("login", {kind: "agent", identifier: "drv2", secret: "0000"}), "permission-denied", "wrong driver passcode refused");
  await expectErr(c.call("login", {kind: "agent", identifier: "drv_off", secret: "7003"}), "permission-denied", "inactive driver refused");

  // ---- migration script ----
  const script = path.join(__dirname, "..", "scripts", "migrate-agent-secrets.js");
  const env = {...process.env};
  const dry = execFileSync(process.execPath, [script, "--project", PROJECT], {env}).toString();
  ok(/DRY RUN/.test(dry) && /to create : 3/.test(dry), "migration dry run plans 3 secrets");
  ok((await db.collection("agent_secrets").get()).size === 0, "dry run writes nothing");
  await db.doc("agent_secrets/drv2").set({agent_id: "drv2", password: "9999"});
  const dry2 = execFileSync(process.execPath, [script, "--project", PROJECT], {env}).toString();
  ok(/CONFLICT  : 1/.test(dry2), "differing existing secret reported as conflict");
  await db.doc("agent_secrets/drv2").delete();
  const run = execFileSync(process.execPath, [script, "--project", PROJECT, "--commit"], {env}).toString();
  ok(/Committed: 3/.test(run), "commit creates 3 secrets");
  ok((await db.doc("agent_secrets/drv1").get()).data().password === "7001", "secret copied for drv1");
  ok((await db.doc("agents/drv1").get()).data().passcode === "7001", "/agents legacy passcode left in place");
  const again = execFileSync(process.execPath, [script, "--project", PROJECT, "--commit"], {env}).toString();
  ok(/Committed: 0/.test(again), "re-run is idempotent");
  c = await loggedIn({kind: "agent", identifier: "drv1", secret: "7001"});
  ok(c.res.agent_id === "drv1", "driver login via /agent_secrets after migration");

  // ---- createAgent ----
  await expectErr(staff.call("createAgent", {mode: "create", agent_id: "x1", name: "X", store_id: "Online", password: "8001"}), "permission-denied", "staff cannot create drivers");
  await expectErr(mgr.call("createAgent", {mode: "create", agent_id: "x1", name: "X", store_id: "WN01", password: "8001"}), "permission-denied", "store_admin limited to own store");
  await expectErr(mgr.call("createAgent", {mode: "create", agent_id: "x1", name: "X", store_id: "Online", password: "3333"}), "already-exists", "passcode equal to a user's passcode field refused");
  await expectErr(mgr.call("createAgent", {mode: "create", agent_id: "x1", name: "X", store_id: "Online", password: "7002"}), "already-exists", "passcode used by another driver refused");
  await mgr.call("createAgent", {mode: "create", agent_id: "drv_new", name: "New", store_id: "Online", password: "8001", phone: "010"});
  const prof = (await db.doc("agents/drv_new").get()).data();
  ok(prof.passcode === "8001" && prof.password === "8001" && prof.store_id === "Online", "create keeps legacy mirror for current delivery.html");
  ok((await db.doc("agent_secrets/drv_new").get()).data().password === "8001", "create writes /agent_secrets");
  await mgr.call("createAgent", {mode: "update", agent_id: "drv_new", name: "New2", store_id: "Online", status: "active", password: ""});
  const prof2 = (await db.doc("agents/drv_new").get()).data();
  ok(prof2.name === "New2" && prof2.passcode === "8001", "update with blank passcode keeps secret and mirror");
  await mgr.call("createAgent", {mode: "update", agent_id: "drv_new", name: "New2", store_id: "Online", status: "active", password: "8002"});
  ok((await db.doc("agents/drv_new").get()).data().passcode === "8002" && (await db.doc("agent_secrets/drv_new").get()).data().password === "8002", "passcode change updates secret and mirror");

  // ---- provisionUserAuth / setUserStatus ----
  const sa = await loggedIn({kind: "user", identifier: "1111"});
  const prov = await sa.call("provisionUserAuth", {passcode: "2222"});
  ok(prov.ok && prov.uid && (await db.doc("users/2222").get()).data().uid === prov.uid, "provisionUserAuth creates Auth user and writes uid back");
  const au = await admin.auth().getUser(prov.uid);
  ok(au.customClaims.passcode === "2222" && au.customClaims.store_id === "Online", "provisioned user carries online claims");
  await expectErr(mgr.call("provisionUserAuth", {passcode: "1111"}), "permission-denied", "store_admin cannot provision a super admin");
  await sa.call("setUserStatus", {passcode: "2222", active: false});
  ok((await db.doc("users/2222").get()).data().status === "inactive" && (await admin.auth().getUser(prov.uid)).disabled, "setUserStatus deactivates flag + Auth user");
  await sa.call("setUserStatus", {passcode: "2222", active: true});
  ok(!(await admin.auth().getUser(prov.uid)).disabled, "setUserStatus reactivates");
  await expectErr(sa.call("setUserStatus", {passcode: "1111", active: false}), "failed-precondition", "cannot change own status");

  // ---- selfEnrollEmail ----
  const ne = await loggedIn({kind: "user", identifier: "5555"});
  const en = await ne.call("selfEnrollEmail", {email: "new.staff@bloom.com.eg", password: "secret123"});
  ok(en.ok && (await db.doc("users/5555").get()).data().email === "new.staff@bloom.com.eg", "selfEnrollEmail binds email to passcode-only user");
  await expectErr(ne.call("selfEnrollEmail", {email: "again@bloom.com.eg", password: "secret123"}), "failed-precondition", "selfEnrollEmail is one-time");

  // ---- Shopify data untouched ----
  ok(JSON.stringify((await db.doc("orders/6784571605300").get()).data()) === ordersBefore && (await db.collection("orders").get()).size === 1, "orders collection untouched");

  console.log(fails ? `\n${fails} of ${n} FAILED` : `\nALL ${n} PASSED`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
