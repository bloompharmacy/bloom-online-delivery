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
const {getAuth, connectAuthEmulator, signInAnonymously, signOut, signInWithCustomToken, signInWithEmailAndPassword, sendSignInLinkToEmail, signInWithEmailLink} = require("firebase/auth");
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

  // ================= Step 6a: Username + Passcode =================
  const userLogin = async (username, passcode) => {
    const x = client(); await signInAnonymously(x.auth);
    const r = await x.call("login", {kind: "user", identifier: username, secret: passcode});
    await signInWithCustomToken(x.auth, r.token);
    return {...x, res: r, claims: (await x.auth.currentUser.getIdTokenResult()).claims};
  };
  ok(!(await db.doc("user_secrets/u_staff").get()).exists, "6a: no hash before the first username login");
  let ul = await userLogin("staff1", "3333");
  ok(ul.res.token && !ul.auth.currentUser.isAnonymous && ul.claims.role === "staff" && ul.claims.passcode === "u_staff",
    "6a: username + passcode (legacy passcode field) → custom token, real uid, claims");
  const sec = (await db.doc("user_secrets/u_staff").get()).data();
  ok(sec && sec.algo === "scrypt" && sec.hash && !JSON.stringify(sec).includes("3333"), "6a: first login hashes the passcode (lazy migration, no plain text)");
  ok((await db.doc("users/u_staff").get()).data().username_lc === "staff1", "6a: username_lc added on first login");
  ul = await userLogin("STAFF1", "3333");
  ok(ul.claims.passcode === "u_staff", "6a: username is case-insensitive");
  const uidA = ul.auth.currentUser.uid;
  ul = await userLogin("staff1", "3333");
  ok(ul.auth.currentUser.uid === uidA, "6a: the same user always gets the same uid");
  c = client(); await signInAnonymously(c.auth);
  await expectErr(c.call("login", {kind: "user", identifier: "3333"}), "permission-denied", "6a: passcode-only login refused once the account is hashed");
  await expectErr(c.call("login", {kind: "user", identifier: "staff1", secret: "0000"}), "permission-denied", "6a: wrong passcode refused");
  await expectErr(c.call("login", {kind: "user", identifier: "nobody", secret: "3333"}), "permission-denied", "6a: unknown username refused");
  await expectErr(c.call("login", {kind: "user", identifier: "gone", secret: "4444"}), "permission-denied", "6a: inactive user refused");
  for (let i = 0; i < 5; i++) await c.call("login", {kind: "user", identifier: "noemail", secret: "1"}).catch(() => {});
  await expectErr(c.call("login", {kind: "user", identifier: "noemail", secret: "5555"}), "resource-exhausted", "6a: 5 misses lock the username");
  ul = await userLogin("mgr", "2222");
  ok(ul.claims.role === "store_admin" && ul.auth.currentUser.uid === prov.uid, "6a: provisioned manager signs in as their existing Auth user");
  const mgr6 = ul;
  const sa6 = await userLogin("sa", "1111");

  // ---- saveUser ----
  await expectErr(ul.call("saveUser", {username: "x", email: "x@b.eg", role: "staff", passcode: "1234"}), "invalid-argument", "saveUser: short username refused");
  await expectErr(mgr6.call("saveUser", {username: "newbie", email: "bad", role: "staff", passcode: "1234"}), "invalid-argument", "saveUser: email required");
  await expectErr(mgr6.call("saveUser", {username: "newbie", email: "n@bloom.eg", role: "staff", passcode: "12"}), "invalid-argument", "saveUser: passcode 4–10 digits");
  await expectErr(mgr6.call("saveUser", {username: "Staff1", email: "n@bloom.eg", role: "staff", passcode: "1234"}), "already-exists", "saveUser: duplicate username refused (case-insensitive)");
  await expectErr(mgr6.call("saveUser", {username: "newmgr", email: "n@bloom.eg", role: "store_admin", passcode: "1234"}), "permission-denied", "saveUser: store_admin cannot create a manager");
  await expectErr(sa6.call("saveUser", {username: "newsa", email: "n@bloom.eg", role: "super_admin", passcode: "1234"}), "permission-denied", "saveUser: nobody creates a super admin");
  await expectErr(sa6.call("saveUser", {docId: "1111", username: "sa.admin", email: "sa@bloom.com.eg", role: "store_admin"}), "permission-denied", "saveUser: super admin rows not editable");
  const staffSess = await userLogin("staff1", "3333");
  await expectErr(staffSess.call("saveUser", {username: "zzz", email: "z@bloom.eg", role: "staff", passcode: "1234"}), "permission-denied", "saveUser: staff cannot manage users");
  const created = await mgr6.call("saveUser", {username: "Nour.A", display_name: "Nour", email: "Nour@Bloom.eg", role: "staff", passcode: "246810"});
  const nd = (await db.doc(`users/${created.docId}`).get()).data();
  ok(created.docId !== "246810" && nd.username === "Nour.A" && nd.username_lc === "nour.a" && nd.email === "nour@bloom.eg" && !("passcode" in nd) && nd.store_id === "Online",
    "saveUser: new user has a random doc id, no passcode on the profile, store Online");
  ok((await db.doc(`user_secrets/${created.docId}`).get()).exists && (await admin.auth().getUser(created.uid)).email === "nour@bloom.eg", "saveUser: passcode hashed + Auth identity with the email");
  ul = await userLogin("nour.a", "246810");
  ok(ul.claims.passcode === created.docId && ul.auth.currentUser.uid === created.uid, "saveUser: new user signs in with username + passcode");
  await mgr6.call("saveUser", {docId: created.docId, username: "Nour.A", display_name: "Nour A", email: "nour@bloom.eg", role: "staff", status: "active"});
  ul = await userLogin("nour.a", "246810");
  ok(!!ul.res.token, "saveUser: edit with blank passcode keeps the passcode");
  await mgr6.call("saveUser", {docId: created.docId, username: "Nour.A", email: "nour@bloom.eg", role: "staff", status: "active", passcode: "135790"});
  c = client(); await signInAnonymously(c.auth);
  await expectErr(c.call("login", {kind: "user", identifier: "nour.a", secret: "246810"}), "permission-denied", "saveUser: old passcode stops working after a change");
  ul = await userLogin("nour.a", "135790");
  ok(!!ul.res.token, "saveUser: new passcode works");
  await mgr6.call("saveUser", {docId: created.docId, username: "Nour.A", email: "nour@bloom.eg", role: "staff", status: "inactive"});
  ok((await admin.auth().getUser(created.uid)).disabled, "saveUser: deactivating disables the Auth user");
  await expectErr(c.call("login", {kind: "user", identifier: "nour.a", secret: "135790"}), "permission-denied", "saveUser: inactive user cannot sign in");
  await mgr6.call("saveUser", {docId: created.docId, username: "Nour.A", email: "nour@bloom.eg", role: "staff", status: "active"});
  await expectErr(mgr6.call("saveUser", {username: "other", email: "nour@bloom.eg", role: "staff", passcode: "1234"}), "already-exists", "saveUser: email must be unique");

  // ---- data_entry role (PR 29) ----
  const deU = await mgr6.call("saveUser", {username: "cs.one", email: "cs.one@bloom.eg", role: "data_entry", passcode: "515151"});
  ok((await db.doc(`users/${deU.docId}`).get()).data().role === "data_entry", "saveUser: store_admin creates a data_entry user");
  const deS = await userLogin("cs.one", "515151");
  ok(deS.claims.role === "data_entry" && deS.claims.store_id === "Online", "login: data_entry gets role claim data_entry");
  await expectErr(deS.call("saveUser", {username: "zz2", email: "z2@bloom.eg", role: "staff", passcode: "1234"}), "permission-denied", "saveUser: data_entry cannot manage users");
  await mgr6.call("saveUser", {docId: deU.docId, username: "cs.one", email: "cs.one@bloom.eg", role: "staff", status: "active"});
  ok((await db.doc(`users/${deU.docId}`).get()).data().role === "staff", "saveUser: store_admin can switch data_entry ↔ staff");
  await expectErr(mgr6.call("saveUser", {docId: deU.docId, username: "cs.one", email: "cs.one@bloom.eg", role: "store_admin", status: "active"}), "permission-denied", "saveUser: store_admin cannot promote data_entry/staff to manager");

  // ---- setOwnPasscode (reset page) ----
  c = client(); await signInAnonymously(c.auth);
  await expectErr(c.call("setOwnPasscode", {passcode: "1111"}), "permission-denied", "setOwnPasscode: anonymous caller refused");
  ul = await userLogin("nour.a", "135790");
  await expectErr(ul.call("setOwnPasscode", {passcode: "111222"}), "permission-denied", "setOwnPasscode: a passcode (custom token) session cannot use it");
  // The reset email is Firebase's email SIGN-IN link (no template change needed).
  const linkFor = async (email) => {
    const x = client();
    await sendSignInLinkToEmail(x.auth, email, {url: "https://bloompharmacy.github.io/bloom-online-delivery/reset-passcode.html", handleCodeInApp: true});
    const oob = await (await fetch(`http://127.0.0.1:9099/emulator/v1/projects/${PROJECT}/oobCodes`)).json();
    const code = oob.oobCodes.filter((o) => o.email === email && o.requestType === "EMAIL_SIGNIN").pop();
    await signInWithEmailLink(x.auth, email, code.oobLink);
    return x;
  };
  c = await linkFor("nour@bloom.eg");
  const prov6 = (await c.auth.currentUser.getIdTokenResult()).signInProvider;
  ok(c.auth.currentUser.uid === created.uid, "reset link signs in as the user's own Auth account (provider " + prov6 + ")");
  await expectErr(c.call("setOwnPasscode", {passcode: "12"}), "invalid-argument", "setOwnPasscode: 4–10 digits");
  const so = await c.call("setOwnPasscode", {passcode: "975310"});
  ok(so.ok && so.username === "Nour.A", "setOwnPasscode: fresh email-link sign-in sets the new passcode");
  c = client(); await signInAnonymously(c.auth);
  await expectErr(c.call("login", {kind: "user", identifier: "nour.a", secret: "135790"}), "permission-denied", "reset: old passcode refused");
  ul = await userLogin("nour.a", "975310");
  ok(!!ul.res.token, "reset: new passcode works");
  c = await linkFor("stranger@nowhere.eg");
  const strangerUid = c.auth.currentUser.uid;
  await expectErr(c.call("setOwnPasscode", {passcode: "123456"}), "not-found", "reset: email with no Bloom account refused");
  let orphanGone = false;
  try { await admin.auth().getUser(strangerUid); } catch (e) { orphanGone = e.code === "auth/user-not-found"; }
  ok(orphanGone, "reset: the bare Auth user an unknown email created is deleted");

  // ---- migrate-user-secrets.js ----
  await db.doc("users/6666").set({username: "legacy6", role: "staff", store_id: "Online", status: "active"});
  await db.doc("users/u_dup1").set({username: "Twin", role: "staff", store_id: "Online", status: "active", passcode: "7777", email: "t1@b.eg"});
  await db.doc("users/u_dup2").set({username: "twin", role: "staff", store_id: "Online", status: "active", passcode: "8888", email: "t2@b.eg"});
  const uscript = path.join(__dirname, "..", "scripts", "migrate-user-secrets.js");
  const udry = execFileSync(process.execPath, [uscript, "--project", PROJECT], {env}).toString();
  ok(/DRY RUN/.test(udry) && /DUPLICATE USERNAME \(cannot sign in\): 2/.test(udry) && !(await db.doc("user_secrets/6666").get()).exists, "user migration dry run reports duplicates, writes nothing");
  const urun = execFileSync(process.execPath, [uscript, "--project", PROJECT, "--commit"], {env}).toString();
  ok(/Committed: \d+ passcode hash/.test(urun) && (await db.doc("user_secrets/6666").get()).exists, "user migration commit hashes passcode-keyed docs");
  ul = await userLogin("legacy6", "6666");
  ok(ul.claims.passcode === "6666", "migrated legacy user signs in with username + passcode");
  c = client(); await signInAnonymously(c.auth);
  await expectErr(c.call("login", {kind: "user", identifier: "twin", secret: "7777"}), "permission-denied", "duplicate username is refused (never guessed)");

  // ---- Shopify data untouched ----
  ok(JSON.stringify((await db.doc("orders/6784571605300").get()).data()) === ordersBefore && (await db.collection("orders").get()).size === 1, "orders collection untouched");

  console.log(fails ? `\n${fails} of ${n} FAILED` : `\nALL ${n} PASSED`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
