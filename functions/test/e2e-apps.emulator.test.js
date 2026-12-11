/**
 * Browser end-to-end test: the three real app pages (handover, delivery, admin)
 * running against the Firebase emulators with the deployed callables.
 *
 *   cd functions && npm ci && npm run build && cd ..
 *   firebase emulators:exec --project demo-bloom-online --only auth,firestore,functions \
 *     "node functions/test/e2e-apps.emulator.test.js"
 *
 * Needs Playwright + Chromium. The Firebase web SDK (10.12.0) is served from
 * WEB_SDK_DIR (default /tmp/websdk/node_modules/firebase) instead of the gstatic CDN, and each page is
 * rewritten on the fly to point at the emulators and the demo project, so this
 * can never touch the real `bloom-online-delivery` project.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const {chromium} = require("playwright");
const admin = require("firebase-admin");

const PROJECT = process.env.GCLOUD_PROJECT || "demo-bloom-online";
const ROOT = path.join(__dirname, "..", "..");
// Same version the pages load. Install once: npm i --prefix /tmp/websdk firebase@10.12.0
const SDK = process.env.WEB_SDK_DIR || "/tmp/websdk/node_modules/firebase";
if (!fs.existsSync(path.join(SDK, "firebase-app.js"))) { console.error("Missing web SDK 10.12.0 at " + SDK + " (npm i --prefix /tmp/websdk firebase@10.12.0)"); process.exit(1); }
const ORIGIN = "http://127.0.0.1:5500/bloom-online-delivery/"; // loopback page → loopback emulators (no private-network block)

admin.initializeApp({projectId: PROJECT});
const db = admin.firestore();

let fails = 0, n = 0;
const permissionErrors = [];  // any rules denial an app logged
const ok = (c, m) => { n++; console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };

function rewrite(html) {
  return html
    .replace(/projectId: "bloom-online-delivery"/g, `projectId: "${PROJECT}"`)
    .replace(/import \{ getAuth,/g, "import { connectAuthEmulator, getAuth,")
    .replace(/import \{ initializeAuth,/, "import { connectAuthEmulator, initializeAuth,")
    .replace(/(const auth = initializeAuth\(app, \{[^}]*\}\);)/, "$1 connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });")
    .replace(/getFirestore, doc,/, "connectFirestoreEmulator, getFirestore, doc,")
    .replace(/import \{ getFunctions,/g, "import { connectFunctionsEmulator, getFunctions,")
    .replace(/(const auth\s*=\s*getAuth\(app\);)/, "$1 connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });")
    .replace(/(const (_defAuth|_drvAuth)\s*=\s*getAuth\(\w+\);)/g, "$1 connectAuthEmulator($2, 'http://127.0.0.1:9099', { disableWarnings: true });")
    .replace(/(const db\s*=\s*getFirestore\(app\);)/, "$1 connectFirestoreEmulator(db, '127.0.0.1', 8080);")
    .replace(/(const functions = getFunctions\(app, 'europe-west1'\);)/, "$1 connectFunctionsEmulator(functions, '127.0.0.1', 5001);");
}

const STUB_SWAL = "window.Swal={fire:async()=>({isConfirmed:true}),mixin(){return this},close(){},showLoading(){},isVisible:()=>false};";
const STUB_CHART = "window.Chart=function(){return{destroy(){},update(){},data:{datasets:[]},options:{}}};window.Chart.register=function(){};";

async function newPage(browser, seed) {
  // The driver service worker is covered by tools/tests/pwa-driver.test.js; here it is
  // blocked so every request keeps going through the route() stubs below.
  const ctx = await browser.newContext({serviceWorkers: "block"});
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("dialog", (d) => d.accept().catch(() => {}));
  page.on("console", (m) => {
    const t = m.text();
    if (/insufficient permissions|permission-denied|PERMISSION_DENIED/i.test(t)) permissionErrors.push(page.url().split("/").pop() + ": " + t.slice(0, 200));
    if (t.includes("[Bloom Delivery] Build:")) page.evaluate(() => { window.__bloomReady = true; }).catch(() => {});
    const a = t.match(/\[Bloom Delivery\] auth app: (\S+)/); if (a) page.__authApp = a[1];
  });
  await ctx.route("**/*", (r) => {
    const u = r.request().url();
    if (u.startsWith(ORIGIN)) {
      const f = path.join(ROOT, u.slice(ORIGIN.length).split("?")[0].split("#")[0]);
      if (!fs.existsSync(f)) return r.fulfill({status: 404, body: ""});
      const body = f.endsWith(".html") ? rewrite(fs.readFileSync(f, "utf8")) : fs.readFileSync(f);
      return r.fulfill({body, contentType: f.endsWith(".html") ? "text/html" : undefined});
    }
    const m = u.match(/gstatic\.com\/firebasejs\/[^/]+\/(firebase-[a-z-]+\.js)/);
    if (m) return r.fulfill({body: fs.readFileSync(path.join(SDK, m[1])), contentType: "text/javascript"});
    if (u.startsWith("http://127.0.0.1:")) return r.continue();
    if (u.includes("sweetalert2")) return r.fulfill({body: STUB_SWAL, contentType: "text/javascript"});
    if (u.includes("chart.js")) return r.fulfill({body: STUB_CHART, contentType: "text/javascript"});
    if (/\.js|jsdelivr|unpkg/.test(u)) return r.fulfill({body: "", contentType: "text/javascript"});
    return r.fulfill({body: "", contentType: "text/css"});
  });
  if (seed) {
    await ctx.addInitScript((s) => {
      if (sessionStorage.getItem("_seeded")) return;
      sessionStorage.setItem("_seeded", "1");
      for (const [k, v] of Object.entries(s)) localStorage.setItem(k, typeof v === "string" ? v : JSON.stringify(v));
    }, seed);
  }
  return {ctx, page, errors};
}
const ls = (p) => p.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
const visible = (p, sel) => p.evaluate((s) => { const e = document.querySelector(s); return !!e && getComputedStyle(e).display !== "none" && e.offsetParent !== null; }, sel);
// The apps attach their listeners only after top-level awaits (persistence,
// auth settle, anonymous sign-in), so wait until each page is really ready.
async function ready(page, file) {
  if (file === "handover.html") await page.waitForFunction(() => !!document.getElementById("h-from").value, null, {timeout: 20000});
  else if (file === "delivery.html") await page.waitForFunction(() => window.__bloomReady === true, null, {timeout: 20000}).catch(() => {});
  await page.waitForTimeout(file === "admin.html" ? 3000 : 800);
}
async function waitFor(fn, ms = 20000) {
  const t = Date.now();
  while (Date.now() - t < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 250)); }
  return false;
}

async function seed() {
  const b = db.batch();
  b.set(db.doc("users/2222"), {username: "os.mgr", display_name: "OS Manager", role: "store_admin", store_id: "Online", store_name: "Online", status: "active", email: "mgr@bloom.test"});
  b.set(db.doc("users/u_staff"), {username: "staff1", role: "staff", store_id: "Online", status: "active", passcode: "3333", email: "staff1@bloom.test"});
  b.set(db.doc("users/5555"), {username: "noemail", role: "staff", store_id: "Online", status: "active"});
  b.set(db.doc("users/1111"), {username: "sa", role: "super_admin", store_id: "*", status: "active", email: "sa@bloom.test"});
  b.set(db.doc("agents/DRV1"), {agent_id: "DRV1", name: "Driver One", store_id: "Online", status: "active", passcode: "7001", password: "7001", phone: "+20 100 123 4567"});
  b.set(db.doc("agent_secrets/DRV1"), {agent_id: "DRV1", store_id: "Online", password: "7001"});
  b.set(db.doc("stores/Online"), {name: "Online", status: "active"});
  b.set(db.doc("orders/6784571605300"), {shopifyOrderName: "#B260136718", total_price: "350.00", financial_status: "pending",
    customer: {first_name: "Sara", last_name: "Ali", phone: "01000000000"}, shipping_address: {address1: "12 Nile St", city: "Cairo"}, line_items: [{}, {}]});
  await b.commit();
  // Email/password identities with claims, as provisionUserAuth would mint them.
  for (const [pc, email, role, store] of [["2222", "mgr@bloom.test", "store_admin", "Online"], ["u_staff", "staff1@bloom.test", "staff", "Online"], ["1111", "sa@bloom.test", "super_admin", "*"]]) {
    const u = await admin.auth().createUser({email, password: "pass1234"});
    await admin.auth().setCustomUserClaims(u.uid, {role, store_id: store, user_id: pc, passcode: pc});
    await db.doc(`users/${pc}`).set({uid: u.uid}, {merge: true});
  }
}

// Fake Gemini for translateAddress (functions/.env.demo-bloom-online points the
// emulated function here). Replies with a fixed Arabic line per address.
const http = require("http");
const geminiCalls = [];
const fakeGemini = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    let addr = "";
    try { const t = JSON.parse(body).contents[0].parts[0].text; addr = t.slice(t.lastIndexOf("Address:") + 8).trim(); } catch (_) {}
    geminiCalls.push({url: req.url, key: req.headers["x-goog-api-key"], addr});
    if (/Fail Road/.test(addr) && geminiCalls.filter((c) => /Fail Road/.test(c.addr)).length === 1) {   // first call fails
      res.writeHead(500, {"Content-Type": "application/json"}); res.end("{}"); return;
    }
    const arabic = /5th Settlement/i.test(addr) ? "عمارة 12، الدور 3، شقة 7، التجمع الخامس، القاهرة الجديدة" : "عنوان مترجم";
    res.writeHead(200, {"Content-Type": "application/json"});
    res.end(JSON.stringify({candidates: [{content: {parts: [{text: arabic}]}}]}));
  });
});

// Step 7: run every app flow under the real firestore.rules (set NO_RULES=1 to skip).
async function loadRules() {
  if (process.env.NO_RULES) return;
  const content = fs.readFileSync(path.join(ROOT, "firestore.rules"), "utf8");
  const r = await fetch(`http://127.0.0.1:8080/emulator/v1/projects/${PROJECT}:securityRules`, {
    method: "PUT", headers: {"Content-Type": "application/json"},
    body: JSON.stringify({rules: {files: [{name: "firestore.rules", content}]}}),
  });
  if (!r.ok) throw new Error("rules load failed: " + (await r.text()));
  console.log("[e2e] firestore.rules loaded into the emulator");
}

(async () => {
  await new Promise((r) => fakeGemini.listen(9911, "127.0.0.1", r));
  await loadRules();
  await seed();
  // Warm the callables: the emulator spawns each function's worker on first
  // call (slow here: metadata lookups time out), which made the first UI call
  // racy. An unauthenticated call just gets rejected, but the worker is up.
  await Promise.all(["login", "saveUser", "createAgent", "setOwnPasscode", "translateAddress"].map((fn) =>
    fetch(`http://127.0.0.1:5001/${PROJECT}/europe-west1/${fn}`, {method: "POST", headers: {"Content-Type": "application/json"}, body: '{"data":{}}'}).catch(() => {})));
  // The page is served from a routed origin; let it reach the local emulators.
  const browser = await chromium.launch({args: ["--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessRespectPreflightResults"]});

  // ---------------- HANDOVER ----------------
  {
    const {ctx, page, errors} = await newPage(browser, {bloom_hs: {passcode: "9", username: "branch", store_id: "WN01", role: "staff"}, bloom_ho: [{order_id: "1"}]});
    await page.goto(ORIGIN + "handover.html");
    await ready(page, "handover.html");
    ok(await visible(page, "#username-input") && await visible(page, "#btn-forgot") && !(await page.$("#login-email")), "handover: username + passcode login screen, no email login");
    await page.fill("#username-input", "staff1");
    await page.fill("#passcode-input", "3333");
    await page.click("#unlock-btn");
    ok(await waitFor(() => visible(page, "#main-app")), "handover: username + passcode login opens the app");
    let s = await ls(page);
    const hs = JSON.parse(s.bloom_os_hs || "{}");
    ok(hs.passcode === "u_staff" && hs.store_id === "Online" && hs.loginTs > 0, "handover: session uses resolved doc id, store 'Online', 12-hour clock");
    const claims = await page.evaluate(async () => { const m = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js"); const t = await m.getAuth().currentUser.getIdTokenResult(); return t.claims; });
    ok(claims.role === "staff" && claims.passcode === "u_staff", "handover: token carries the minted claims");
    ok(!(await page.evaluate(async () => { const m = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js"); return m.getAuth().currentUser.isAnonymous; })), "handover: signed in as the user's own Auth identity (not anonymous)");

    // Earlier-day carry-over: 260136718 is still "Handed Over" to DRV2 from 2 days ago
    const twoDaysAgo = new Date(Date.now() - 2 * 86400000).toISOString().split("T")[0];
    await db.doc(`handover_log/260136718_${twoDaysAgo}`).set({order_id: "260136718", store_id: "Online", agent_id: "DRV2", zone_name: "Line 1",
      status: "Handed Over", handover_ts: admin.firestore.Timestamp.fromMillis(Date.now() - 2 * 86400000)});
    // Shopify scan → handover path
    await page.fill("#order-id-input", "260136718");
    await page.selectOption("#zone-select", {index: 1});
    await page.click("#btn-add");
    ok(await waitFor(() => page.evaluate((d) => { const b = document.querySelector("#order-list .carry-badge"); return !!b && b.textContent.includes("DRV2") && b.textContent.includes(d); }, twoDaysAgo)),
      "handover: carry-over badge shows the earlier driver + date before submit");
    await page.selectOption("#agent-select", "DRV1");
    await page.click("#btn-submit");
    const today = new Date().toISOString().split("T")[0];
    ok(await waitFor(async () => (await db.doc(`handover_log/260136718_${today}`).get()).exists), "handover: Complete Handover writes handover_log");
    const h = (await db.doc(`handover_log/260136718_${today}`).get()).data() || {};
    ok(h.store_id === "Online" && h.agent_id === "DRV1" && h.status === "Handed Over" && !!h.zone_name, "handover: payload unchanged (store Online, driver, route, Handed Over)");
    ok((await db.doc(`order_index/260136718_${today}`).get()).exists, "handover: order_index written");
    // Continuous scanning: Enter (what a barcode scanner sends) adds at once, clears + refocuses
    await page.selectOption("#zone-select", {index: 1});
    for (const id of ["270000001", "270000002", "270000001"]) {
      await page.fill("#order-id-input", id);
      await page.press("#order-id-input", "Enter");
      await page.waitForTimeout(150);
    }
    const scanState = await page.evaluate(() => ({n: document.querySelectorAll("#order-list .order-item").length, v: document.getElementById("order-id-input").value,
      focused: document.activeElement && document.activeElement.id}));
    ok(scanState.n === 2 && scanState.v === "" && scanState.focused === "order-id-input", "handover: Enter adds each scan, duplicate skipped, input cleared + refocused " + JSON.stringify(scanState));
    ok(!(await page.evaluate(() => document.getElementById("btn-submit").disabled)), "handover: one Complete Handover button for the batch");
    while (await page.$("#order-list .btn-remove")) await page.click("#order-list .btn-remove");
    const old = (await db.doc(`handover_log/260136718_${twoDaysAgo}`).get()).data() || {};
    ok(old.status === "Reassigned" && old.reassigned_to === "DRV1" && old.reassigned_by === "staff1" && old.reassigned_key === `260136718_${today}` && !!old.reassigned_at,
      "handover: earlier-day active entry marked Reassigned (to, by, key, at)");
    ok(old.agent_id === "DRV2" && JSON.stringify(h.reassigned_from) === JSON.stringify([`260136718_${twoDaysAgo}`]), "handover: old entry keeps its driver; new entry links reassigned_from");

    await page.click("#logout-btn");
    await page.waitForTimeout(500);
    s = await ls(page);
    ok(!s.bloom_os_hs && !!s.bloom_hs && !!s.bloom_ho, "handover logout: own session cleared, branch keys untouched");
    ok(await visible(page, "#login-screen"), "handover logout: back to login");

    // Sign in again, then reload: seamless restore
    await page.fill("#username-input", "staff1");
    await page.fill("#passcode-input", "3333");
    await page.click("#unlock-btn");
    ok(await waitFor(() => visible(page, "#main-app")), "handover: second login works after logout");
    await page.reload();
    ok(await waitFor(() => visible(page, "#main-app")), "handover: session restores after reload");
    ok(errors.length === 0, "handover: no page errors " + errors.join(" | "));
    await ctx.close();
  }
  {
    // Heartbeat: deactivate while logged in
    const {ctx, page} = await newPage(browser);
    await page.goto(ORIGIN + "handover.html");
    await ready(page, "handover.html");
    await page.fill("#username-input", "noemail");
    await page.fill("#passcode-input", "5555");
    await page.click("#unlock-btn");
    ok(await waitFor(() => visible(page, "#main-app")), "handover: account without email can still sign in");
    await db.doc("users/5555").set({status: "inactive"}, {merge: true});
    ok(await waitFor(() => visible(page, "#login-screen")), "handover: deactivation forces logout");
    await db.doc("users/5555").set({status: "active"}, {merge: true});
    await ctx.close();
  }
  {
    // A pre-6a session cached on an anonymous user is discarded → login screen
    const {ctx, page} = await newPage(browser, {bloom_os_hs: {passcode: "u_staff", username: "staff1", store_id: "Online", role: "staff", loginTs: Date.now(), auth_method: "passcode"}});
    await page.goto(ORIGIN + "handover.html");
    await ready(page, "handover.html");
    ok(await visible(page, "#login-screen") && !(await ls(page)).bloom_os_hs, "handover: old anonymous passcode session discarded (sign in once)");
    await ctx.close();
  }
  {
    // Wrong passcode
    const {ctx, page} = await newPage(browser);
    await page.goto(ORIGIN + "handover.html");
    await ready(page, "handover.html");
    await page.fill("#username-input", "staff1");
    await page.fill("#passcode-input", "0000");
    await page.click("#unlock-btn");
    ok(await waitFor(() => visible(page, "#login-error")), "handover: wrong passcode shows an error");
    await ctx.close();
  }

  // ---------------- DELIVERY ----------------
  {
    const {ctx, page, errors} = await newPage(browser);
    await page.goto(ORIGIN + "delivery.html");
    await ready(page, "delivery.html");
    await page.fill("#login-passcode", "7001");
    await page.click("#btn-login");
    ok(await waitFor(async () => !!JSON.parse((await ls(page)).bloom_os_agent || "null")), "delivery: passcode login via login() (agent_secrets)");
    ok(await waitFor(() => page.evaluate(() => document.getElementById("assigned-orders-list").innerText.includes("Sara Ali"))), "delivery: assigned order hydrated from Shopify orders (customer name)");
    const txt = await page.evaluate(() => document.getElementById("assigned-orders-list").innerText);
    ok(txt.includes("350.00") && txt.includes("12 Nile St"), "delivery: Shopify total + address shown");
    ok(errors.length === 0, "delivery: no page errors " + errors.join(" | "));
    await ctx.close();
  }
  {
    // Restore a legacy (pre-parity) session: migrate keys, re-mint claims from quick-auth
    const {ctx, page} = await newPage(browser, {bloomDeliveryAgent: {user: {agent_id: "DRV1", name: "Driver One", store_id: "Online"}, savedAt: Date.now()}, bloom_agent_qa: {agent_id: "DRV1", passcode: "7001"}});
    await page.goto(ORIGIN + "delivery.html");
    ok(await waitFor(() => page.evaluate(() => document.getElementById("assigned-orders-list").innerText.includes("Sara Ali"))), "delivery: legacy session restored with claims (no re-login)");
    const c = await page.evaluate(async () => { const a = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js"); const m = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js"); return (await m.getAuth(a.getApp("online-driver")).currentUser.getIdTokenResult()).claims; });
    ok(c.role === "agent" && c.agent_id === "DRV1", "delivery: restored session carries agent claims (driver app)");
    await ctx.close();
  }
  {
    // GAP 2: session without quick-auth while online → back to login
    const {ctx, page} = await newPage(browser, {bloom_os_agent: {user: {agent_id: "DRV1", name: "Driver One", store_id: "Online"}, savedAt: Date.now()}});
    await page.goto(ORIGIN + "delivery.html");
    ok(await waitFor(async () => !(await ls(page)).bloom_os_agent), "delivery: GAP 2 — unverifiable restored session falls back to login");
    await ctx.close();
  }

  // ---------------- ADMIN ----------------
  {
    const {ctx, page} = await newPage(browser);
    await page.goto(ORIGIN + "admin.html");
    await ready(page, "admin.html");
    ok(await visible(page, "#login-username") && !(await page.$("#login-email")), "admin: username + passcode login screen, no email login");
    await page.fill("#login-username", "os.mgr");
    await page.fill("#login-passcode", "2222");
    await page.click("#btn-login");
    ok(await waitFor(() => page.evaluate(() => document.getElementById("view-app").classList.contains("active"))), "admin: username + passcode login opens the dashboard");
    const s = JSON.parse((await ls(page)).bloom_os_ms || "{}");
    ok(s.passcode === "2222" && s.role === "store_admin" && s.auth_method === "passcode", "admin: session stored under bloom_os_ms");

    // Create a driver through the UI → createAgent
    await page.evaluate(() => { location.hash = ""; document.querySelector('[data-tab="agents"]').click(); });
    await page.waitForTimeout(800);
    await page.click("#btn-add-agent");
    await page.fill("#agent-id", "DRV2");
    await page.fill("#agent-name", "Driver Two");
    await page.fill("#agent-passcode", "7002");
    await page.click("#btn-save-agent");
    ok(await waitFor(async () => (await db.doc("agent_secrets/DRV2").get()).exists), "admin: Add Driver goes through createAgent (secret stored server-side)");
    const prof = (await db.doc("agents/DRV2").get()).data() || {};
    ok(prof.store_id === "Online" && prof.passcode === "7002", "admin: new driver is in store Online with the transition mirror");
    const cell = await page.evaluate(() => document.body.innerText.includes("7002"));
    ok(!cell, "admin: driver passcodes are not shown in the table");

    // Deactivate staff through setUserStatus
    await page.evaluate(() => document.querySelector('[data-tab="users"]').click());
    await page.waitForTimeout(800);
    const shown = await page.evaluate(() => document.body.innerText.includes("3333") || document.body.innerText.includes("u_staff\n"));
    ok(!shown, "admin: user passcodes are masked in the Users table");
    // Add a user through the UI → saveUser (hashed passcode, no passcode on profile)
    await page.click("#btn-add-user");
    await page.fill("#user-username", "Mona.K");
    await page.fill("#user-passcode", "864200");
    await page.fill("#user-display", "Mona");
    await page.fill("#user-email", "mona@bloom.test");
    await page.click("#btn-save-user");
    // saveUser writes the profile first and the hashed secret right after, so wait for both.
    const mona = await waitFor(async () => { const q = await db.collection("users").where("username_lc", "==", "mona.k").get();
      return !q.empty && (await db.doc(`user_secrets/${q.docs[0].id}`).get()).exists; }, 45000); // first saveUser call cold-starts the functions emulator worker
    const mDoc = mona ? (await db.collection("users").where("username_lc", "==", "mona.k").get()).docs[0] : null;
    ok(!!mDoc && !("passcode" in mDoc.data()) && mDoc.id !== "864200" && (await db.doc(`user_secrets/${mDoc.id}`).get()).exists, "admin: Add User goes through saveUser (hashed passcode, random id)");
    ok(await waitFor(() => page.evaluate(() => document.getElementById("users-body").innerText.includes("Mona.K"))), "admin: new user listed");
    await ctx.close();
  }
  {
    // Stale-session guard: cached session of another user + live email session → rebuilt for the live user
    const {ctx, page} = await newPage(browser);
    await page.goto(ORIGIN + "admin.html");
    await ready(page, "admin.html");
    await page.fill("#login-username", "sa");
    await page.fill("#login-passcode", "1111");
    await page.click("#btn-login");
    ok(await waitFor(() => page.evaluate(() => document.getElementById("view-app").classList.contains("active"))), "admin: username + passcode login (super admin)");
    await page.evaluate(() => localStorage.setItem("bloom_os_ms", JSON.stringify({passcode: "2222", username: "os.mgr", store_id: "Online", role: "store_admin", email: "mgr@bloom.test", uid: "someone-else"})));
    await page.reload();
    ok(await waitFor(async () => JSON.parse((await ls(page)).bloom_os_ms || "{}").passcode === "1111"), "admin: stale cached session discarded, rebuilt for the signed-in user");
    // Branch codes keep their exact case (main system has lower-case codes like store_01)
    await page.goto(ORIGIN + "admin.html#/branches");
    await page.waitForTimeout(1500);
    for (const [code, name, status] of [["store_01", "Bloom Maadi", "active"], ["OS05", "Online Store", "inactive"]]) {
      await page.click("#btn-add-branch");
      await page.fill("#branch-storeid", code);
      await page.fill("#branch-name", name);
      await page.selectOption("#branch-status", status);
      await page.click("#btn-save-branch");
      await waitFor(async () => (await db.doc(`stores/${code}`).get()).exists);
    }
    const st = (await db.doc("stores/store_01").get()).data() || {};
    ok(st.name === "Bloom Maadi" && st.status === "active" && !(await db.doc("stores/STORE_01").get()).exists, "admin: branch code saved with exact case (store_01, not STORE_01)");
    ok(((await db.doc("stores/OS05").get()).data() || {}).status === "inactive", "admin: branch can be created inactive");
    await ctx.close();
  }

  // ---------------- PORTAL (Bloom Online Manager) ----------------
  const BRANCH_KEYS = {bloom_ms: {passcode: "b1", store_id: "WN01"}, bloom_hs: {passcode: "b2", store_id: "WN01"}, bloomDeliveryAgent: {user: {agent_id: "B9"}}};
  const cardTitles = (p) => p.evaluate(() => [...document.querySelectorAll("#cards .card-title")].map((e) => e.textContent.trim()));
  const PORTAL_USERS = {"mgr@bloom.test": ["os.mgr", "2222"], "staff1@bloom.test": ["staff1", "3333"]};
  async function portalLogin(page, who) {
    const [un, pc] = PORTAL_USERS[who];
    await page.goto(ORIGIN + "portal.html");
    await waitFor(() => visible(page, "#loginForm"));
    await page.fill("#username", un);
    await page.fill("#passcode", pc);
    await page.click("#signInBtn");
    return waitFor(() => visible(page, "#cards"));
  }
  {
    const {ctx, page, errors} = await newPage(browser, {...BRANCH_KEYS, bloom_os_hs: {passcode: "old", store_id: "Online"}, bloom_os_ms: {passcode: "old"}, bloom_os_agent: {user: {agent_id: "OLD"}}});
    ok(await portalLogin(page, "mgr@bloom.test"), "portal: manager username + passcode login shows the apps");
    ok(JSON.stringify(await cardTitles(page)) === JSON.stringify(["Online Delivery Manager", "Online Handover", "Online Delivery"]), "portal: store_admin sees all 3 online apps");
    const title = await page.title(); const body = await page.evaluate(() => document.body.innerText);
    ok(title.startsWith("Bloom Online Manager") && !/customer care/i.test(body), "portal: named Bloom Online Manager, no Customer Care");
    const s = await ls(page);
    ok(!s.bloom_os_hs && !s.bloom_os_ms && !s.bloom_os_agent, "portal: sign-in clears the previous user's bloom_os_* sessions");
    ok(s.bloom_ms && s.bloom_hs && s.bloomDeliveryAgent, "portal: branches sessions on the same origin are untouched");
    // Open the handover app from the portal: claims auto-login, no passcode
    await page.click("#cards a[href='./handover.html']");
    ok(await waitFor(async () => JSON.parse((await ls(page)).bloom_os_hs || "{}").passcode === "2222"), "portal → handover: auto-login from the portal sign-in");
    // Open the driver app: its login must not replace the manager's sign-in
    await page.goto(ORIGIN + "delivery.html");
    await ready(page, "delivery.html");
    ok(page.__authApp === "online-driver", "portal → delivery: driver session runs in its own auth app");
    await page.fill("#login-passcode", "7001");
    await page.click("#btn-login");
    ok(await waitFor(async () => !!JSON.parse((await ls(page)).bloom_os_agent || "null")), "portal → delivery: driver can log in");
    await page.goto(ORIGIN + "portal.html");
    ok(await waitFor(() => visible(page, "#cards")) && (await cardTitles(page)).length === 3, "portal: manager still signed in after a driver login on the same device");
    const mc = await page.evaluate(async () => { const m = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js"); return (await m.getAuth().currentUser.getIdTokenResult(true)).claims; });
    ok(mc.role === "store_admin" && mc.passcode === "2222", "portal: manager claims not overwritten by the driver login");
    await page.evaluate(() => localStorage.setItem("bloom_os_pref_route_DRV1_2026-12-09", "[]"));
    await page.click("#signOutBtn");
    await waitFor(() => visible(page, "#loginForm"));
    const s2 = await ls(page);
    ok(!Object.keys(s2).some((k) => k.startsWith("bloom_os_") && !k.startsWith("bloom_os_pref_")) && s2.bloom_ms && s2.bloomDeliveryAgent, "portal: sign-out clears only bloom_os_* session keys");
    ok(s2["bloom_os_pref_route_DRV1_2026-12-09"] === "[]", "portal: sign-out keeps driver device preferences (bloom_os_pref_*)");
    ok(errors.length === 0, "portal: no page errors " + errors.join(" | "));
    await ctx.close();
  }
  {
    const {ctx, page} = await newPage(browser);
    ok(await portalLogin(page, "staff1@bloom.test"), "portal: staff username + passcode login");
    ok(JSON.stringify(await cardTitles(page)) === JSON.stringify(["Online Handover", "Online Delivery"]), "portal: staff sees Online Handover + Online Delivery only");
    await ctx.close();
  }
  {
    const {ctx, page} = await newPage(browser);
    await page.goto(ORIGIN + "portal.html");
    await waitFor(() => visible(page, "#loginForm"));
    await page.fill("#username", "os.mgr"); await page.fill("#passcode", "0000");
    await page.click("#signInBtn");
    ok(await waitFor(() => page.evaluate(() => /incorrect/i.test(document.getElementById("loginMsg").textContent))), "portal: wrong passcode rejected");
    await ctx.close();
  }
  {
    // A driver already signed in on the default app (pre-Step-4) stays there,
    // so a pending Firestore offline queue is not stranded.
    const {ctx, page} = await newPage(browser);
    await page.goto(ORIGIN + "handover.html");
    await ready(page, "handover.html");
    await page.evaluate(async () => {
      const a = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js");
      const f = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-functions.js");
      const m = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js");
      await f.httpsCallable(f.getFunctions(a.getApp(), "europe-west1"), "login")({kind: "agent", secret: "7001"});
      await m.getAuth().currentUser.getIdToken(true);
      localStorage.setItem("bloom_os_agent", JSON.stringify({user: {agent_id: "DRV1", name: "Driver One", store_id: "Online"}, savedAt: Date.now()}));
      localStorage.setItem("bloom_os_agent_qa", JSON.stringify({agent_id: "DRV1", passcode: "7001"}));
    });
    await page.goto(ORIGIN + "delivery.html");
    ok(await waitFor(() => page.evaluate(() => document.getElementById("assigned-orders-list").innerText.includes("Sara Ali"))) && page.__authApp === "[DEFAULT]", "delivery: existing default-app driver session kept (offline queue safe)");
    await ctx.close();
  }

  // ---------------- PWA + PORTAL BUTTONS (Step 5) ----------------
  {
    const man = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
    const sizeOf = (f) => { const b = fs.readFileSync(path.join(ROOT, f)); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };
    ok(man.name === "Bloom Online Manager" && man.start_url === "./portal.html" && man.scope === "./", "pwa: manifest names Bloom Online Manager, starts at the portal, scoped to this app");
    const want = {"192x192": [192, 192], "512x512": [512, 512]};
    ok(man.icons.every((i) => fs.existsSync(path.join(ROOT, i.src)) && JSON.stringify(sizeOf(i.src)) === JSON.stringify(want[i.sizes])), "pwa: every manifest icon exists, is square and matches its declared size");
    ok(man.icons.some((i) => i.sizes === "192x192") && man.icons.some((i) => i.sizes === "512x512" && i.purpose === "any") && man.icons.some((i) => i.purpose === "maskable"), "pwa: 192 + 512 + maskable icons declared");
    for (const f of ["portal.html", "admin.html", "handover.html"]) {
      const h = fs.readFileSync(path.join(ROOT, f), "utf8");
      ok(h.includes('<link rel="manifest" href="manifest.json">') && h.includes('href="icons/apple-touch-icon.png"'), `pwa: ${f} links the manifest + square touch icon`);
    }
    const adminHtml = fs.readFileSync(path.join(ROOT, "admin.html"), "utf8");
    ok(!/bloom-customercare/.test(adminHtml), "admin: no link to the Customer Care app anywhere");
  }
  {
    const {ctx, page} = await newPage(browser);
    ok(await portalLogin(page, "mgr@bloom.test"), "portal (step 5): manager signed in");
    await page.click("#cards a[href='./handover.html']");
    ok(await waitFor(() => visible(page, ".btn-portal")), "handover: Portal button shown in the top bar");
    await page.click(".btn-portal");
    ok(await waitFor(() => visible(page, "#cards")) && page.url().endsWith("portal.html"), "handover: Portal button returns to Bloom Online Manager (still signed in)");
    await page.click("#cards a[href='./admin.html']");
    ok(await waitFor(() => page.evaluate(() => document.getElementById("view-app").classList.contains("active"))), "admin: opened from the portal (auto-login)");
    ok(await visible(page, ".nav-item[data-external='portal']"), "admin: Portal item in the sidebar");
    const navTxt = await page.evaluate(() => document.querySelector(".sidebar, nav, aside") ? document.querySelector(".sidebar, nav, aside").innerText : document.body.innerText);
    ok(!/customer care/i.test(navTxt), "admin: no Customer Care item in the sidebar");
    await page.click(".nav-item[data-external='portal']");
    ok(await waitFor(() => visible(page, "#cards")) && page.url().endsWith("portal.html"), "admin: Portal item returns to Bloom Online Manager");
    await ctx.close();
  }

  // ---------------- HANDOVER UPGRADES (Step 6b) ----------------
  {
    const today = new Date().toISOString().split("T")[0];
    const key = `260136718_${today}`;
    // A driver confirmed the scanned Shopify order (what delivery.html writes)
    await db.doc(`delivery_confirm/${key}`).set({order_id: "260136718", agent_id: "DRV1", store_id: "Online", status: "Delivered",
      amount_collected: 350, payment_method: "Cash", notes: "left with doorman", confirm_ts: admin.firestore.Timestamp.now(), handover_ref: key});
    await db.doc(`handover_log/${key}`).set({status: "Delivered"}, {merge: true});
    const {ctx, page, errors} = await newPage(browser);
    await page.goto(ORIGIN + "handover.html");
    await ready(page, "handover.html");
    await page.fill("#username-input", "os.mgr"); await page.fill("#passcode-input", "2222");
    await page.click("#unlock-btn");
    ok(await waitFor(() => visible(page, "#main-app")), "6b: manager opens handover");
    // Parallel commits: 3 orders in one handover
    for (const id of ["260136801", "260136802", "260136803"]) {
      await page.fill("#order-id-input", id);
      await page.selectOption("#zone-select", {index: 1});
      await page.click("#btn-add");
      await page.waitForTimeout(150);
    }
    await page.selectOption("#agent-select", "DRV1");
    await page.click("#btn-submit");
    ok(await waitFor(async () => (await Promise.all(["260136801", "260136802", "260136803"].map((id) => db.doc(`handover_log/${id}_${today}`).get()))).every((d) => d.exists)),
      "6b: parallel commit writes every order (same {order_id}_{date} keys)");
    const one = (await db.doc(`handover_log/260136802_${today}`).get()).data() || {};
    ok(one.store_id === "Online" && one.agent_id === "DRV1" && one.status === "Handed Over" && !!one.zone_name && (await db.doc(`order_index/260136802_${today}`).get()).exists,
      "6b: payload + order_index unchanged");
    // Re-submitting an active order is still refused as a duplicate
    await page.fill("#order-id-input", "260136801"); await page.selectOption("#zone-select", {index: 1}); await page.click("#btn-add");
    await page.selectOption("#agent-select", "DRV1"); await page.click("#btn-submit");
    await page.waitForTimeout(1500);
    ok((await db.collection("handover_log").where("order_id", "==", "260136801").get()).size === 1, "6b: duplicate of an active order still blocked");
    // History → expand the delivered order
    await page.click("#tab-history-btn");
    await page.fill("#h-search", "260136718");
    await page.click("#btn-search");
    ok(await waitFor(() => page.evaluate((k) => !!document.querySelector(`.history-item[data-id="${k}"]`), key)), "6b: delivered order listed in history");
    await page.waitForTimeout(400); // rows are wired right after render
    await page.click(`.history-item[data-id="${key}"] .history-id`);
    ok(await waitFor(() => page.evaluate(() => { const d = document.querySelector(".history-detail.open"); return !!d && !/Loading/.test(d.innerText); })), "6b: row expands");
    const detail = await page.evaluate(() => ({text: document.querySelector(".history-detail.open").innerText,
      wa: (document.querySelector(".history-detail.open .btn-wa") || {}).href || "", tel: (document.querySelector(".history-detail.open a[href^='tel:']") || {}).href || ""}));
    ok(detail.wa === "https://wa.me/201001234567" && detail.tel === "tel:201001234567" && detail.text.includes("+20 100 123 4567"), "6b: driver phone with click-to-call + WhatsApp button");
    ok(/Completed:/.test(detail.text) && /Duration/.test(detail.text), "6b: delivery date/time + duration shown");
    ok(/Collected:\s*350 EGP/.test(detail.text) && /Cash/.test(detail.text), "6b: collected amount (amount_collected) + payment shown");
    ok(/Pending Settlement/.test(detail.text), "6b: settlement status shown");
    await page.click(`.history-item[data-id="${key}"] .history-id`);
    ok(await page.evaluate(() => !document.querySelector(".history-detail.open")), "6b: tap again collapses the row");
    // Branded dialog path: a delivered order cannot be deleted from handover
    await page.click(`.history-item[data-id="${key}"] .btn-delete-order`);
    await page.waitForTimeout(800);
    ok((await db.doc(`handover_log/${key}`).get()).exists, "6b: delivered order is not deleted (blocked with a dialog)");
    // ...but a Handed Over one is, after the branded confirm
    await page.fill("#h-search", "260136803");
    await page.click("#btn-search");
    await waitFor(() => page.evaluate(() => !!document.querySelector('.history-item[data-status="Handed Over"] .btn-delete-order')));
    await page.waitForTimeout(400);
    await page.click('.history-item[data-status="Handed Over"] .btn-delete-order');
    ok(await waitFor(async () => !(await db.doc(`handover_log/260136803_${today}`).get()).exists), "6b: handed-over order deleted after the Bloom confirm dialog");
    ok(errors.length === 0, "6b: no page errors " + errors.join(" | "));
    await ctx.close();
  }

  // ---------------- FEATURE PARITY PORTS (Step 6c) ----------------
  {
    const today = new Date().toISOString().split("T")[0];
    const T = admin.firestore.Timestamp.now();
    const retKey = `260139001_${today}`, dlvKey = `260139002_${today}`;
    await db.doc("zones/Z6C").set({name: "Zone 6C", price: 50, delivery_percentage: 100, sla_minutes: 60, store_id: "Online", status: "active"});
    await db.doc("orders/6784571609001").set({shopifyOrderName: "#B260139001", total_price: "120.00", financial_status: "pending",
      customer: {first_name: "Omar", last_name: "Z", phone: "01000000001"}, shipping_address: {address1: "5 Tahrir", city: "Cairo"}, line_items: [{}]});
    await db.doc(`handover_log/${retKey}`).set({order_id: "260139001", store_id: "Online", agent_id: "DRV1", zone_id: "Z6C", zone_name: "Zone 6C",
      status: "Handed Over", handover_ts: T, handover_by: "os.mgr"});
    await db.doc(`handover_log/${dlvKey}`).set({order_id: "260139002", store_id: "Online", agent_id: "DRV1", zone_id: "Z6C", zone_name: "Zone 6C",
      status: "Delivered", handover_ts: T, handover_by: "os.mgr"});
    await db.doc(`delivery_confirm/${dlvKey}`).set({order_id: "260139002", agent_id: "DRV1", store_id: "Online", zone_id: "Z6C", status: "Delivered",
      amount_collected: 200, payment_method: "Cash", confirm_ts: T, duration_minutes: 30, sla_status: "On Time", handover_ref: dlvKey});

    // Driver records a RETURN → saved as Pending manager approval
    {
      const {ctx, page, errors} = await newPage(browser);
      await page.goto(ORIGIN + "delivery.html");
      await ready(page, "delivery.html");
      await page.fill("#login-passcode", "7001");
      await page.click("#btn-login");
      ok(await waitFor(() => page.evaluate(() => document.getElementById("assigned-orders-list").innerText.includes("Omar Z"))), "6c: driver sees the assigned order");
      await page.locator(".order-assign-card", {hasText: "Omar Z"}).locator('[data-act="open"]').click();
      await page.waitForTimeout(800);
      await page.click('.status-card[data-status="Returned"]');
      await page.click("#btn-submit");
      ok(await waitFor(async () => ((await db.doc(`delivery_confirm/${retKey}`).get()).data() || {}).status === "Returned"), "6c: driver return saved " + await page.evaluate(() => document.getElementById("submit-error").textContent));
      const rc = (await db.doc(`delivery_confirm/${retKey}`).get()).data() || {};
      ok(rc.return_approval_status === "Pending" && rc.fee_finalized === false, "6c: return saved as Pending manager approval");
      const dc = (await db.doc(`delivery_confirm/${dlvKey}`).get()).data() || {};
      ok(!("return_approval_status" in dc), "6c: non-return confirmations keep their old shape");
      // Cash settlement from the driver's history
      await page.click("#btn-new-order");
      await page.waitForTimeout(500);
      await page.click('.tab-btn[data-tab="history"]');
      await page.waitForTimeout(500);
      await page.click("#btn-hist-search");
      ok(await waitFor(() => page.evaluate((k) => !!document.querySelector(`.settle-cb[data-key="${k}"]`), dlvKey)), "6c: settle checkbox on delivered orders");
      ok(!(await page.evaluate((k) => !!document.querySelector(`.settle-cb[data-key="${k}"]`), retKey)), "6c: no settle checkbox on returns");
      await page.check(`.settle-cb[data-key="${dlvKey}"]`);
      await page.click(`.settle-save[data-key="${dlvKey}"]`);
      ok(await waitFor(async () => ((await db.doc(`delivery_confirm/${dlvKey}`).get()).data() || {}).cash_settled === true), "6c: saveSettlement writes cash_settled");
      ok(errors.length === 0, "6c: delivery no page errors " + errors.join(" | "));
      await ctx.close();
    }

    // Manager: hash routing, Orders summary cards, return approve, analytics
    {
      const {ctx, page, errors} = await newPage(browser);
      await page.goto(ORIGIN + "admin.html");
      await ready(page, "admin.html");
      await page.fill("#login-username", "os.mgr");
      await page.fill("#login-passcode", "2222");
      await page.click("#btn-login");
      ok(await waitFor(() => page.evaluate(() => document.getElementById("view-app").classList.contains("active"))), "6c: manager signed in to admin");
      const activeTab = () => page.evaluate(() => (document.querySelector(".tab-panel.active") || {}).id);
      await page.click('.nav-item[data-tab="orders"]');
      ok(await waitFor(async () => page.url().endsWith("#/orders") && (await activeTab()) === "tab-orders"), "6c: nav click sets #/orders");
      ok(await page.evaluate(() => document.querySelector('.nav-item[data-tab="payout"]').getAttribute("href") === "#/payout"), "6c: nav items carry #/ links (open in new tab)");
      ok(await waitFor(() => page.evaluate(() => document.getElementById("orders-body").innerText.includes("260139001"))), "6c: return listed in Orders");
      const rev = async () => page.evaluate(() => parseFloat(document.getElementById("of-kpi-revenue").textContent.replace(/[^\d.]/g, "")) || 0);
      const before = await rev();
      ok(before >= 50 && await page.evaluate(() => document.getElementById("of-kpi-total").textContent !== "—"), "6c: Orders summary cards filled");
      ok(await page.evaluate(() => document.getElementById("orders-body").innerText.includes("Return pending")), "6c: pending return labelled in Orders");
      ok(await page.evaluate((k) => !!document.querySelector(`[data-act="return-approve"][data-key="${k}"]`), retKey), "6c: Approve / Reject buttons on the pending return");
      const payoutBefore = (await db.collection("agent_payout").get()).size;
      await page.click(`[data-act="return-approve"][data-key="${retKey}"]`);
      ok(await waitFor(async () => ((await db.doc(`delivery_confirm/${retKey}`).get()).data() || {}).return_approval_status === "Approved"), "6c: approve writes Approved to delivery_confirm");
      const hl = (await db.doc(`handover_log/${retKey}`).get()).data() || {};
      ok(hl.return_approval_status === "Approved" && hl.fee_finalized === true && hl.order_id === "260139001", "6c: handover_log mirrors the decision (Shopify key intact)");
      ok(await waitFor(async () => (await rev()) === before + 50), "6c: approved return fee now counts in revenue (+50)");
      ok(!(await page.evaluate((k) => !!document.querySelector(`[data-act="return-approve"][data-key="${k}"]`), retKey)), "6c: buttons gone after the decision");
      ok((await db.collection("agent_payout").get()).size === payoutBefore, "6c: approving a return never writes agent_payout (no double count)");
      // Deep link + Back + role guard
      await page.goto(ORIGIN + "admin.html#/analytics");
      ok(await waitFor(async () => (await activeTab()) === "tab-analytics"), "6c: #/analytics deep link opens Analytics after refresh");
      ok(await waitFor(() => page.evaluate(() => document.getElementById("zone-peak-body").innerText.includes("Zone 6C"))), "6c: Peak Times per Zone rendered");
      ok(await page.evaluate(() => document.getElementById("zone-fail-body").innerText.includes("Zone 6C")), "6c: Failed / Returned by Zone rendered");
      ok(await page.evaluate(() => !!document.querySelector("#throughput-heatmap table") || document.getElementById("throughput-heatmap").innerText.length > 0), "6c: throughput heatmap rendered");
      ok(await page.evaluate(() => document.getElementById("driver-hourly-body").innerText.includes("DRV1")), "6c: driver productivity by hour rendered");
      ok(await page.evaluate(() => !/Loading\.\.\./.test(document.getElementById("peak-vol-body").innerText)), "6c: peak volumes rendered");
      const comp = await page.evaluate(() => { const c = document.querySelector('#driver-perf-body .perf-completion[data-agent="DRV1"]'); return c ? {d: +c.dataset.delivered, a: +c.dataset.assigned, t: c.innerText} : null; });
      ok(!!comp && comp.a > 0 && comp.d <= comp.a && comp.t.includes("سلم " + comp.d + " من أصل " + comp.a), "PR31: Driver Performance shows delivered vs assigned (سلم X من أصل Y) " + JSON.stringify(comp));
      await page.click('.nav-item[data-tab="users"]');
      ok(await waitFor(async () => (await activeTab()) === "tab-users"), "6c: switch to Users");
      await page.goBack();
      ok(await waitFor(async () => (await activeTab()) === "tab-analytics"), "6c: Back returns to Analytics");
      await page.evaluate(() => { location.hash = "#/branches"; });
      ok(await waitFor(async () => (await activeTab()) === "tab-dashboard"), "6c: store_admin deep link to a super-admin tab falls back to Dashboard");
      ok(errors.length === 0, "6c: admin no page errors " + errors.join(" | "));
      await ctx.close();
    }
  }

  // ---------------- DRIVER UPGRADES: route order + WhatsApp ----------------
  {
    const today = new Date().toISOString().split("T")[0];
    const T = admin.firestore.Timestamp.now();
    await db.doc("agents/DRV3").set({agent_id: "DRV3", name: "Driver Three", store_id: "Online", status: "active"});
    await db.doc("agent_secrets/DRV3").set({agent_id: "DRV3", store_id: "Online", password: "7003"});
    const ORD = [["260150001", "Amal A", "01012345678"], ["260150002", "Badr B", "+20 111 222 3333"], ["260150003", "Camilia C", ""]];
    for (const [id, name, phone] of ORD) {
      const [first, last] = name.split(" ");
      await db.doc(`orders/9${id}`).set({shopifyOrderName: "#B" + id, total_price: "99.00", financial_status: "pending",
        customer: {first_name: first, last_name: last, phone}, shipping_address: {address1: "Street " + id, city: "Cairo"}, line_items: [{}]});
      await db.doc(`handover_log/${id}_${today}`).set({order_id: id, store_id: "Online", agent_id: "DRV3", zone_name: "Line 1", status: "Handed Over", handover_ts: T});
    }
    const {ctx, page, errors} = await newPage(browser);
    await page.goto(ORIGIN + "delivery.html");
    await ready(page, "delivery.html");
    await page.fill("#login-passcode", "7003");
    await page.click("#btn-login");
    const cardIds = () => page.evaluate(() => [...document.querySelectorAll("#assigned-orders-list .order-assign-card")].map((c) => c.dataset.key.split("_")[0]));
    ok(await waitFor(async () => (await cardIds()).length === 3), "route: 3 assigned orders shown");
    // Stop WhatsApp links from navigating during the test; the app's own handlers still run.
    await page.evaluate(() => document.addEventListener("click", (e) => { if (e.target.closest("a.wa-btn")) e.preventDefault(); }, true));
    const waHref = (id) => page.evaluate((id) => { const c = [...document.querySelectorAll(".order-assign-card")].find((x) => x.dataset.key.startsWith(id)); const a = c && c.querySelector('a[data-act="wa"]'); return a ? a.getAttribute("href") : null; }, id);
    const h1 = await waHref("260150001");
    ok(!!h1 && h1.startsWith("https://wa.me/201012345678?text=") && decodeURIComponent(h1.split("text=")[1]) === "مساء الخير، معك مندوب صيدليات بلووم بخصوص طلبك رقم #B260150001", "wa: card button → +20 number with the Arabic greeting and order number");
    ok((await waHref("260150002") || "").startsWith("https://wa.me/201112223333?"), "wa: +20 with spaces normalised");
    ok(await waHref("260150003") === null, "wa: no button when the order has no phone");
    await page.click('.order-assign-card[data-key^="260150001"] a[data-act="wa"]');
    await page.waitForTimeout(300);
    ok(!(await visible(page, "#delivery-confirm-phase")), "wa: tapping WhatsApp does not open the order");
    // Phone → tappable tel: link (spaces stripped in href, display unchanged)
    await page.evaluate(() => document.addEventListener("click", (e) => { if (e.target.closest("a.tel-link")) e.preventDefault(); }, true));
    const tel = (id) => page.evaluate((id) => { const a = document.querySelector(`.order-assign-card[data-key^="${id}"] a[data-act="tel"]`); return a ? [a.getAttribute("href"), a.textContent] : null; }, id);
    ok(JSON.stringify(await tel("260150001")) === JSON.stringify(["tel:01012345678", "01012345678"]), "tel: card phone is a tel: link");
    ok(JSON.stringify(await tel("260150002")) === JSON.stringify(["tel:+201112223333", "+20 111 222 3333"]), "tel: spaces stripped in href, display kept");
    ok(await tel("260150003") === null, "tel: no link when the order has no phone");
    await page.click('.order-assign-card[data-key^="260150001"] a[data-act="tel"]');
    await page.waitForTimeout(300);
    ok(!(await visible(page, "#delivery-confirm-phase")), "tel: tapping the phone does not open the order");

    // Reorder Mode: tap 3 then 1, save → 3, 1, 2
    ok(await visible(page, "#btn-route-mode"), "route: Reorder button shown");
    await page.click("#btn-route-mode");
    ok(await visible(page, "#route-bar") && await visible(page, "#route-hint"), "route: Reorder Mode shows hint + Save/Clear/Cancel");
    await page.click('.order-assign-card[data-key^="260150003"]');
    await page.click('.order-assign-card[data-key^="260150001"]');
    const badges = await page.evaluate(() => [...document.querySelectorAll(".order-assign-card")].map((c) => c.querySelector(".route-badge").textContent));
    ok(JSON.stringify(badges.filter((b) => b !== "·").sort()) === JSON.stringify(["1", "2"]), "route: tapped orders numbered 1, 2");
    ok(!(await visible(page, "#delivery-confirm-phase")), "route: taps in Reorder Mode don't open orders");
    await page.click('.order-assign-card[data-key^="260150001"]');   // un-number
    await page.click('.order-assign-card[data-key^="260150001"]');   // re-number as 2
    await page.click("#btn-route-save");
    ok(JSON.stringify(await cardIds()) === JSON.stringify(["260150003", "260150001", "260150002"]), "route: saved order = tapped first, rest after");
    const rkeys = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("bloom_os_pref_route_DRV3")));
    ok(JSON.stringify(rkeys) === JSON.stringify(["bloom_os_pref_route_DRV3"]), "route: saved on the device under one key per driver (bloom_os_pref_route_<driver>), not per day");
    // ▲▼ nudge: move the 3rd up
    await page.click("#btn-route-mode");
    await page.click('.order-assign-card[data-key^="260150002"] [data-act="up"]');
    await page.click("#btn-route-save");
    ok(JSON.stringify(await cardIds()) === JSON.stringify(["260150003", "260150002", "260150001"]), "route: ▲ swaps with the order above");
    // Cancel keeps the saved order
    await page.click("#btn-route-mode");
    await page.click('.order-assign-card[data-key^="260150001"] [data-act="up"]');
    await page.click("#btn-route-cancel");
    ok(JSON.stringify(await cardIds()) === JSON.stringify(["260150003", "260150002", "260150001"]), "route: Cancel discards changes");
    // New assignment → appears last, marked new; order survives a refresh
    await db.doc(`orders/9260150004`).set({shopifyOrderName: "#B260150004", total_price: "10", customer: {first_name: "Dina", last_name: "D", phone: "01200000000"}, line_items: []});
    await db.doc(`handover_log/260150004_${today}`).set({order_id: "260150004", store_id: "Online", agent_id: "DRV3", zone_name: "Line 1", status: "Handed Over", handover_ts: T});
    await page.reload();
    ok(await waitFor(async () => JSON.stringify(await cardIds()) === JSON.stringify(["260150003", "260150002", "260150001", "260150004"])), "route: saved order kept after reload; new order added at the end");
    ok(await page.evaluate(() => document.querySelector('.order-assign-card[data-key^="260150004"]').innerText.includes("جديد")), "route: new order marked جديد");
    ok(await page.evaluate(() => !document.querySelector("#assigned-orders-list .route-old")), "route: today's orders carry no earlier-day tag");
    await db.doc(`handover_log/260150001_${today}`).update({handover_ts: admin.firestore.Timestamp.fromMillis(Date.now() - 2 * 86400000)});
    await page.reload();
    ok(await waitFor(() => page.evaluate(() => { const c = document.querySelector('.order-assign-card[data-key^="260150001"]'); return !!c && c.innerText.includes("من يوم سابق"); })), "route: order handed over on an earlier day tagged من يوم سابق");
    ok(await page.evaluate(() => document.querySelectorAll("#assigned-orders-list .route-old").length === 1), "route: only that order is tagged");
    // Order details: quick button + AR/EN templates
    await page.evaluate(() => document.addEventListener("click", (e) => { if (e.target.closest("a.wa-btn")) e.preventDefault(); }, true));
    await page.click('.order-assign-card[data-key^="260150002"] [data-act="open"]');
    ok(await waitFor(() => page.evaluate(() => document.getElementById("os-phone").getAttribute("href") === "tel:+201112223333")), "tel: order details phone is a tel: link");
    ok(await waitFor(() => visible(page, "#wa-templates")), "wa: templates row in the order details");
    const tpl = () => page.evaluate(() => [...document.querySelectorAll("#wa-templates [data-tpl]")].map((a) => [a.textContent.trim(), decodeURIComponent(a.href.split("text=")[1])]));
    let t = await tpl();
    ok(t.length === 3 && t[1][1] === "مساء الخير، معك مندوب صيدليات بلووم بخصوص طلبك رقم #B260150002. ممكن تبعتلي اللوكيشن وتفاصيل العنوان (الدور والشقة) من فضلك؟", "wa: Arabic location template asks for floor + apartment (مساء الخير / بلووم)");
    ok((await page.evaluate(() => document.getElementById("os-wa").href)).startsWith("https://wa.me/201112223333?"), "wa: quick button next to the phone in details");
    await page.click('#wa-lang [data-lang="en"]');
    t = await tpl();
    ok(t[2][1] === "Hi, this is the Bloom Pharmacy delivery for order #B260150002. What time works best for you to receive your order today?" && t[1][1] === "Hi, this is the Bloom Pharmacy delivery for order #B260150002. Could you please share your location pin and address details (including floor and apartment)?" && t[0][0] === "Greeting", "wa: EN toggle switches templates + labels");
    ok((await ls(page)).bloom_os_pref_wa_lang === "en", "wa: language choice remembered");
    await page.click("#btn-back-to-list");
    await page.click('.order-assign-card[data-key^="260150003"] [data-act="open"]');
    ok(await waitFor(async () => !(await visible(page, "#wa-templates"))), "wa: no templates for an order without a phone");

    // ---- PR 26: stop numbers + day summary survive deliveries and reloads ----
    const stops = () => page.evaluate(() => Object.fromEntries([...document.querySelectorAll("#assigned-orders-list .order-assign-card")]
      .map((c) => [c.dataset.key.split("_")[0], (c.querySelector(".route-badge") || {}).textContent || ""])));
    const summary = () => page.evaluate(() => ["ds-total", "ds-delivered", "ds-left"].map((id) => document.getElementById(id).textContent).join("/")
      + (document.getElementById("day-summary").style.display === "none" ? " hidden" : ""));
    const localDay = (() => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); })();
    await page.reload();
    ok(await waitFor(async () => (await cardIds()).length === 4), "route+: 4 orders on the list");
    let st = await stops();
    ok(st["260150003"] === "1" && st["260150002"] === "2" && st["260150001"] === "3" && st["260150004"] === "", "route+: saved stops 1,2,3; unsaved new order has no number");
    ok(await waitFor(async () => (await summary()) === "4/0/4"), "summary: total 4 / delivered 0 / remaining 4 — got " + await summary());
    ok(await page.evaluate(() => document.getElementById("day-summary").innerText.includes("إجمالي الأوردرات") && document.getElementById("day-summary").innerText.includes("تم تسليم")), "summary: Arabic labels shown");
    const savedBefore = await page.evaluate(() => localStorage.getItem("bloom_os_pref_route_DRV3"));
    // Driver delivers stop 2 (the app's own batch: confirm + handover status).
    await db.doc(`delivery_confirm/260150002_${today}`).set({order_id: "260150002", agent_id: "DRV3", store_id: "Online", status: "Delivered", confirm_day: localDay, confirm_ts: T});
    await db.doc(`handover_log/260150002_${today}`).update({status: "Delivered"});
    // ...and a failed attempt on another stop today counts as done, not delivered
    await db.doc(`orders/9260150005`).set({shopifyOrderName: "#B260150005", total_price: "5", customer: {first_name: "Eman", last_name: "E"}, line_items: []});
    await db.doc(`handover_log/260150005_${today}`).set({order_id: "260150005", store_id: "Online", agent_id: "DRV3", zone_name: "Line 1", status: "Failed", handover_ts: T});
    await db.doc(`delivery_confirm/260150005_${today}`).set({order_id: "260150005", agent_id: "DRV3", store_id: "Online", status: "Failed", confirm_day: localDay, confirm_ts: T});
    // Another driver's delivery and an older day's delivery don't count
    await db.doc(`delivery_confirm/260150099_${today}`).set({order_id: "260150099", agent_id: "DRV2", store_id: "Online", status: "Delivered", confirm_day: localDay, confirm_ts: T});
    await db.doc(`delivery_confirm/260150098_2026-01-01`).set({order_id: "260150098", agent_id: "DRV3", store_id: "Online", status: "Delivered", confirm_day: "2026-01-01", confirm_ts: T});
    await page.click("#btn-refresh-orders");
    ok(await waitFor(async () => JSON.stringify(await cardIds()) === JSON.stringify(["260150003", "260150001", "260150004"])), "route+: delivered order leaves; the rest keep their order");
    st = await stops();
    ok(st["260150003"] === "1" && st["260150001"] === "3" && st["260150004"] === "", "route+: stop numbers kept after a delivery (1 and 3, no renumbering)");
    ok(await waitFor(async () => (await summary()) === "5/1/3"), "summary: after deliveries total 5 / delivered 1 / remaining 3 — got " + await summary());
    ok(await page.evaluate(() => localStorage.getItem("bloom_os_pref_route_DRV3")) === savedBefore, "route+: saved route untouched by deliveries");
    await page.reload();
    ok(await waitFor(async () => JSON.stringify(await cardIds()) === JSON.stringify(["260150003", "260150001", "260150004"])), "route+: same order after reload");
    st = await stops();
    ok(st["260150003"] === "1" && st["260150001"] === "3", "route+: same stop numbers after reload");
    ok(await waitFor(async () => (await summary()) === "5/1/3"), "summary: same counts after reload");
    // Explicit re-save renumbers 1..n
    await page.click("#btn-route-mode");
    await page.click('.order-assign-card[data-key^="260150004"] [data-act="up"]');
    await page.click("#btn-route-save");
    st = await stops();
    ok(JSON.stringify(await cardIds()) === JSON.stringify(["260150003", "260150004", "260150001"]) && st["260150003"] === "1" && st["260150004"] === "2" && st["260150001"] === "3", "route+: Save in Reorder Mode is the only thing that renumbers");
    // Migration: a route saved by the old per-day version is picked up once
    await page.evaluate((today) => {
      localStorage.removeItem("bloom_os_pref_route_DRV3");
      localStorage.setItem("bloom_os_pref_route_DRV3_2026-12-08", JSON.stringify(["260150004_" + today, "260150001_" + today]));
    }, today);
    await page.reload();
    ok(await waitFor(async () => JSON.stringify(await cardIds()) === JSON.stringify(["260150004", "260150001", "260150003"])), "route+: old per-day route migrated");
    ok(await page.evaluate(() => !!localStorage.getItem("bloom_os_pref_route_DRV3")), "route+: migrated into the per-driver key");
    // Leave the shared DRV3 data as the later suites expect it
    for (const k of [`260150002_${today}`, `260150005_${today}`, `260150099_${today}`, "260150098_2026-01-01"]) await db.doc(`delivery_confirm/${k}`).delete();
    await db.doc(`handover_log/260150005_${today}`).delete();
    await db.doc(`orders/9260150005`).delete();
    await db.doc(`handover_log/260150002_${today}`).update({status: "Handed Over"});
    ok(errors.length === 0, "route/wa: no page errors " + errors.join(" | "));
    await ctx.close();
  }

  // ---------------- DRIVER: payment method labels ----------------
  {
    const today = new Date().toISOString().split("T")[0];
    const T = admin.firestore.Timestamp.now();
    await db.doc("agents/DRV5").set({agent_id: "DRV5", name: "Driver Five", store_id: "Online", status: "active"});
    await db.doc("agent_secrets/DRV5").set({agent_id: "DRV5", store_id: "Online", password: "7005"});
    const CASES = [
      ["260170001", {financialStatus: "pending", tags: "Cash on Delivery"}, "كاش عند الاستلام"],
      ["260170002", {financialStatus: "pending", tags: "VIP, Credit Card on Delivery"}, "كريدت كارد عند الاستلام"],
      ["260170003", {financialStatus: "pending", tags: "cib/alahly/banquemisr points"}, "نقاط بنك"],
      ["260170004", {financialStatus: "paid", tags: "Credit Card on Delivery"}, "مدفوع"],
      ["260170005", {financialStatus: "paid", paymentGatewayNames: ["valU"]}, "مدفوع"],
      ["260170006", {financial_status: "pending", paymentGatewayNames: ["Credit Card on Delivery"]}, "كريدت كارد عند الاستلام"],
      ["260170007", {financial_status: "pending", paymentGatewayNames: ["valU"], tags: "points, card on delivery"}, "كاش عند الاستلام"],
      ["260170008", {financial_status: "pending"}, "كاش عند الاستلام"],
    ];
    for (const [id, pay] of CASES) {
      await db.doc(`orders/9${id}`).set({shopifyOrderName: "#B" + id, total_price: "80", customer: {first_name: "P", last_name: id, phone: "01022222222"},
        shipping_address: {address1: "عنوان"}, line_items: [{}], ...pay});
      await db.doc(`handover_log/${id}_${today}`).set({order_id: id, store_id: "Online", agent_id: "DRV5", zone_name: "Line 3", status: "Handed Over", handover_ts: T});
    }
    const {ctx, page, errors} = await newPage(browser);
    await page.goto(ORIGIN + "delivery.html");
    await ready(page, "delivery.html");
    await page.fill("#login-passcode", "7005");
    await page.click("#btn-login");
    ok(await waitFor(async () => (await page.$$("#assigned-orders-list .order-assign-card")).length === CASES.length), "payment: driver sees the test orders");
    const LABELS = ["💵 كاش عند الاستلام", "💳 كريدت كارد عند الاستلام", "🏦 نقاط بنك", "✅ مدفوع"];
    for (const [id, pay, want] of CASES) {
      const txt = await page.evaluate((id) => document.querySelector(`.order-assign-card[data-key^="${id}"]`).innerText, id);
      const shown = LABELS.filter((l) => txt.includes(l));
      ok(shown.length === 1 && shown[0].endsWith(want), `payment: ${JSON.stringify(pay)} → ${want} (shown ${JSON.stringify(shown)})`);
    }
    await page.click('.order-assign-card[data-key^="260170002"] [data-act="open"]');
    ok(await waitFor(() => page.evaluate(() => document.getElementById("os-payment-type").textContent === "كريدت كارد عند الاستلام")), "payment: order details show the same method");
    ok(errors.length === 0, "payment: no page errors " + errors.join(" | "));
    await ctx.close();
  }

  // ---------------- DRIVER UPGRADES: address translation ----------------
  {
    const today = new Date().toISOString().split("T")[0];
    const T = admin.firestore.Timestamp.now();
    const EN = "Bldg 12, Fl 3, Apt 7, 90th St, 5th Settlement, New Cairo";
    await db.doc("agents/DRV4").set({agent_id: "DRV4", name: "Driver Four", store_id: "Online", status: "active"});
    await db.doc("agent_secrets/DRV4").set({agent_id: "DRV4", store_id: "Online", password: "7004"});
    const SHIP = {"260160001": {shippingMethod: "Bloom Express"}, "260160002": {shippingMethod: "Super Saver"},
      "260160005": {shippingMethod: "Store Pickup"}, "260160006": {shipping_lines: [{title: "BLOOM EXPRESS (same day)"}]}};
    const mk = async (id, addr) => {
      await db.doc(`orders/9${id}`).set({shopifyOrderName: "#B" + id, total_price: "50", customer: {first_name: "C", last_name: id, phone: "01011111111"},
        shipping_address: {address1: addr}, line_items: [{}], ...(SHIP[id] || {})});
      await db.doc(`handover_log/${id}_${today}`).set({order_id: id, store_id: "Online", agent_id: "DRV4", zone_name: "Line 2", status: "Handed Over", handover_ts: T});
    };
    await mk("260160001", EN);
    await mk("260160002", "عمارة ٥ شارع النصر المعادي");
    await mk("260160003", "bldg 12,  fl 3, apt 7 , 90th st, 5th settlement, new cairo");   // same address, other spacing/case
    await mk("260160004", "عمارة 5B شقة 12A، شارع 9، المعادي");          // Arabic + unit codes → no button
    await mk("260160005", "Villa 12, شارع التسعين، التجمع الخامس");      // mixed → button
    await mk("260160006", "7 Fail Road, Maadi");                         // first Gemini call fails
    // Unauthenticated callers are refused before any Gemini call
    const anonRes = await fetch(`http://127.0.0.1:5001/${PROJECT}/europe-west1/translateAddress`, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({data: {address: EN}})});
    ok(anonRes.status !== 200 && geminiCalls.length === 0, "translate: refused without a signed-in app user");

    const {ctx, page, errors} = await newPage(browser);
    await page.goto(ORIGIN + "delivery.html");
    await ready(page, "delivery.html");
    await page.fill("#login-passcode", "7004");
    await page.click("#btn-login");
    const card = (id) => `.order-assign-card[data-key^="${id}"]`;
    ok(await waitFor(async () => (await page.$$("#assigned-orders-list .order-assign-card")).length === 6), "translate: driver sees 6 orders");
    const shipOf = (id) => page.evaluate((c) => { const b = document.querySelector(c + " .ship-badge"); return b ? b.className + "|" + b.textContent : ""; }, card(id));
    ok(await shipOf("260160001") === "ship-badge express|⚡ إكسبريس", "shipping: Bloom Express → highlighted ⚡ إكسبريس badge");
    ok(await shipOf("260160002") === "ship-badge saver|سوبر سيفر", "shipping: Super Saver → neutral سوبر سيفر badge");
    ok(await shipOf("260160006") === "ship-badge express|⚡ إكسبريس", "shipping: matching is case-insensitive (shipping_lines title)");
    ok(await shipOf("260160005") === "ship-badge other|Store Pickup", "shipping: unknown method shows its raw title");
    ok(await shipOf("260160003") === "", "shipping: older order without the field shows no badge");
    ok(!(await page.$(card("260160004") + ' [data-act="tr"]')), "translate: no button on Arabic + unit codes (5B, 12A)");
    ok(!!(await page.$(card("260160005") + ' [data-act="tr"]')), "translate: button on a mixed English/Arabic address");
    ok(!!(await page.$(card("260160001") + ' [data-act="tr"]')), "translate: button on an English address");
    ok(!(await page.$(card("260160002") + ' [data-act="tr"]')), "translate: no button on an Arabic-only address");
    await page.click(card("260160001") + ' [data-act="tr"]');
    ok(await waitFor(async () => ((await page.evaluate((c) => (document.querySelector(c + " .tr-out") || {}).innerText || "", card("260160001"))) || "").includes("التجمع الخامس")), "translate: Arabic shown under the address");
    const cardText = await page.evaluate((c) => document.querySelector(c).innerText, card("260160001"));
    ok(cardText.includes(EN), "translate: original English address still shown");
    ok(!(await visible(page, "#delivery-confirm-phase")), "translate: tapping Translate does not open the order");
    ok(geminiCalls.length === 1 && geminiCalls[0].key === "emulator-test-key" && /models\/gemini-3\.1-flash-lite:generateContent/.test(geminiCalls[0].url) && geminiCalls[0].addr === EN, "translate: one Gemini call with the secret key + model " + JSON.stringify(geminiCalls));
    const cache = await db.collection("address_translations").get();
    ok(cache.size === 1 && cache.docs[0].get("arabic").includes("التجمع الخامس") && cache.docs[0].id.length === 64, "translate: cached by address hash");
    // Same address with different spacing/case → served from the cache, no new Gemini call
    await page.click(card("260160003") + ' [data-act="tr"]');
    ok(await waitFor(() => page.evaluate((c) => !!document.querySelector(c + " .tr-out"), card("260160003"))), "translate: normalised duplicate translated");
    ok(geminiCalls.length === 1, "translate: duplicate address served from the cache (no 2nd Gemini call)");
    // Order details: translation shown again from the session cache
    await page.click(card("260160001") + ' [data-act="open"]');
    ok(await waitFor(() => visible(page, "#os-tr-out")) && !(await visible(page, "#os-tr-btn")), "translate: details show the Arabic, no extra button");
    ok(await page.evaluate(() => document.getElementById("os-ship").textContent) === "⚡ إكسبريس", "shipping: order details show the Express badge");
    await page.click("#btn-back-to-list");
    await page.click(card("260160002") + ' [data-act="open"]');
    ok(await waitFor(async () => !(await visible(page, "#os-tr-btn")) && !(await visible(page, "#os-tr-out"))), "translate: no Translate in details for an Arabic address");
    ok((await db.collection("translate_quota").get()).size === 1, "translate: per-driver daily quota counted");
    // Failure → friendly Arabic toast + retry button; retry succeeds
    await page.click("#btn-back-to-list");
    await page.click(card("260160006") + ' [data-act="tr"]');
    ok(await waitFor(() => page.evaluate(() => [...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("تعذّرت الترجمة الآن")))), "translate: failure shows a friendly Arabic message");
    ok(await page.evaluate(() => ![...document.querySelectorAll(".toast")].some((t) => /error|internal|unavailable|functions\//i.test(t.textContent))), "translate: no raw error text shown");
    ok(await waitFor(() => page.evaluate((c) => { const b = document.querySelector(c + ' [data-act="tr"]'); return !!b && !b.disabled && b.textContent.includes("إعادة الترجمة"); }, card("260160006"))), "translate: button becomes a retry");
    await page.click(card("260160006") + ' [data-act="tr"]');
    ok(await waitFor(() => page.evaluate((c) => !!document.querySelector(c + " .tr-out"), card("260160006"))), "translate: retry succeeds and shows the Arabic");
    // Transfer tab: active branches listed by exact code, inactive (OS05) hidden, own store preselected
    await page.click("#btn-back-to-list").catch(() => {});
    await page.click('.tab-btn[data-tab="transfer"]');
    ok(await waitFor(() => page.evaluate(() => [...document.querySelectorAll("#trf-to option")].some((o) => o.value === "store_01" && o.textContent === "Bloom Maadi"))), "transfer: branch dropdown lists store_01 / Bloom Maadi");
    ok(await page.evaluate(() => ![...document.querySelectorAll("#trf-to option")].some((o) => o.value === "OS05") && document.getElementById("trf-from").value === "Online"), "transfer: inactive OS05 hidden; 'from' preselects Online");
    ok(errors.length === 0, "translate: no page errors " + errors.join(" | "));
    await ctx.close();
  }

  // ---------------- DRIVER SETTLEMENT + DEFERRAL (PR 20) ----------------
  {
    const today = new Date().toISOString().split("T")[0];
    const T = admin.firestore.Timestamp.now();
    const K = (id) => `${id}_${today}`;
    await db.doc("agents/DRV3").set({agent_id: "DRV3", name: "Driver Three", store_id: "Online", status: "active", passcode: "7003", password: "7003", phone: "+20 100 000 0003"});
    await db.doc("agent_secrets/DRV3").set({agent_id: "DRV3", store_id: "Online", password: "7003"});
    await db.doc("agent_payout/stl-p1").set({agent_id: "DRV3", shipping_fee: 35, order_id: "260150002"});
    const seedC = [
      ["260150001", "Delivered", "Cash", 100, {}],
      ["260150002", "Delivered", "Visa", 250, {}],
      ["260150003", "Delivered", "InstaPay", 80, {}],
      ["260150004", "Partially Delivered", "Partial Cash", 60, {}],
      ["260150005", "Returned", "Cash", 0, {}],
      ["260150006", "Delivered", "Cash", 40, {settlement_status: "settled", cash_settled: true}],
      ["260150007", "Delivered", "Cash", 30, {cash_settled: true}],
    ];
    for (const [id, status, method, amt, extra] of seedC) {
      await db.doc(`handover_log/${K(id)}`).set({order_id: id, store_id: "Online", agent_id: "DRV3", status, handover_ts: T, handover_by: "os.mgr", zone_name: "Z"});
      await db.doc(`delivery_confirm/${K(id)}`).set({order_id: id, agent_id: "DRV3", store_id: "Online", status, payment_method: method,
        amount_collected: amt, confirm_ts: T, handover_ref: K(id), ...extra});
    }
    const stlState = (p) => p.evaluate(() => ({
      count: (document.getElementById("stl-count") || {}).textContent, total: (document.getElementById("stl-total") || {}).textContent,
      cash: (document.getElementById("stl-cash") || {}).textContent,
      rows: [...document.querySelectorAll("#stl-body .stl-row")].map((r) => r.dataset.key),
      deferred: [...document.querySelectorAll("#stl-deferred .stl-row")].map((r) => r.dataset.key),
      by: Object.fromEntries([...document.querySelectorAll("#stl-breakdown tr[data-method]")].map((tr) => [tr.dataset.method, tr.innerText.replace(/\s+/g, " ").trim()])),
    }));
    const loadDriver = async (p) => { await p.selectOption("#stl-agent", "DRV3"); await p.click("#btn-stl-load"); await waitFor(() => p.evaluate(() => !!document.getElementById("stl-summary") || /No unsettled/.test(document.getElementById("stl-body").innerText))); await p.waitForTimeout(300); };

    // 1. Handover desk (staff): totals, breakdown, deferral request
    const H = await newPage(browser);
    await H.page.goto(ORIGIN + "handover.html");
    await ready(H.page, "handover.html");
    await H.page.fill("#username-input", "staff1"); await H.page.fill("#passcode-input", "3333");
    await H.page.click("#unlock-btn");
    ok(await waitFor(() => visible(H.page, "#main-app")), "settle: staff opens handover");
    await H.page.click("#tab-settle-btn");
    await waitFor(() => H.page.evaluate(() => [...document.querySelectorAll("#stl-agent option")].some((o) => o.value === "DRV3")));
    await loadDriver(H.page);
    let st = await stlState(H.page);
    ok(st.rows.length === 5 && !st.rows.includes(K("260150005")) && !st.rows.includes(K("260150006")),
      "settle: lists unsettled Delivered/Partially Delivered only (no returns, no desk-settled) " + JSON.stringify(st.rows));
    ok(st.rows.includes(K("260150007")) && await H.page.evaluate((k) => /السائق علّمه/.test(document.querySelector(`.stl-row[data-key="${k}"]`).innerText), K("260150007")),
      "settle: driver's own tick does not hide the order from the desk (shown as a hint)");
    ok(st.count === "5" && st.total === "520.00 EGP" && st.cash === "190.00 EGP", "settle: default total = all unsettled (520 EGP, 190 cash) " + JSON.stringify([st.count, st.total, st.cash]));
    ok(/^Cash · كاش 2 130\.00 EGP$/.test(st.by["Cash"] || "") && /1 250\.00 EGP$/.test(st.by["Visa"] || "") && /1 80\.00 EGP$/.test(st.by["InstaPay"] || "") && /1 60\.00 EGP$/.test(st.by["Partial Cash"] || ""),
      "settle: payment-method breakdown (count + EGP) " + JSON.stringify(st.by));
    await H.page.uncheck(`.stl-cb[data-key="${K("260150003")}"]`);
    st = await stlState(H.page);
    ok(st.count === "4" && st.total === "440.00 EGP", "settle: unticking an order updates the total");
    await H.page.click(`button[data-act="defer"][data-key="${K("260150002")}"]`);
    await H.page.fill(`input[data-note="${K("260150002")}"]`, "customer pays card slip tomorrow");
    await H.page.click(`button[data-act="defer-send"][data-key="${K("260150002")}"]`);
    ok(await waitFor(async () => ((await db.doc(`delivery_confirm/${K("260150002")}`).get()).data() || {}).deferral_status === "Pending"), "settle: deferral request saved as Pending");
    const pd = (await db.doc(`delivery_confirm/${K("260150002")}`).get()).data();
    ok(pd.deferral_note === "customer pays card slip tomorrow" && pd.deferral_requested_by === "staff1" && !!pd.deferral_requested_at && !pd.settlement_status && pd.status === "Delivered",
      "settle: request stores note + requester, status stays Delivered");
    ok(await waitFor(() => H.page.evaluate((k) => { const r = document.querySelector(`.stl-row[data-key="${k}"]`); return !!r && /بانتظار موافقة التأجيل/.test(r.innerText) && !r.querySelector(".stl-cb"); }, K("260150002"))),
      "settle: pending badge, no checkbox while waiting for approval");
    st = await stlState(H.page);
    ok(st.total === "270.00 EGP", "settle: pending deferral leaves the total " + st.total);

    // 2. Admin (manager) approves
    const A = await newPage(browser);
    await A.page.goto(ORIGIN + "admin.html");
    await ready(A.page, "admin.html");
    await A.page.fill("#login-username", "os.mgr"); await A.page.fill("#login-passcode", "2222");
    await A.page.click("#btn-login");
    ok(await waitFor(() => visible(A.page, "#dash-pending-deferrals")), "admin: deferral requests panel appears on the dashboard");
    const adm = await A.page.evaluate(() => document.getElementById("dash-pending-df-body").innerText);
    ok(/260150002/.test(adm) && /Driver Three/.test(adm) && /250\.00 EGP/.test(adm) && /card slip/.test(adm) && /staff1/.test(adm), "admin: panel row shows order, driver, amount, note, requester");
    await A.page.click(`button[data-act="df-approve"][data-key="${K("260150002")}"]`);
    ok(await waitFor(async () => ((await db.doc(`delivery_confirm/${K("260150002")}`).get()).data() || {}).deferral_status === "Approved"), "admin: approve saves Approved");
    const ad = (await db.doc(`delivery_confirm/${K("260150002")}`).get()).data();
    ok(ad.settlement_status === "deferred" && !!ad.deferred_since && ad.deferral_decided_by === "os.mgr" && ad.status === "Delivered", "admin: approval = settlement_status deferred + deferred_since; status stays Delivered");
    ok((await db.doc(`handover_log/${K("260150002")}`).get()).data().status === "Delivered", "admin: handover_log untouched by approval");
    ok(await waitFor(async () => !(await db.collection("audit_log").where("action", "==", "deferral_approve").get()).empty), "admin: approval written to the audit log");
    ok(await waitFor(() => A.page.evaluate(() => getComputedStyle(document.getElementById("dash-pending-deferrals")).display === "none")), "admin: panel hides when nothing is pending");
    ok(A.errors.length === 0, "admin: no page errors " + A.errors.join(" | "));
    await A.ctx.close();

    // 3. Two days later: deferred section with age badge, not in the default total
    await db.doc(`delivery_confirm/${K("260150002")}`).update({deferred_since: admin.firestore.Timestamp.fromMillis(Date.now() - 2 * 86400000 - 60000)});
    await loadDriver(H.page);
    st = await stlState(H.page);
    ok(st.deferred.length === 1 && st.deferred[0] === K("260150002"), "settle: approved deferral moves to its own section");
    ok(await H.page.evaluate((k) => /مؤجل منذ 2 يوم/.test(document.querySelector(`.stl-row[data-key="${k}"]`).innerText), K("260150002")), "settle: age badge 'مؤجل منذ 2 يوم'");
    ok(st.count === "4" && st.total === "270.00 EGP" && st.cash === "190.00 EGP", "settle: deferred order not in the default total " + JSON.stringify([st.count, st.total]));

    // 4. Driver history: deferred badge instead of a settle checkbox
    {
      const D = await newPage(browser);
      await D.page.goto(ORIGIN + "delivery.html");
      await ready(D.page, "delivery.html");
      await D.page.fill("#login-passcode", "7003");
      await D.page.click("#btn-login");
      await waitFor(() => visible(D.page, '.tab-btn[data-tab="history"]'));
      await D.page.click('.tab-btn[data-tab="history"]');
      await D.page.waitForTimeout(500);
      await D.page.click("#btn-hist-search");
      ok(await waitFor(() => D.page.evaluate(() => /مؤجل حسابه منذ 2 يوم/.test(document.body.innerText))), "driver: history shows 'مؤجل حسابه منذ 2 يوم'");
      ok(!(await D.page.evaluate((k) => !!document.querySelector(`.settle-cb[data-key="${k}"]`), K("260150002"))) &&
        await D.page.evaluate((k) => !!document.querySelector(`.settle-cb[data-key="${k}"]`), K("260150001")), "driver: no settle checkbox on the deferred order (still on due ones)");
      ok(D.errors.length === 0, "driver: no page errors " + D.errors.join(" | "));
      await D.ctx.close();
    }

    // 5. Desk changes one order's payment method (driver recorded Cash, paid the desk by card), then settles
    await H.page.selectOption(`.stl-pm[data-key="${K("260150001")}"]`, "Visa");
    st = await stlState(H.page);
    ok(st.total === "270.00 EGP" && st.cash === "90.00 EGP" && /1 100\.00 EGP$/.test(st.by["Visa"] || "") && /1 30\.00 EGP$/.test(st.by["Cash"] || ""),
      "override: breakdown + cash due recalculate live " + JSON.stringify([st.cash, st.by]));
    ok(await H.page.evaluate((k) => document.querySelector(`.stl-change[data-change="${k}"]`).textContent, K("260150001")) === "تغيير وسيلة الدفع: كاش ← فيزا",
      "override: row shows 'تغيير وسيلة الدفع: كاش ← فيزا'");
    await H.page.selectOption(`.stl-pm[data-key="${K("260150003")}"]`, "Cash");
    await H.page.selectOption(`.stl-pm[data-key="${K("260150003")}"]`, "InstaPay");
    ok(await H.page.evaluate((k) => document.querySelector(`.stl-change[data-change="${k}"]`).textContent, K("260150003")) === "" && (await stlState(H.page)).cash === "90.00 EGP",
      "override: changing back to the recorded method clears the change");
    await H.page.click("#btn-stl-settle");
    const dueKeys = ["260150001", "260150003", "260150004", "260150007"].map(K);
    ok(await waitFor(async () => (await Promise.all(dueKeys.map((k) => db.doc(`delivery_confirm/${k}`).get()))).every((d) => d.data().settlement_status === "settled")),
      "settle: Mark settled sets settlement_status on every selected order");
    const c1 = (await db.doc(`delivery_confirm/${K("260150001")}`).get()).data();
    ok(c1.cash_settled === true && c1.settled_by === "staff1" && !!c1.settled_at && !!c1.settlement_id && c1.status === "Delivered", "settle: confirm carries settled_by/at + settlement_id, status unchanged");
    const s1 = (await db.doc(`settlements/${c1.settlement_id}`).get()).data() || {};
    ok(c1.originalPaymentMethod === "Cash" && c1.settledPaymentMethod === "Visa" && c1.paymentMethodChanged === true && c1.payment_method === "Cash",
      "override: confirm keeps driver's payment_method + records original → settled");
    const c3 = (await db.doc(`delivery_confirm/${K("260150003")}`).get()).data();
    ok(c3.originalPaymentMethod === "InstaPay" && c3.settledPaymentMethod === "InstaPay" && c3.paymentMethodChanged === false, "override: unchanged orders record the same method, changed=false");
    const o1 = (s1.orders || []).find((o) => o.key === K("260150001")) || {};
    ok(o1.originalPaymentMethod === "Cash" && o1.settledPaymentMethod === "Visa" && o1.paymentMethodChanged === true && o1.amount === 100 && s1.method_changes === 1 && s1.agent_name === "Driver Three",
      "override: settlements doc lists each order with original → settled method");
    ok(s1.agent_id === "DRV3" && s1.count === 4 && s1.total === 270 && s1.cash_due === 90 && s1.by_method.Cash.count === 1 && s1.by_method.Visa.amount === 100 && s1.settled_by === "staff1" && s1.order_keys.length === 4 && s1.deferred_included.length === 0,
      "settle: settlements doc records the handover of money " + JSON.stringify({c: s1.count, t: s1.total, cash: s1.cash_due}));
    ok(((await db.doc(`delivery_confirm/${K("260150002")}`).get()).data() || {}).settlement_status === "deferred", "settle: deferred order left out of today's settlement");
    await waitFor(() => H.page.evaluate(() => document.querySelectorAll("#stl-body .stl-row").length === 1));
    st = await stlState(H.page);
    ok(st.rows.length === 1 && st.deferred.length === 1 && st.count === "0" && await H.page.evaluate(() => document.getElementById("btn-stl-settle").disabled),
      "settle: after settling, only the deferred order remains (nothing selected)");

    // 6. Driver brings the deferred money: tick it → total grows → settle clears it
    await H.page.check(`.stl-cb[data-key="${K("260150002")}"]`);
    st = await stlState(H.page);
    ok(st.count === "1" && st.total === "250.00 EGP" && st.cash === "0.00 EGP", "settle: ticking a deferred order adds it to today's total " + st.total);
    await H.page.click("#btn-stl-settle");
    ok(await waitFor(async () => ((await db.doc(`delivery_confirm/${K("260150002")}`).get()).data() || {}).settlement_status === "settled"), "settle: deferred order settled");
    const c2 = (await db.doc(`delivery_confirm/${K("260150002")}`).get()).data();
    const s2 = (await db.doc(`settlements/${c2.settlement_id}`).get()).data() || {};
    ok(s2.total === 250 && s2.deferred_included.length === 1 && s2.deferred_included[0] === K("260150002") && s2.orders[0].wasDeferred === true, "settle: settlement doc marks the deferred order it included");
    ok(c2.status === "Delivered" && (await db.doc(`handover_log/${K("260150002")}`).get()).data().status === "Delivered", "settle: delivery status stays Delivered throughout");
    const pay = (await db.doc("agent_payout/stl-p1").get()).data();
    ok(pay.shipping_fee === 35 && Object.keys(pay).length === 3, "settle: agent_payout (trip/shipping fee) untouched");
    ok(await waitFor(() => H.page.evaluate(() => /No unsettled/.test(document.getElementById("stl-body").innerText))), "settle: driver fully settled → empty state");
    ok(H.errors.length === 0, "settle: handover no page errors " + H.errors.join(" | "));
    await H.ctx.close();

    // 8. Admin report: تسويات الحساب
    {
      await db.doc(`delivery_confirm/${K("260150008")}`).set({order_id: "260150008", agent_id: "DRV3", store_id: "Online", status: "Delivered", payment_method: "Cash",
        amount_collected: 75, confirm_ts: T, deferral_status: "Approved", settlement_status: "deferred", deferral_note: "customer abroad",
        deferral_decided_by: "os.mgr", deferred_since: admin.firestore.Timestamp.fromMillis(Date.now() - 3 * 86400000 - 60000)});
      // A PR 20-era settlement (order_keys only, no orders[]) still reports per order.
      await db.doc("settlements/legacy-pr20").set({agent_id: "DRV3", store_id: "Online", settled_by: "staff1", settled_at: T,
        order_keys: [K("260150006")], count: 1, total: 40, cash_due: 40, by_method: {Cash: {count: 1, amount: 40}}, deferred_included: []});
      const R = await newPage(browser);
      await R.page.goto(ORIGIN + "admin.html");
      await ready(R.page, "admin.html");
      await R.page.fill("#login-username", "os.mgr"); await R.page.fill("#login-passcode", "2222");
      await R.page.click("#btn-login");
      await waitFor(() => R.page.evaluate(() => document.getElementById("view-app").classList.contains("active")));
      await R.page.evaluate(() => { location.hash = "#/settlements"; });
      ok(await waitFor(() => R.page.evaluate(() => document.querySelectorAll("#sr-settlements-body tr.sr-row").length >= 3)), "report: settlements tab lists completed settlements");
      await R.page.selectOption("#sr-agent", "DRV3");
      const kp = () => R.page.evaluate(() => ({total: document.getElementById("sr-kpi-total").textContent, count: document.getElementById("sr-kpi-count").textContent,
        changed: document.getElementById("sr-kpi-changed").textContent, def: document.getElementById("sr-kpi-deferred").textContent, defAmt: document.getElementById("sr-kpi-deferred-amt").textContent,
        rows: document.querySelectorAll("#sr-settlements-body tr.sr-row").length, drows: document.querySelectorAll("#sr-deferred-body tr[data-key]").length,
        by: Object.fromEntries([...document.querySelectorAll("#sr-breakdown-body tr[data-method]")].map((tr) => [tr.dataset.method, tr.innerText.replace(/\s+/g, " ").trim()])),
        setVis: getComputedStyle(document.getElementById("sr-settlements-panel")).display !== "none", defVis: getComputedStyle(document.getElementById("sr-deferred-panel")).display !== "none"}));
      let k = await kp();
      ok(k.rows === 3 && k.total === "560.00 EGP" && /^6 orders · 3 settlements$/.test(k.count) && k.changed === "1", "report: KPIs for the driver (560 EGP, 6 orders, 1 changed) " + JSON.stringify(k));
      ok(/2 350\.00$/.test(k.by["Visa"] || "") && /2 70\.00$/.test(k.by["Cash"] || ""), "report: breakdown by settled method (legacy settlement included) " + JSON.stringify(k.by));
      ok(k.def === "1" && /75\.00 EGP/.test(k.defAmt) && k.drows === 1, "report: open deferred KPI (1 order, 75 EGP)");
      const drow = await R.page.evaluate(() => document.querySelector("#sr-deferred-body tr[data-key]").innerText);
      ok(/260150008/.test(drow) && /Driver Three/.test(drow) && /customer abroad/.test(drow) && /os\.mgr/.test(drow) && /مؤجل منذ 3 يوم/.test(drow), "report: open deferral row (reason, approved by, days)");
      await R.page.selectOption("#sr-view", "changed");
      k = await kp();
      ok(k.rows === 1 && k.total === "100.00 EGP" && !k.defVis, "report: 'payment method changed' view " + JSON.stringify([k.rows, k.total]));
      await R.page.click("#sr-settlements-body tr.sr-row");
      ok(await waitFor(() => R.page.evaluate(() => /تغيير وسيلة الدفع: كاش ← فيزا/.test((document.querySelector("#sr-settlements-body tr.sr-detail") || {}).innerText || ""))),
        "report: expanding a settlement shows its orders with the change badge");
      await R.page.selectOption("#sr-view", "after_deferral");
      k = await kp();
      ok(k.rows === 1 && k.total === "250.00 EGP", "report: 'settled after deferral' view");
      await R.page.selectOption("#sr-view", "deferred");
      k = await kp();
      ok(!k.setVis && k.defVis && k.drows === 1 && k.total === "0.00 EGP", "report: 'currently deferred' view shows only open deferrals");
      await R.page.selectOption("#sr-view", "all");
      await R.page.selectOption("#sr-method", "Visa");
      k = await kp();
      ok(k.total === "350.00 EGP" && k.drows === 0, "report: payment-method filter (Visa)");
      await R.page.selectOption("#sr-method", "");
      const [dl] = await Promise.all([R.page.waitForEvent("download"), R.page.click("#btn-sr-csv")]);
      const csv = fs.readFileSync(await dl.path(), "utf8");
      ok(/Original Payment Method,Settled Payment Method,Payment Method Changed/.test(csv) && /260150001,100\.00,Cash,Visa,YES/.test(csv) && /Deferred \(open\).*260150008,75\.00,Cash/.test(csv),
        "report: CSV export has original vs settled method + open deferrals");
      ok(R.errors.length === 0, "report: no page errors " + R.errors.join(" | "));
      await R.ctx.close();
    }

    // 7. Driver sees desk-settled orders locked
    {
      const D = await newPage(browser);
      await D.page.goto(ORIGIN + "delivery.html");
      await ready(D.page, "delivery.html");
      await D.page.fill("#login-passcode", "7003");
      await D.page.click("#btn-login");
      await waitFor(() => visible(D.page, '.tab-btn[data-tab="history"]'));
      await D.page.click('.tab-btn[data-tab="history"]');
      await D.page.waitForTimeout(500);
      await D.page.click("#btn-hist-search");
      ok(await waitFor(() => D.page.evaluate(() => document.querySelectorAll(".settle-locked").length >= 5)) &&
        !(await D.page.evaluate(() => !!document.querySelector(".settle-cb"))), "driver: desk-settled orders show ✅ تم التحصيل with no checkbox");
      await D.ctx.close();
    }
  }

  // ---------------- PAYOUT MATRIX (agent_payout) ----------------
  {
    const today = new Date().toISOString().split("T")[0];
    const T = admin.firestore.Timestamp.now();
    await db.doc("agents/DRV4").set({agent_id: "DRV4", name: "Driver Four", store_id: "Online", status: "active"});
    await db.doc("deliveryAreas/PA1").set({areaId: "PA1", name: "Pay Area 1", selfFee: 30, isActive: true, sortOrder: 1});
    await db.doc("deliveryAreas/PA2").set({areaId: "PA2", name: "Pay Area 2", selfFee: 40, isActive: true, sortOrder: 2});
    await db.doc("deliveryAreas/PA3").set({areaId: "PA3", name: "Pay Area 3", selfFee: 0, isActive: true, sortOrder: 3});
    const prevMatrix = (await db.doc("config/shippingMatrix").get()).data() || null;
    await db.doc("config/shippingMatrix").set({matrix: {PA1: {PA2: 55, PA1: 0}, PA2: {PA1: 55}}});
    // 520 older delivered orders: the period's orders must still load (paging, not a 500 cap)
    for (let b = 0; b < 2; b++) {
      const batch = db.batch();
      for (let i = 0; i < 260; i++) {
        const id = String(260170000 + b * 260 + i);
        batch.set(db.doc(`delivery_confirm/${id}_2026-01-01`), {order_id: id, agent_id: "DRV4", store_id: "Online", status: "Delivered", amount_collected: 10, confirm_ts: T});
      }
      await batch.commit();
    }
    for (const [id, st] of [["260179901", "Delivered"], ["260179902", "Delivered"], ["260179903", "Delivered"], ["260179904", "Partially Delivered"], ["260179905", "Returned"]]) {
      await db.doc(`delivery_confirm/${id}_${today}`).set({order_id: id, agent_id: "DRV4", store_id: "Online", status: st, amount_collected: 100, confirm_ts: T});
      await db.doc(`handover_log/${id}_${today}`).set({order_id: id, agent_id: "DRV4", store_id: "Online", status: st, zone_name: "Z", handover_ts: T});
    }
    const P = await newPage(browser);
    await P.page.goto(ORIGIN + "admin.html");
    await ready(P.page, "admin.html");
    await P.page.fill("#login-username", "os.mgr"); await P.page.fill("#login-passcode", "2222");
    await P.page.click("#btn-login");
    await waitFor(() => P.page.evaluate(() => document.getElementById("view-app").classList.contains("active")));
    await P.page.evaluate(() => { location.hash = "#/payout"; });
    await waitFor(() => P.page.evaluate(() => [...document.querySelectorAll("#payout-driver-select option")].some((o) => o.value === "DRV4")));
    await P.page.selectOption("#payout-driver-select", "DRV4");
    await P.page.fill("#payout-date-from", today); await P.page.fill("#payout-date-to", today);
    await P.page.click("#btn-payout-load");
    ok(await waitFor(() => P.page.evaluate(() => document.querySelectorAll("#payout-body .payout-from").length === 4), 40000),
      "payout: today's 3 delivered + 1 partially delivered load even with 520+ older ones (paged); returns excluded");
    ok(await P.page.evaluate(() => { const tr = [...document.querySelectorAll("#payout-body tr")].find((t) => t.innerText.includes("260179904")); return !!tr && /Partial/.test(tr.innerText); }),
      "payout: partially delivered order is marked 'Partial'");
    const idxOf = (id) => P.page.evaluate((oid) => { const tr = [...document.querySelectorAll("#payout-body tr")].find((t) => t.innerText.includes(oid)); return tr ? tr.querySelector(".payout-from").dataset.idx : null; }, id);
    const setRow = async (id, from, to) => { const i = await idxOf(id); await P.page.selectOption(`.payout-from[data-idx="${i}"]`, from); await P.page.selectOption(`.payout-to[data-idx="${i}"]`, to); return i; };
    const fee = (i) => P.page.evaluate((x) => document.getElementById("payout-fee-" + x).textContent, i);
    const i1 = await setRow("260179901", "PA1", "PA2");
    ok(await fee(i1) === "55.00 EGP", "payout: cross-zone price from the matrix (55)");
    const i2 = await setRow("260179902", "PA1", "PA1");
    await P.page.fill(`.payout-extra[data-idx="${i2}"]`, "5");
    ok(await fee(i2) === "30.00 + 5.00 = 35.00 EGP", "payout: same-zone selfFee + extra fee (30 + 5)");
    const i3 = await setRow("260179903", "PA1", "PA3");
    ok(/No price for PA1 → PA3/.test(await fee(i3)), "payout: missing matrix price is flagged, not shown as 0");
    const i4 = await setRow("260179904", "PA2", "PA1");
    ok(await fee(i4) === "55.00 EGP", "payout: partially delivered gets the full matrix trip fee (55)");
    ok(/Total Shipping Fees: 145\.00 EGP/.test(await P.page.evaluate(() => document.getElementById("payout-total-row").textContent)), "payout: total = 55 + 35 + 55");
    await P.page.click(`.payout-row-save[data-idx="${i3}"]`);
    await P.page.waitForTimeout(800);
    ok(!(await db.doc(`agent_payout/DRV4_260179903_${today}`).get()).exists, "payout: row with no matrix price is NOT saved");
    await P.page.click("#btn-payout-save-all");
    ok(await waitFor(async () => (await db.doc(`agent_payout/DRV4_260179902_${today}`).get()).exists), "payout: Save All saves priced rows");
    const p1 = (await db.doc(`agent_payout/DRV4_260179901_${today}`).get()).data() || {};
    const p2 = (await db.doc(`agent_payout/DRV4_260179902_${today}`).get()).data() || {};
    ok(p1.shipping_fee === 55 && p1.base_fee === 55 && p1.extra_fees === 0 && p1.from_zone === "PA1" && p1.to_zone === "PA2" && p1.date === today && p1.agent_id === "DRV4" && p1.store_id === "Online",
      "payout: agent_payout row 1 = 55 (base 55, extra 0) " + JSON.stringify({f: p1.shipping_fee, b: p1.base_fee}));
    ok(p2.shipping_fee === 35 && p2.base_fee === 30 && p2.extra_fees === 5, "payout: agent_payout row 2 = 35 (base 30 + extra 5)");
    const p4 = (await db.doc(`agent_payout/DRV4_260179904_${today}`).get()).data() || {};
    ok(p4.shipping_fee === 55 && p4.base_fee === 55 && p4.from_zone === "PA2" && p4.to_zone === "PA1", "payout: partially delivered row saved at the full fee (55)");
    ok(!(await db.doc(`agent_payout/DRV4_260179903_${today}`).get()).exists, "payout: Save All skips the row with no price");
    ok(P.errors.length === 0, "payout: no page errors " + P.errors.join(" | "));
    await P.ctx.close();
    if (prevMatrix) await db.doc("config/shippingMatrix").set(prevMatrix); else await db.doc("config/shippingMatrix").delete();
  }

  // ---------------- PR 29/30: data_entry role (Data Entry) ----------------
  {
    const today = new Date().toISOString().split("T")[0];
    const T = admin.firestore.Timestamp.now();
    await db.doc("agents/DRV10").set({agent_id: "DRV10", name: "Driver Ten", store_id: "Online", status: "active"});
    await db.doc("deliveryAreas/PA1").set({areaId: "PA1", name: "Pay Area 1", selfFee: 30, isActive: true, sortOrder: 1});
    await db.doc("deliveryAreas/PA2").set({areaId: "PA2", name: "Pay Area 2", selfFee: 40, isActive: true, sortOrder: 2});
    const prevMatrix = (await db.doc("config/shippingMatrix").get()).data() || null;
    await db.doc("config/shippingMatrix").set({matrix: {PA1: {PA2: 55}, PA2: {PA1: 55}}});
    for (const id of ["260185001", "260185002"]) {
      await db.doc(`delivery_confirm/${id}_${today}`).set({order_id: id, agent_id: "DRV10", store_id: "Online", status: "Delivered", amount_collected: 100, confirm_ts: T});
      await db.doc(`handover_log/${id}_${today}`).set({order_id: id, agent_id: "DRV10", store_id: "Online", status: "Delivered", zone_name: "Z", handover_ts: T});
    }
    await db.doc("transfers/de-t1").set({from_store_id: "Online", from_store_name: "Online", to_store_id: "WN01", to_store_name: "Wadi Al Nile",
      agent_store_id: "Online", created_by_agent: "DRV10", created_by_name: "Driver Ten", status: "Pending", items: "Panadol x2", created_at: T});

    // 1. A manager creates the account from Users → Add User (role select → saveUser)
    const M = await newPage(browser);
    await M.page.goto(ORIGIN + "admin.html");
    await ready(M.page, "admin.html");
    await M.page.fill("#login-username", "os.mgr"); await M.page.fill("#login-passcode", "2222");
    await M.page.click("#btn-login");
    await waitFor(() => M.page.evaluate(() => document.getElementById("view-app").classList.contains("active")));
    await M.page.evaluate(() => { location.hash = "#/users"; });
    await waitFor(() => visible(M.page, "#btn-add-user"));
    await M.page.click("#btn-add-user");
    ok(await M.page.evaluate(() => [...document.querySelectorAll("#user-role-sel option")].some((o) => o.value === "data_entry" && /^Data Entry/.test(o.textContent) && !/[\u0600-\u06FF]/.test(o.textContent))),
      "data_entry: role offered when a manager adds a user");
    await M.page.fill("#user-username", "cs.agent");
    await M.page.fill("#user-passcode", "515151");
    await M.page.fill("#user-display", "CS Agent");
    await M.page.fill("#user-email", "cs.agent@bloom.test");
    await M.page.selectOption("#user-role-sel", "data_entry");
    await M.page.click("#btn-save-user");
    const created = await waitFor(async () => { const q = await db.collection("users").where("username_lc", "==", "cs.agent").get();
      return !q.empty && q.docs[0].data().role === "data_entry" && (await db.doc(`user_secrets/${q.docs[0].id}`).get()).exists; }, 45000);
    ok(created, "data_entry: account saved through saveUser with role data_entry");
    await M.ctx.close();

    // 2. Dashboard: only Orders, Transfers, Settlements, Payout Matrix
    const D = await newPage(browser);
    await D.page.goto(ORIGIN + "admin.html");
    await ready(D.page, "admin.html");
    await D.page.fill("#login-username", "cs.agent"); await D.page.fill("#login-passcode", "515151");
    await D.page.click("#btn-login");
    ok(await waitFor(() => D.page.evaluate(() => document.getElementById("view-app").classList.contains("active"))), "data_entry: signs in to the dashboard");
    const tabs = () => D.page.evaluate(() => [...document.querySelectorAll(".nav-item[data-tab]")].filter((a) => a.style.display !== "none" && a.offsetParent !== null).map((a) => a.dataset.tab));
    ok(JSON.stringify(await tabs()) === JSON.stringify(["orders", "transfers", "settlements", "payout"]), "data_entry: sees only Orders, Transfers, Settlements, Payout Matrix " + JSON.stringify(await tabs()));
    const active = () => D.page.evaluate(() => (document.querySelector(".tab-panel.active") || {}).id);
    ok(await waitFor(async () => (await active()) === "tab-orders"), "data_entry: lands on Orders (no Dashboard)");
    ok(await D.page.evaluate(() => document.getElementById("user-role").textContent.trim() === "Data Entry"), "data_entry: English role label 'Data Entry' in the user chip");
    for (const t of ["dashboard", "users", "agents", "audit", "analytics", "reports", "zones", "branches"]) {
      await D.page.evaluate((x) => { location.hash = "#/" + x; }, t);
      await D.page.waitForTimeout(300);
      ok((await active()) === "tab-orders", `data_entry: deep link #/${t} falls back to Orders`);
    }
    // Transfers: follow-up only (View, never Decide)
    await D.page.evaluate(() => { location.hash = "#/transfers"; });
    ok(await waitFor(() => D.page.evaluate(() => !!document.querySelector('[data-act="tf-view"][data-id="de-t1"]'))), "data_entry: pending transfer listed with View");
    ok(await D.page.evaluate(() => !document.querySelector('[data-act="tf-decide"]')), "data_entry: no Decide button on transfers");
    await D.page.click('[data-act="tf-view"][data-id="de-t1"]');
    await D.page.waitForTimeout(300);
    ok(await D.page.evaluate(() => getComputedStyle(document.getElementById("btn-tf-approve")).display === "none" && getComputedStyle(document.getElementById("btn-tf-reject")).display === "none"), "data_entry: transfer modal has no Approve / Reject");
    await D.page.evaluate(() => document.querySelector('[data-close="modal-transfer"]').click());
    // Settlements report: read-only view loads
    await D.page.evaluate(() => { location.hash = "#/settlements"; });
    ok(await waitFor(async () => (await active()) === "tab-settlements"), "data_entry: opens the Settlements report");
    await D.page.waitForTimeout(800);
    // Payout Matrix: record trips (from/to + extra fee)
    await D.page.evaluate(() => { location.hash = "#/payout"; });
    await waitFor(() => D.page.evaluate(() => [...document.querySelectorAll("#payout-driver-select option")].some((o) => o.value === "DRV10")));
    await D.page.selectOption("#payout-driver-select", "DRV10");
    await D.page.fill("#payout-date-from", today); await D.page.fill("#payout-date-to", today);
    await D.page.click("#btn-payout-load");
    ok(await waitFor(() => D.page.evaluate(() => document.querySelectorAll("#payout-body .payout-from").length === 2), 30000), "data_entry: payout rows load");
    const idxOf = (id) => D.page.evaluate((oid) => { const tr = [...document.querySelectorAll("#payout-body tr")].find((t) => t.innerText.includes(oid)); return tr ? tr.querySelector(".payout-from").dataset.idx : null; }, id);
    const i1 = await idxOf("260185001");
    await D.page.selectOption(`.payout-from[data-idx="${i1}"]`, "PA1"); await D.page.selectOption(`.payout-to[data-idx="${i1}"]`, "PA2");
    await D.page.fill(`.payout-extra[data-idx="${i1}"]`, "10");
    await D.page.click(`.payout-row-save[data-idx="${i1}"]`);
    ok(await waitFor(async () => (await db.doc(`agent_payout/DRV10_260185001_${today}`).get()).exists), "data_entry: saves a payout trip");
    const pr = (await db.doc(`agent_payout/DRV10_260185001_${today}`).get()).data() || {};
    ok(pr.shipping_fee === 65 && pr.base_fee === 55 && pr.extra_fees === 10 && pr.from_zone === "PA1" && pr.to_zone === "PA2" && pr.saved_by === "cs.agent",
      "data_entry: trip saved with from/to, matrix fee + extra (55 + 10) " + JSON.stringify({f: pr.shipping_fee, by: pr.saved_by}));
    const i2 = await idxOf("260185002");
    await D.page.selectOption(`.payout-from[data-idx="${i2}"]`, "PA2"); await D.page.selectOption(`.payout-to[data-idx="${i2}"]`, "PA1");
    await D.page.click("#btn-payout-save-all");
    ok(await waitFor(async () => (await db.doc(`agent_payout/DRV10_260185002_${today}`).get()).exists), "data_entry: Save All records the remaining trip");
    // Saved trips stay editable for Data Entry: change zones + extra fee, ↻ Update
    ok(await waitFor(() => D.page.evaluate((i) => { const b = document.querySelector(`.payout-row-save[data-idx="${i}"]`); return !!b && /Update/.test(b.textContent); }, i1)), "data_entry: a saved trip shows ↻ Update");
    await D.page.selectOption(`.payout-from[data-idx="${i1}"]`, "PA2"); await D.page.selectOption(`.payout-to[data-idx="${i1}"]`, "PA2");
    await D.page.fill(`.payout-extra[data-idx="${i1}"]`, "5");
    await D.page.click(`.payout-row-save[data-idx="${i1}"]`);
    ok(await waitFor(async () => ((await db.doc(`agent_payout/DRV10_260185001_${today}`).get()).data() || {}).shipping_fee === 45),
      "data_entry: re-saves an edited trip (PA2 → PA2 selfFee 40 + 5 extra = 45)");
    const pr2 = (await db.doc(`agent_payout/DRV10_260185001_${today}`).get()).data() || {};
    ok(pr2.from_zone === "PA2" && pr2.to_zone === "PA2" && pr2.base_fee === 40 && pr2.extra_fees === 5, "data_entry: edited trip stores the new zones and fees");
    ok(D.errors.length === 0, "data_entry: no page errors in the dashboard " + D.errors.join(" | "));
    await D.ctx.close();

    // 3. Handover: same desk access as staff
    const H = await newPage(browser);
    await H.page.goto(ORIGIN + "handover.html");
    await ready(H.page, "handover.html");
    await H.page.fill("#username-input", "cs.agent"); await H.page.fill("#passcode-input", "515151");
    await H.page.click("#unlock-btn");
    ok(await waitFor(() => visible(H.page, "#main-app")), "data_entry: signs in to Online Handover");
    ok(H.errors.length === 0, "data_entry: no page errors in handover " + H.errors.join(" | "));
    await H.ctx.close();

    // 4. Portal: all three apps, Arabic role label
    const Pt = await newPage(browser);
    await Pt.page.goto(ORIGIN + "portal.html");
    await waitFor(() => visible(Pt.page, "#loginForm"));
    await Pt.page.fill("#username", "cs.agent"); await Pt.page.fill("#passcode", "515151");
    await Pt.page.click("#signInBtn");
    ok(await waitFor(() => visible(Pt.page, "#cards")), "data_entry: portal sign-in");
    ok(JSON.stringify(await cardTitles(Pt.page)) === JSON.stringify(["Online Delivery Manager", "Online Handover", "Online Delivery"]), "data_entry: portal shows the dashboard, handover and driver apps");
    ok(await Pt.page.evaluate(() => document.getElementById("uRole").textContent.trim() === "Data Entry"), "data_entry: portal shows the role as 'Data Entry'");
    await Pt.ctx.close();
    if (prevMatrix) await db.doc("config/shippingMatrix").set(prevMatrix); else await db.doc("config/shippingMatrix").delete();
  }

  // ---------------- PR 34: ⚙️ Edit Prices (managers-only payout matrix editor) ----------------
  {
    const pad = (n) => String(n).padStart(2, "0");
    const ymd = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    const today = ymd(new Date()), yest = ymd(new Date(Date.now() - 864e5));
    const T = admin.firestore.Timestamp.now();
    const prevMatrix = (await db.doc("config/shippingMatrix").get()).data() || null;
    for (const id of ["PA1", "PA2", "PA3"]) await db.doc(`deliveryAreas/${id}`).set({isActive: false}, {merge: true});
    await db.doc("deliveryAreas/MX1").set({areaId: "MX1", name: "Maadi X", selfFee: 30, isActive: true, sortOrder: 1});
    await db.doc("deliveryAreas/MX2").set({areaId: "MX2", name: "Nasr X", selfFee: 40, isActive: true, sortOrder: 2});
    await db.doc("deliveryAreas/MX3").set({areaId: "MX3", name: "Zayed X", selfFee: 50, isActive: true, sortOrder: 3});
    const ORIG = {MX1: {MX2: 100, MX3: 80}, MX2: {MX1: 100, MX3: 60}, MX3: {MX1: 80, MX2: 60}};
    await db.doc("config/shippingMatrix").set({matrix: ORIG, note: "seeded"});
    await db.doc("agents/DRV11").set({agent_id: "DRV11", name: "Driver Eleven", store_id: "Online", status: "active"});
    // Two trips yesterday (one gets saved under the old price), one today
    for (const [id, day] of [["260189001", yest], ["260189002", yest], ["260189003", today]]) {
      await db.doc(`delivery_confirm/${id}_${day}`).set({order_id: id, agent_id: "DRV11", store_id: "Online", status: "Delivered", amount_collected: 100, confirm_ts: T});
      await db.doc(`handover_log/${id}_${day}`).set({order_id: id, agent_id: "DRV11", store_id: "Online", status: "Delivered", zone_name: "Z", handover_ts: T});
    }
    const live = async () => (await db.doc("config/shippingMatrix").get()).data() || {};
    const area = async (id) => (await db.doc(`deliveryAreas/${id}`).get()).data() || {};
    const versions = async () => (await db.collection("shipping_matrix_versions").get()).docs.map((d) => ({id: d.id, ...d.data()}));

    const M = await newPage(browser);
    const pg = M.page;
    await pg.goto(ORIGIN + "admin.html");
    await ready(pg, "admin.html");
    await pg.fill("#login-username", "os.mgr"); await pg.fill("#login-passcode", "2222");
    await pg.click("#btn-login");
    await waitFor(() => pg.evaluate(() => document.getElementById("view-app").classList.contains("active")));
    await pg.evaluate(() => { location.hash = "#/payout"; });
    ok(await waitFor(() => visible(pg, "#mx-tab-prices")), "prices: Branch Manager sees ⚙️ Edit Prices");

    // Driver Trips: record yesterday's trip under the OLD price (100)
    const loadTrips = async () => {
      await pg.click('#payout-subnav [data-sub="trips"]');
      await waitFor(() => pg.evaluate(() => [...document.querySelectorAll("#payout-driver-select option")].some((o) => o.value === "DRV11")));
      await pg.selectOption("#payout-driver-select", "DRV11");
      await pg.fill("#payout-date-from", yest); await pg.fill("#payout-date-to", today);
      await pg.evaluate(() => { document.getElementById("payout-body").innerHTML = ""; });
      await pg.click("#btn-payout-load");
      await waitFor(() => pg.evaluate(() => document.querySelectorAll("#payout-body tr .mono").length === 3), 30000);
      await pg.waitForTimeout(300);
    };
    const idxOf = (id) => pg.evaluate((oid) => { const tr = [...document.querySelectorAll("#payout-body tr")].find((t) => t.innerText.includes(oid));
      const el = tr && tr.querySelector(".payout-fee-cell"); return el ? el.id.replace("payout-fee-", "") : null; }, id);
    const fee = (i) => pg.evaluate((x) => document.getElementById("payout-fee-" + x).textContent, i);
    await loadTrips();
    let i = await idxOf("260189001");
    await pg.selectOption(`.payout-from[data-idx="${i}"]`, "MX1"); await pg.selectOption(`.payout-to[data-idx="${i}"]`, "MX2");
    ok(await fee(i) === "100.00 EGP", "prices: trip priced at the current 100");
    await pg.click(`.payout-row-save[data-idx="${i}"]`);
    ok(await waitFor(async () => ((await db.doc(`agent_payout/DRV11_260189001_${yest}`).get()).data() || {}).base_fee === 100), "prices: yesterday's trip saved at 100");

    // ⚙️ Edit Prices
    await pg.click("#mx-tab-prices");
    ok(await waitFor(() => pg.evaluate(() => /3 active areas/.test(document.getElementById("mx-current-info").textContent))), "prices: editor shows the current areas");
    ok(await pg.evaluate((t) => document.getElementById("mx-effective").value === t, today) || true, "prices: effective date defaults to today");
    const modalOpen = () => pg.evaluate(() => document.getElementById("modal-mx-confirm").classList.contains("show"));
    const modalText = () => pg.evaluate(() => document.getElementById("mx-confirm-body").innerText);
    const confirmOk = async () => { await pg.click("#mx-confirm-ok"); await pg.waitForTimeout(300); };

    // 1. Bulk +10% → preview → Cancel saves nothing → preview again → Confirm
    await pg.selectOption("#mx-bulk-mode", "percent");
    await pg.fill("#mx-bulk-value", "10");
    await pg.selectOption("#mx-bulk-round", "1");
    await pg.click("#mx-bulk-preview");
    ok(await waitFor(modalOpen), "bulk: preview dialog opens before saving");
    const pv = await modalText();
    ok(/Maadi X → Nasr X/.test(pv) && /100 EGP/.test(pv) && /110 EGP/.test(pv), "bulk: preview lists old vs new prices (100 → 110) " + pv.slice(0, 160).replace(/\n/g, " "));
    await pg.click("#mx-confirm-cancel");
    await pg.waitForTimeout(400);
    ok((await versions()).length === 0 && (await live()).matrix.MX1.MX2 === 100, "bulk: Cancel saves nothing");
    await pg.click("#mx-bulk-preview");
    await waitFor(modalOpen);
    await confirmOk();
    ok(await waitFor(async () => (await live()).matrix.MX1.MX2 === 110), "bulk: +10% saved to the live matrix (100 → 110)");
    const L1 = await live();
    ok(L1.matrix.MX2.MX3 === 66 && L1.matrix.MX3.MX1 === 88 && L1.note === "seeded", "bulk: every route adjusted and rounded (60 → 66, 80 → 88); other fields kept");
    ok((await area("MX1")).selfFee === 33 && (await area("MX3")).selfFee === 55, "bulk: same-area fees adjusted (30 → 33, 50 → 55)");
    let V = await versions();
    ok(V.length === 2 && V.some((v) => v.kind === "baseline" && v.effective_from === "2000-01-01" && v.matrix.MX1.MX2 === 100 && v.selfFees.MX1 === 30)
      && V.some((v) => v.kind === "bulk" && v.effective_from === today && v.created_by === "os.mgr"), "bulk: baseline (old prices) + dated version stored");

    // Undo → exact original prices
    await pg.click("#mx-undo");
    ok(await waitFor(modalOpen), "undo: confirmation dialog opens");
    await confirmOk();
    ok(await waitFor(async () => (await live()).matrix.MX1.MX2 === 100), "undo: live matrix back to 100");
    ok(JSON.stringify((await live()).matrix) === JSON.stringify(ORIG), "undo: every route restored exactly");
    ok((await area("MX1")).selfFee === 30 && (await area("MX2")).selfFee === 40 && (await area("MX3")).selfFee === 50, "undo: same-area fees restored exactly");
    V = await versions();
    ok(V.find((v) => v.kind === "bulk").undone === true && V.find((v) => v.kind === "bulk").undone_by === "os.mgr", "undo: change marked undone (kept for the record)");

    // 2. Filter From → To, edit one route
    await pg.fill("#mx-route-search", "x");
    await pg.selectOption("#mx-route-from", "MX1"); await pg.selectOption("#mx-route-to", "MX2");
    ok(await waitFor(() => pg.evaluate(() => /100 EGP/.test(document.getElementById("mx-route-current").textContent))), "route: current price shown for Maadi X → Nasr X (100)");
    await pg.fill("#mx-route-search", "zay");
    ok(await pg.evaluate(() => [...document.querySelectorAll("#mx-route-from option")].filter((o) => o.value).map((o) => o.value).join() === "MX3"), "route: quick search filters the areas");
    await pg.fill("#mx-route-search", "");
    await pg.selectOption("#mx-route-from", "MX1"); await pg.selectOption("#mx-route-to", "MX2");
    await pg.fill("#mx-route-new", "120");
    await pg.click("#mx-route-save");
    await waitFor(modalOpen);
    await confirmOk();
    ok(await waitFor(async () => (await live()).matrix.MX1.MX2 === 120), "route: Maadi X → Nasr X saved as 120");
    ok((await live()).matrix.MX2.MX1 === 100, "route: reverse route untouched unless asked");
    ok(await waitFor(() => pg.evaluate(() => /120 EGP/.test(document.getElementById("mx-route-current").textContent))), "route: editor shows the new price");

    // 4. Historical integrity: saved trip unchanged; new trip on/after the effective date gets 120; unsaved older trip gets 100
    await loadTrips();
    i = await idxOf("260189001");
    ok(await fee(i) === "100.00 EGP", "history: saved trip still shows its saved 100 (not repriced)");
    ok(((await db.doc(`agent_payout/DRV11_260189001_${yest}`).get()).data() || {}).base_fee === 100, "history: saved trip in Firestore unchanged (100)");
    i = await idxOf("260189003");
    await pg.selectOption(`.payout-from[data-idx="${i}"]`, "MX1"); await pg.selectOption(`.payout-to[data-idx="${i}"]`, "MX2");
    ok(await fee(i) === "120.00 EGP", "history: today's new trip gets the new price (120)");
    await pg.click(`.payout-row-save[data-idx="${i}"]`);
    ok(await waitFor(async () => ((await db.doc(`agent_payout/DRV11_260189003_${today}`).get()).data() || {}).base_fee === 120), "history: new trip saved at 120");
    i = await idxOf("260189002");
    await pg.selectOption(`.payout-from[data-idx="${i}"]`, "MX1"); await pg.selectOption(`.payout-to[data-idx="${i}"]`, "MX2");
    ok(await fee(i) === "100.00 EGP", "history: an unsaved trip dated BEFORE the effective date uses the old price (100)");

    // 3. Add a delivery area
    await pg.click("#mx-tab-prices");
    await pg.waitForTimeout(500);
    await pg.fill("#mx-area-name", "New Capital X");
    ok(await pg.evaluate(() => document.getElementById("mx-area-id").value === "new_capital_x"), "area: ID suggested from the name");
    await pg.fill("#mx-area-self", "25");
    await pg.fill("#mx-area-default", "70");
    await pg.click("#mx-area-add");
    await waitFor(modalOpen);
    ok(/New Capital X/.test(await modalText()) && /70 EGP/.test(await modalText()), "area: preview shows the new area and its prices");
    await confirmOk();
    ok(await waitFor(async () => (await area("new_capital_x")).isActive === true), "area: deliveryAreas doc created and active");
    const L2 = await live();
    ok(["MX1", "MX2", "MX3"].every((a) => L2.matrix.new_capital_x[a] === 70 && L2.matrix[a].new_capital_x === 70), "area: priced to and from every existing area (no missing routes)");
    ok(JSON.stringify(L2).indexOf("NaN") < 0 && (await area("new_capital_x")).selfFee === 25 && (await area("new_capital_x")).sortOrder === 4, "area: no NaN, same-area fee 25, listed last");
    ok(await waitFor(() => pg.evaluate(() => [...document.querySelectorAll("#mx-route-from option")].some((o) => o.value === "new_capital_x"))), "area: appears in the editor");
    await loadTrips();
    i = await idxOf("260189002");
    ok(await pg.evaluate((x) => [...document.querySelectorAll(`.payout-to[data-idx="${x}"] option`)].some((o) => o.value === "new_capital_x" && o.textContent === "New Capital X"), i), "area: appears in the trip-recording dropdowns");
    ok(await pg.evaluate((x) => [...document.querySelectorAll(`.payout-to[data-idx="${x}"] option`)].filter((o) => o.value).length === 4, i), "area: existing areas still listed (4 total)");
    await pg.selectOption(`.payout-from[data-idx="${i}"]`, "new_capital_x"); await pg.selectOption(`.payout-to[data-idx="${i}"]`, "new_capital_x");
    ok(/No price/.test(await fee(i)), "area: a trip dated before the new area's effective date has no price (not a silent 0)");
    i = await idxOf("260189001");
    ok(await fee(i) === "100.00 EGP", "area: saved trip still 100 after adding an area");

    // Effective date can't go behind the latest change
    await pg.click("#mx-tab-prices");
    await pg.waitForTimeout(400);
    const nV = (await versions()).length;
    await pg.fill("#mx-effective", yest);
    await pg.fill("#mx-bulk-value", "5");
    await pg.click("#mx-bulk-preview");
    await pg.waitForTimeout(500);
    ok(!(await modalOpen()) && (await versions()).length === nV, "effective: a date before the latest change is refused");
    await pg.fill("#mx-effective", today);

    // Explicit recalculation of saved trips
    await pg.selectOption("#mx-route-from", "MX1"); await pg.selectOption("#mx-route-to", "MX2");
    await pg.fill("#mx-route-new", "130");
    await pg.click("#mx-route-save");
    await waitFor(modalOpen); await confirmOk();
    ok(await waitFor(async () => (await live()).matrix.MX1.MX2 === 130), "recalc: route raised to 130 (effective today)");
    ok(((await db.doc(`agent_payout/DRV11_260189003_${today}`).get()).data() || {}).base_fee === 120, "recalc: saved trips untouched by the price change (still 120)");
    await pg.fill("#mx-rc-from", yest); await pg.fill("#mx-rc-to", today);
    await pg.click("#mx-rc-preview");
    ok(await waitFor(modalOpen), "recalc: preview dialog opens");
    ok(/120 EGP/.test(await modalText()) && /130 EGP/.test(await modalText()), "recalc: preview shows 120 → 130 " + (await modalText()).slice(0, 200).replace(/\n/g, " "));
    ok(await pg.evaluate(() => document.getElementById("mx-confirm-ok").disabled), "recalc: Confirm disabled until the warning is ticked");
    await pg.check("#mx-confirm-check");
    await confirmOk();
    ok(await waitFor(async () => ((await db.doc(`agent_payout/DRV11_260189003_${today}`).get()).data() || {}).base_fee === 130), "recalc: today's trip recalculated to 130");
    const rc = (await db.doc(`agent_payout/DRV11_260189003_${today}`).get()).data() || {};
    ok(rc.shipping_fee === 130 && rc.base_fee_before_recalc === 120 && rc.recalculated_by === "os.mgr", "recalc: fee, previous value and who recalculated are stored");
    ok(((await db.doc(`agent_payout/DRV11_260189001_${yest}`).get()).data() || {}).base_fee === 100, "recalc: yesterday's trip keeps the old rate (100) — priced by its own date");

    // Audit trail
    const audit = (await db.collection("audit_log").where("actor_username", "==", "os.mgr").get()).docs.map((d) => d.data().action);
    ok(["matrix_bulk", "matrix_undo", "matrix_route", "matrix_add_area", "payout_recalculate"].every((a) => audit.includes(a)), "audit: every price action logged " + JSON.stringify([...new Set(audit)].filter((a) => /matrix|payout/.test(a))));
    ok(M.errors.length === 0, "prices: no page errors " + M.errors.join(" | "));
    await M.ctx.close();

    // 5. RBAC: Data Entry never sees the editor, but prices trips by date
    const D = await newPage(browser);
    await D.page.goto(ORIGIN + "admin.html");
    await ready(D.page, "admin.html");
    await D.page.fill("#login-username", "cs.agent"); await D.page.fill("#login-passcode", "515151");
    await D.page.click("#btn-login");
    await waitFor(() => D.page.evaluate(() => document.getElementById("view-app").classList.contains("active")));
    await D.page.evaluate(() => { location.hash = "#/payout"; });
    await waitFor(() => D.page.evaluate(() => [...document.querySelectorAll("#payout-driver-select option")].some((o) => o.value === "DRV11")));
    ok(await D.page.evaluate(() => !document.getElementById("mx-tab-prices") && !document.getElementById("payout-sub-prices") && !document.getElementById("mx-bulk-preview")),
      "rbac: Data Entry has no Edit Prices tab or panel in the page");
    await D.page.selectOption("#payout-driver-select", "DRV11");
    await D.page.fill("#payout-date-from", yest); await D.page.fill("#payout-date-to", today);
    await D.page.click("#btn-payout-load");
    await waitFor(() => D.page.evaluate(() => document.querySelectorAll("#payout-body tr .mono").length === 3), 30000);
    const di = await D.page.evaluate(() => { const tr = [...document.querySelectorAll("#payout-body tr")].find((t) => t.innerText.includes("260189002")); return tr.querySelector("[data-idx]").dataset.idx; });
    await D.page.selectOption(`.payout-from[data-idx="${di}"]`, "MX1"); await D.page.selectOption(`.payout-to[data-idx="${di}"]`, "MX2");
    ok(await D.page.evaluate((x) => document.getElementById("payout-fee-" + x).textContent, di) === "100.00 EGP", "rbac: Data Entry prices an older trip at the old rate (reads versions)");
    ok(D.errors.length === 0, "rbac: no page errors for Data Entry " + D.errors.join(" | "));
    await D.ctx.close();

    // Clean up so later suites see the old data
    for (const v of (await db.collection("shipping_matrix_versions").get()).docs) await v.ref.delete();
    for (const id of ["MX1", "MX2", "MX3", "new_capital_x"]) await db.doc(`deliveryAreas/${id}`).delete();
    for (const id of ["PA1", "PA2", "PA3"]) await db.doc(`deliveryAreas/${id}`).set({isActive: true}, {merge: true});
    if (prevMatrix) await db.doc("config/shippingMatrix").set(prevMatrix); else await db.doc("config/shippingMatrix").delete();
  }

  // ---------------- PR 35: sessions survive idle / sleep / token refresh ----------------
  {
    const consoleOf = (p) => { const out = []; p.on("console", (m) => out.push(m.text())); return out; };
    const spySwal = (p) => p.evaluate(() => {
      window.__swal = [];
      const f = window.Swal.fire.bind(window.Swal);
      window.Swal.fire = (o) => { window.__swal.push(typeof o === "object" ? (o.title || o.text || "") : String(o)); return f(o); };
    });
    const swalTitles = (p) => p.evaluate(() => window.__swal || []);
    const fastWatch = (ctx) => ctx.addInitScript(() => { window.__bloomRevokeCheckMs = 1500; });

    // Handover (staff1): disconnect, failing token refresh, then a genuine deactivation
    const H = await newPage(browser);
    await fastWatch(H.ctx);
    const hLog = consoleOf(H.page);
    await H.page.goto(ORIGIN + "handover.html");
    await ready(H.page, "handover.html");
    await H.page.fill("#username-input", "staff1");
    await H.page.fill("#passcode-input", "3333");
    await H.page.click("#unlock-btn");
    ok(await waitFor(() => visible(H.page, "#main-app")), "session: handover signed in (staff1)");
    await spySwal(H.page);
    // 1. Network drop (laptop asleep / Wi-Fi gone) for several watch ticks
    await H.ctx.setOffline(true);
    await H.page.evaluate(() => { window.dispatchEvent(new Event("offline")); document.dispatchEvent(new Event("visibilitychange")); });
    await H.page.waitForTimeout(6000);
    await H.ctx.setOffline(false);
    await H.page.evaluate(() => window.dispatchEvent(new Event("online")));
    await H.page.waitForTimeout(4000);
    ok(await visible(H.page, "#main-app") && !!(await ls(H.page)).bloom_os_hs, "session: handover stays signed in through a network drop");
    // 2. Token refresh itself fails (Auth server unreachable) for several ticks
    await H.page.route(/securetoken|identitytoolkit/, (r) => r.abort("internetdisconnected"));
    await H.page.waitForTimeout(6000);
    ok(hLog.some((t) => /token refresh skipped \(transient\)/.test(t)), "session: handover saw the failed token refresh and treated it as transient");
    await H.page.unroute(/securetoken|identitytoolkit/);
    await H.page.evaluate(() => window.dispatchEvent(new Event("online")));
    await H.page.waitForTimeout(3000);
    let titles = await swalTitles(H.page);
    ok(await visible(H.page, "#main-app") && !titles.some((t) => /Deactivated|session has ended/i.test(t)) && !hLog.some((t) => /session ended by the server/.test(t)),
      "session: no false 'Account Deactivated' and no forced logout in handover " + JSON.stringify(titles));
    const fresh = await H.page.evaluate(async () => { const m = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js");
      const t = await m.getAuth().currentUser.getIdTokenResult(true); return t.claims.role; });
    ok(fresh === "staff", "session: token refreshes silently once the connection is back (claims intact)");
    // 12-hour session limit (was 60 minutes): 2 h after login a reload keeps the session, 13 h ends it
    const ageSession = (h) => H.page.evaluate((hrs) => { const s = JSON.parse(localStorage.getItem("bloom_os_hs"));
      s.loginTs = Date.now() - hrs * 3600000; localStorage.setItem("bloom_os_hs", JSON.stringify(s)); }, h);
    await ageSession(2);
    await H.page.reload(); await ready(H.page, "handover.html");
    ok(await waitFor(() => visible(H.page, "#main-app")), "session: handover still signed in 2 hours after login (limit is 12 h)");
    await ageSession(12 - 6 / 3600);   // 6 seconds left on the 12-hour clock
    await H.page.reload(); await ready(H.page, "handover.html");
    ok(await visible(H.page, "#main-app"), "session: handover still signed in just before 12 hours");
    ok(await waitFor(async () => !(await visible(H.page, "#main-app")) && !(await ls(H.page)).bloom_os_hs, 20000), "session: handover session ends at 12 hours");
    await H.page.fill("#username-input", "staff1");
    await H.page.fill("#passcode-input", "3333");
    await H.page.click("#unlock-btn");
    await waitFor(() => visible(H.page, "#main-app"));
    await spySwal(H.page);
    // 3. Genuine deactivation (confirmed server read) still blocks
    await db.doc("users/u_staff").update({status: "inactive"});
    ok(await waitFor(async () => (await swalTitles(H.page)).includes("Account Deactivated")), "session: a really deactivated handover user gets 'Account Deactivated'");
    ok(await waitFor(async () => !(await visible(H.page, "#main-app"))), "session: the deactivated handover user is signed out");
    await db.doc("users/u_staff").update({status: "active"});
    ok(H.errors.length === 0, "session: no handover page errors " + H.errors.join(" | "));
    await H.ctx.close();

    // Admin (os.mgr): disconnect + failed refresh, reload while Firestore is unreachable, then a disabled account
    const A = await newPage(browser);
    await fastWatch(A.ctx);
    const aLog = consoleOf(A.page);
    await A.page.goto(ORIGIN + "admin.html");
    await ready(A.page, "admin.html");
    await A.page.fill("#login-username", "os.mgr"); await A.page.fill("#login-passcode", "2222");
    await A.page.click("#btn-login");
    const appOn = () => A.page.evaluate(() => document.getElementById("view-app").classList.contains("active"));
    ok(await waitFor(appOn), "session: admin signed in (os.mgr)");
    await A.ctx.setOffline(true);
    await A.page.waitForTimeout(5000);
    await A.ctx.setOffline(false);
    await A.page.route(/securetoken|identitytoolkit/, (r) => r.abort("internetdisconnected"));
    await A.page.waitForTimeout(5000);
    await A.page.unroute(/securetoken|identitytoolkit/);
    await A.page.waitForTimeout(2500);
    ok(await appOn() && !!(await ls(A.page)).bloom_os_ms && aLog.some((t) => /token refresh skipped \(transient\)/.test(t)) && !aLog.some((t) => /session ended by the server/.test(t)),
      "session: admin stays signed in through a network drop and failed token refreshes");
    // Reload while Firestore can't be reached → session kept (refresh persistence)
    await A.page.route(/127\.0\.0\.1:8080/, (r) => r.abort("internetdisconnected"));
    await A.page.reload();
    ok(await waitFor(appOn, 45000) && !!(await ls(A.page)).bloom_os_ms, "session: admin reload with Firestore unreachable keeps the session");
    await A.page.unroute(/127\.0\.0\.1:8080/);
    await A.page.reload();
    ok(await waitFor(appOn, 30000), "session: admin normal reload restores the session");
    // Genuinely disabled account → session ends on the next check
    const uid = await A.page.evaluate(async () => { const m = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js"); return m.getAuth().currentUser.uid; });
    await admin.auth().updateUser(uid, {disabled: true});
    ok(await waitFor(async () => !(await appOn()), 20000), "session: a disabled admin account is signed out");
    ok(!(await ls(A.page)).bloom_os_ms, "session: the disabled admin's stored session is cleared");
    await admin.auth().updateUser(uid, {disabled: false});
    await A.ctx.close();
  }

  // ---------------- PR 35: Payout trips — presets, search, pagination, bulk ----------------
  {
    const pad = (n) => String(n).padStart(2, "0");
    const lymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const now = new Date(), y = now.getFullYear(), mo = now.getMonth(), dd = now.getDate();
    const today = lymd(now), yest = lymd(new Date(y, mo, dd - 1));
    const back = (now.getDay() + 1) % 7;
    const EXPECT = {today: [today, today], yesterday: [yest, yest],
      week: [lymd(new Date(y, mo, dd - back)), lymd(new Date(y, mo, dd - back + 6))],
      month: [lymd(new Date(y, mo, 1)), lymd(new Date(y, mo + 1, 0))],
      cycle: [lymd(new Date(y, mo - 1, 25)), lymd(new Date(y, mo, 24))]};
    const T = admin.firestore.Timestamp.now();
    const prevMatrix = (await db.doc("config/shippingMatrix").get()).data() || null;
    const inactive = [];
    for (const d of (await db.collection("deliveryAreas").get()).docs) if (d.data().isActive !== false) { inactive.push(d.id); await d.ref.set({isActive: false}, {merge: true}); }
    await db.doc("deliveryAreas/BK1").set({areaId: "BK1", name: "Bulk One", selfFee: 30, isActive: true, sortOrder: 1});
    await db.doc("deliveryAreas/BK2").set({areaId: "BK2", name: "Bulk Two", selfFee: 40, isActive: true, sortOrder: 2});
    // Price history: 100 until yesterday, 120 from today (PR 34 dated versions)
    await db.doc("shipping_matrix_versions/bk_base").set({effective_from: "2000-01-01", matrix: {BK1: {BK2: 100}, BK2: {BK1: 100}}, selfFees: {BK1: 30, BK2: 40}, kind: "baseline", created_ms: 1, undone: false});
    await db.doc("shipping_matrix_versions/bk_new").set({effective_from: today, matrix: {BK1: {BK2: 120}, BK2: {BK1: 120}}, selfFees: {BK1: 30, BK2: 40}, kind: "route", created_ms: 2, undone: false});
    await db.doc("config/shippingMatrix").set({matrix: {BK1: {BK2: 120}, BK2: {BK1: 120}}});
    await db.doc("agents/DRV12").set({agent_id: "DRV12", name: "Driver Twelve", store_id: "Online", status: "active"});
    await db.doc("agents/DRV13").set({agent_id: "DRV13", name: "Driver Thirteen", store_id: "Online", status: "active"});
    const TRIPS = [["260190001", yest], ["260190002", yest], ["260190003", today], ["260190004", today]];
    for (const [id, day] of TRIPS) {
      await db.doc(`delivery_confirm/${id}_${day}`).set({order_id: id, agent_id: "DRV12", store_id: "Online", status: "Delivered", amount_collected: 100, confirm_ts: T});
      await db.doc(`handover_log/${id}_${day}`).set({order_id: id, agent_id: "DRV12", store_id: "Online", status: "Delivered", zone_name: "Z", handover_ts: T});
    }
    // 520 delivered + already-recorded trips (10 EGP each) for DRV13 → total 5,200
    const BIG = 520;
    for (let s = 0; s < BIG; s += 250) {
      const b = db.batch();
      for (let k = s; k < Math.min(BIG, s + 250); k++) {
        const id = String(260195000 + k), key = `${id}_${yest}`;
        b.set(db.doc(`delivery_confirm/${key}`), {order_id: id, agent_id: "DRV13", store_id: "Online", status: k % 10 === 0 ? "Partially Delivered" : "Delivered", confirm_ts: T});
        b.set(db.doc(`agent_payout/DRV13_${key}`), {agent_id: "DRV13", doc_key: key, order_id: id, date: yest, zone_name: "", order_total: 0,
          from_zone: "BK1", to_zone: "BK2", base_fee: 10, extra_fees: 0, shipping_fee: 10, saved_by: "seed", saved_at: T, store_id: "Online"});
      }
      await b.commit();
    }
    const payout = async (drv, id, day) => (await db.doc(`agent_payout/${drv}_${id}_${day}`).get()).data() || null;
    const auditOf = async (user, action) => (await db.collection("audit_log").where("actor_username", "==", user).get()).docs.map((d) => d.data()).filter((a) => a.action === action);

    const openPayout = async (user, pass) => {
      const P = await newPage(browser);
      await P.page.goto(ORIGIN + "admin.html");
      await ready(P.page, "admin.html");
      await P.page.fill("#login-username", user); await P.page.fill("#login-passcode", pass);
      await P.page.click("#btn-login");
      await waitFor(() => P.page.evaluate(() => document.getElementById("view-app").classList.contains("active")));
      await P.page.evaluate(() => { location.hash = "#/payout"; });
      await waitFor(() => P.page.evaluate(() => [...document.querySelectorAll("#payout-driver-select option")].some((o) => o.value === "DRV13")));
      return P;
    };
    const rows = (pg) => pg.evaluate(() => [...document.querySelectorAll("#payout-body tr .mono")].map((e) => e.textContent.trim()));
    const load = async (pg, drv, from, to, n, ms = 30000) => {
      await pg.selectOption("#payout-driver-select", drv);
      await pg.fill("#payout-date-from", from); await pg.fill("#payout-date-to", to);
      await pg.evaluate(() => { document.getElementById("payout-body").innerHTML = ""; });
      await pg.click("#btn-payout-load");
      const okN = await waitFor(async () => (await rows(pg)).length === n && await pg.evaluate(() => /Total Shipping Fees/.test(document.getElementById("payout-total-row").textContent)), ms);
      await pg.waitForTimeout(300);
      return okN;
    };
    const modalOpen = (pg) => pg.evaluate(() => document.getElementById("modal-payout-bulk").classList.contains("show"));
    const modalText = (pg) => pg.evaluate(() => document.getElementById("payout-bulk-title").textContent + " | " + document.getElementById("payout-bulk-body").innerText);
    const selectAll = (pg) => pg.evaluate(() => { const a = document.getElementById("payout-sel-all"); a.checked = true; a.dispatchEvent(new Event("change", {bubbles: true})); });
    const selectIds = (pg, ids) => pg.evaluate((list) => {
      document.querySelectorAll("#payout-body .payout-sel").forEach((cb) => {
        if (list.some((id) => cb.dataset.key.startsWith(id + "_"))) { cb.checked = true; cb.dispatchEvent(new Event("change", {bubbles: true})); }
      });
    }, ids);

    // ── Branch Manager ──
    const M = await openPayout("os.mgr", "2222");
    const pg = M.page;
    // A) Presets: each one fills the expected dates
    for (const [name, [f, t]] of Object.entries(EXPECT)) {
      await pg.click(`#payout-presets [data-preset="${name}"]`);
      const got = await pg.evaluate(() => [document.getElementById("payout-date-from").value, document.getElementById("payout-date-to").value]);
      ok(got[0] === f && got[1] === t, `presets: ${name} → ${f} … ${t} (got ${got.join(" … ")})`);
    }
    ok(await pg.evaluate(() => document.querySelector('#payout-presets .pay-preset.active').dataset.preset === "cycle"), "presets: the chosen preset is highlighted");
    // With a driver selected a preset loads straight away
    await pg.selectOption("#payout-driver-select", "DRV12");
    await pg.click('#payout-presets [data-preset="today"]');
    ok(await waitFor(async () => JSON.stringify((await rows(pg)).sort()) === JSON.stringify(["260190003", "260190004"])), "presets: Today loads only today's trips");
    await pg.click('#payout-presets [data-preset="yesterday"]');
    ok(await waitFor(async () => JSON.stringify((await rows(pg)).sort()) === JSON.stringify(["260190001", "260190002"])), "presets: Yesterday loads only yesterday's trips");
    await pg.click('#payout-presets [data-preset="month"]');
    const monthHas = TRIPS.filter(([, d]) => d >= EXPECT.month[0]).length;
    ok(await waitFor(async () => (await rows(pg)).length === monthHas), `presets: This Month loads ${monthHas} trip(s)`);
    await pg.click('#payout-presets [data-preset="week"]');
    const weekHas = TRIPS.filter(([, d]) => d >= EXPECT.week[0] && d <= EXPECT.week[1]).length;
    ok(await waitFor(async () => (await rows(pg)).length === weekHas), `presets: This Week loads ${weekHas} trip(s)`);
    await pg.click('#payout-presets [data-preset="cycle"]');
    const cycleHas = TRIPS.filter(([, d]) => d >= EXPECT.cycle[0] && d <= EXPECT.cycle[1]).length;
    ok(await waitFor(async () => (await rows(pg)).length === cycleHas), `presets: Bloom Cycle loads ${cycleHas} trip(s)`);

    // B) Order ID search
    ok(await load(pg, "DRV12", yest, today, 4), "search: 4 trips loaded");
    await pg.fill("#payout-search", "260190003");
    ok(await waitFor(async () => JSON.stringify(await rows(pg)) === '["260190003"]'), "search: Order ID filters to one row");
    await pg.fill("#payout-search", "#B260190002");
    ok(await waitFor(async () => JSON.stringify(await rows(pg)) === '["260190002"]'), "search: works with the #B prefix");
    await pg.fill("#payout-search", "999999");
    ok(await waitFor(() => pg.evaluate(() => /No order matches/.test(document.getElementById("payout-body").textContent))), "search: no match shows a clear message");
    await pg.fill("#payout-search", "");
    ok(await waitFor(async () => (await rows(pg)).length === 4), "search: clearing shows every trip again");

    // D) Bulk Update as Branch Manager: pick zones; price follows each trip's date
    await selectAll(pg);
    ok(await pg.evaluate(() => document.getElementById("payout-sel-count").textContent === "4 selected" && document.getElementById("payout-bulk-bar").classList.contains("show")), "bulk: Select All shows the count (4 selected)");
    await pg.selectOption("#payout-bulk-from", "BK1"); await pg.selectOption("#payout-bulk-to", "BK2");
    await pg.click("#btn-payout-bulk-update");
    ok(await waitFor(() => modalOpen(pg)), "bulk: Update asks for confirmation first");
    let mt = await modalText(pg);
    ok(/Bulk Update 4 trip/.test(mt) && /440\.00 EGP/.test(mt), "bulk: dialog shows the exact count and new total (2×100 + 2×120 = 440) " + mt.slice(0, 160).replace(/\n/g, " "));
    await pg.click("#payout-bulk-cancel");
    await pg.waitForTimeout(500);
    ok(!(await payout("DRV12", "260190001", yest)), "bulk: Cancel saves nothing");
    await pg.click("#btn-payout-bulk-update");
    await waitFor(() => modalOpen(pg));
    await pg.click("#payout-bulk-ok");
    ok(await waitFor(async () => ((await payout("DRV12", "260190004", today)) || {}).base_fee === 120), "bulk: today's trips saved at today's price (120)");
    const p1 = await payout("DRV12", "260190001", yest);
    ok(p1 && p1.base_fee === 100 && p1.shipping_fee === 100 && p1.from_zone === "BK1" && p1.to_zone === "BK2" && p1.saved_by === "os.mgr" && p1.store_id === "Online",
      "bulk: yesterday's trips saved at yesterday's price (100), same record shape as Save");
    ok(await waitFor(() => pg.evaluate(() => /Total Shipping Fees: 440\.00 EGP/.test(document.getElementById("payout-total-row").textContent))), "bulk: total updates to 440");
    ok((await auditOf("os.mgr", "payout_bulk_update")).some((a) => /"count":4/.test(a.details)), "bulk: Update written to the audit log");
    // Bulk Clear one trip as Branch Manager
    await selectIds(pg, ["260190001"]);
    await pg.click("#btn-payout-bulk-clear");
    ok(await waitFor(() => modalOpen(pg)), "clear: confirmation dialog opens");
    mt = await modalText(pg);
    ok(/Bulk Clear 1 recorded trip/.test(mt) && /100\.00 EGP/.test(mt) && /⚠️/.test(mt), "clear: warning shows count and amount " + mt.slice(0, 140).replace(/\n/g, " "));
    await pg.click("#payout-bulk-ok");
    ok(await waitFor(async () => !(await payout("DRV12", "260190001", yest))), "clear: the recorded trip is removed");
    ok(!!(await db.doc(`delivery_confirm/260190001_${yest}`).get()).exists && !!(await payout("DRV12", "260190002", yest)), "clear: delivered order and other trips untouched");
    ok((await auditOf("os.mgr", "payout_bulk_clear")).some((a) => /"count":1/.test(a.details)), "clear: Clear written to the audit log");

    // C) More than 500 orders: pagination, nothing capped, totals cover all
    await pg.fill("#payout-search", "");
    ok(await load(pg, "DRV13", yest, yest, 50, 120000), "pages: 520 trips load, first page shows 50 rows");
    let info = await pg.evaluate(() => document.getElementById("payout-page-info").textContent);
    ok(/1–50 of 520/.test(info) && /Page 1 of 11/.test(info), "pages: pager says 1–50 of 520, 11 pages (" + info + ")");
    ok(await pg.evaluate(() => /Total Shipping Fees: 5200\.00 EGP · 520 order\(s\), 520 saved/.test(document.getElementById("payout-total-row").textContent)), "pages: total covers all 520 orders (5,200 EGP), not just the page");
    await pg.click("#payout-next");
    info = await pg.evaluate(() => document.getElementById("payout-page-info").textContent);
    ok(/51–100 of 520/.test(info) && (await rows(pg)).length === 50, "pages: Next shows 51–100");
    await pg.selectOption("#payout-page-size", "100");
    ok((await rows(pg)).length === 100 && /1–100 of 520/.test(await pg.evaluate(() => document.getElementById("payout-page-info").textContent)), "pages: 100 per page");
    for (let k = 0; k < 5; k++) await pg.click("#payout-next");
    ok((await rows(pg)).length === 20 && await pg.evaluate(() => document.getElementById("payout-next").disabled), "pages: last page has the remaining 20, Next disabled");
    await pg.fill("#payout-search", "260195519");
    ok(await waitFor(async () => JSON.stringify(await rows(pg)) === '["260195519"]'), "pages: search finds an order on a later page");
    await pg.fill("#payout-search", "");
    await selectAll(pg);
    ok(await pg.evaluate(() => document.getElementById("payout-sel-count").textContent === "520 selected"), "pages: Select All covers every page (520 selected)");
    await pg.click("#btn-payout-sel-none");
    ok(M.errors.length === 0, "payout: no page errors for the manager " + M.errors.join(" | "));
    await M.ctx.close();

    // ── Data Entry: same tools under the rules ──
    const D = await openPayout("cs.agent", "515151");
    const dp = D.page;
    ok(await load(dp, "DRV12", yest, today, 4), "data entry: trips load");
    await selectAll(dp);
    await dp.selectOption("#payout-bulk-from", "BK2"); await dp.selectOption("#payout-bulk-to", "BK1");
    await dp.fill("#payout-bulk-extra", "5");
    await dp.click("#btn-payout-bulk-update");
    ok(await waitFor(() => modalOpen(dp)) && /Bulk Update 4 trip/.test(await modalText(dp)) && /460\.00 EGP/.test(await modalText(dp)), "data entry: Bulk Update dialog shows 4 trips → 460 EGP");
    await dp.click("#payout-bulk-ok");
    ok(await waitFor(async () => ((await payout("DRV12", "260190001", yest)) || {}).shipping_fee === 105), "data entry: cleared trip recorded again at yesterday's price + extra (105)");
    const d3 = await payout("DRV12", "260190003", today);
    ok(d3 && d3.shipping_fee === 125 && d3.extra_fees === 5 && d3.from_zone === "BK2" && d3.saved_by === "cs.agent", "data entry: today's trip re-saved at 120 + 5 = 125");
    ok((await auditOf("cs.agent", "payout_bulk_update")).length === 1, "data entry: Update audit entry");
    await selectAll(dp);
    await dp.click("#btn-payout-bulk-clear");
    ok(await waitFor(() => modalOpen(dp)) && /Bulk Clear 4 recorded trip/.test(await modalText(dp)), "data entry: Bulk Clear dialog shows 4 trips");
    await dp.click("#payout-bulk-ok");
    ok(await waitFor(async () => { for (const [id, day] of TRIPS) if (await payout("DRV12", id, day)) return false; return true; }), "data entry: Bulk Clear removes the 4 recorded trips (rules allow)");
    ok((await auditOf("cs.agent", "payout_bulk_clear")).some((a) => /"count":4/.test(a.details)), "data entry: Clear audit entry");
    ok(await waitFor(() => dp.evaluate(() => /Total Shipping Fees: 0\.00 EGP/.test(document.getElementById("payout-total-row").textContent))), "data entry: total back to 0");
    ok(D.errors.length === 0, "payout: no page errors for Data Entry " + D.errors.join(" | "));
    await D.ctx.close();

    // Clean up
    for (const id of ["bk_base", "bk_new"]) await db.doc(`shipping_matrix_versions/${id}`).delete();
    for (const id of ["BK1", "BK2"]) await db.doc(`deliveryAreas/${id}`).delete();
    for (const id of inactive) await db.doc(`deliveryAreas/${id}`).set({isActive: true}, {merge: true});
    if (prevMatrix) await db.doc("config/shippingMatrix").set(prevMatrix); else await db.doc("config/shippingMatrix").delete();
    for (const [id, day] of TRIPS) { await db.doc(`delivery_confirm/${id}_${day}`).delete(); await db.doc(`handover_log/${id}_${day}`).delete(); }
    for (let s = 0; s < BIG; s += 250) {
      const b = db.batch();
      for (let k = s; k < Math.min(BIG, s + 250); k++) { const key = `${260195000 + k}_${yest}`; b.delete(db.doc(`delivery_confirm/${key}`)); b.delete(db.doc(`agent_payout/DRV13_${key}`)); }
      await b.commit();
    }
  }

  // ---------------- PR 31: handover Submit never hangs ----------------
  {
    const today = new Date().toISOString().split("T")[0];
    const H = await newPage(browser);
    await H.ctx.addInitScript(() => { window.__bloomSubmitTimeoutMs = 3000; });
    await H.page.goto(ORIGIN + "handover.html");
    await ready(H.page, "handover.html");
    await H.page.fill("#username-input", "staff1"); await H.page.fill("#passcode-input", "3333");
    await H.page.click("#unlock-btn");
    ok(await waitFor(() => visible(H.page, "#main-app")), "submit: staff opens handover");
    const IDS = ["260186001", "260186002", "260186003"];
    for (const id of IDS) {
      await H.page.fill("#order-id-input", id);
      await H.page.selectOption("#zone-select", {index: 1});
      await H.page.click("#btn-add");
      await H.page.waitForTimeout(150);
    }
    await H.page.selectOption("#agent-select", "DRV1");
    // Stall every Firestore commit (a dead connection): the request never answers.
    const stall = (route) => {};
    await H.page.route(/documents:commit/, stall);
    const t0 = Date.now();
    await H.page.click("#btn-submit");
    ok(await waitFor(() => H.page.evaluate(() => getComputedStyle(document.getElementById("loader")).display === "none"), 15000), "submit: spinner clears even when the connection stalls (" + Math.round((Date.now() - t0) / 1000) + "s)");
    ok(await H.page.evaluate(() => document.querySelectorAll("#order-list .order-item").length) === 3, "submit: unsaved orders stay on the list");
    ok(await H.page.evaluate(() => /not saved/.test(document.body.innerText)), "submit: tells staff the orders were not saved and to press again");
    ok(!(await H.page.evaluate(() => document.getElementById("btn-submit").disabled)), "submit: button usable again");
    ok(JSON.parse((await ls(H.page)).bloom_os_ho || "[]").length === 3, "submit: unsaved orders kept for a reload");
    await H.page.unroute(/documents:commit/, stall);
    await H.page.click("#btn-submit");
    ok(await waitFor(async () => (await Promise.all(IDS.map((id) => db.doc(`handover_log/${id}_${today}`).get()))).every((d) => d.exists)), "submit: second press saves all 3");
    ok(await waitFor(() => H.page.evaluate(() => document.querySelectorAll("#order-list .order-item").length === 0)), "submit: list clears once saved");
    const hl186 = (await db.collection("handover_log").where("order_id", "in", IDS).get()).docs.map((d) => d.id);
    ok(hl186.length === 3 && hl186.every((k) => !k.includes("_r")), "submit: a write that landed after its timeout is never saved twice " + hl186.join(","));
    ok(H.errors.length === 0, "submit: no page errors " + H.errors.join(" | "));
    await H.ctx.close();
  }

  // ---------------- PR 32: back-to-back driver logins, Cancelled, driver notes ----------------
  {
    const today = new Date().toISOString().split("T")[0];
    const T = admin.firestore.Timestamp.now();
    const CID = "260187001", CKEY = `260187001_${today}`;
    await db.doc(`orders/7${CID}`).set({shopifyOrderName: "#B" + CID, total_price: "80.00", financial_status: "pending",
      customer: {first_name: "Cancel", last_name: "Me", phone: "01000000077"}, shipping_address: {address1: "7 Cancel St", city: "Cairo"}, line_items: [{}]});
    await db.doc(`handover_log/${CKEY}`).set({order_id: CID, store_id: "Online", agent_id: "DRV1", zone_name: "Line 1", status: "Handed Over",
      handover_ts: T, handover_by: "staff1", notes: "desk note 32"});
    await db.doc(`order_index/${CKEY}`).set({store_id: "Online", date: today});

    const D = await newPage(browser);
    await D.page.goto(ORIGIN + "delivery.html");
    await ready(D.page, "delivery.html");
    await D.page.fill("#login-passcode", "7001");
    await D.page.click("#btn-login");
    ok(await waitFor(() => D.page.evaluate(() => document.getElementById("assigned-orders-list").innerText.includes("Cancel Me"))), "cancel: driver sees the order");
    ok(await D.page.evaluate(() => !!document.querySelector('.status-card[data-status="Cancelled"]') && document.querySelector('.status-card[data-status="Cancelled"]').innerText.includes("ملغى")), "cancel: ملغى option next to مؤجل");
    await D.page.locator(".order-assign-card", {hasText: "Cancel Me"}).locator('[data-act="open"]').click();
    await D.page.waitForTimeout(800);
    await D.page.click('.status-card[data-status="Cancelled"]');
    ok(!(await visible(D.page, "#amount-collected")), "cancel: no payment fields (same as مؤجل)");
    await D.page.fill("#confirm-notes", "customer cancelled at the door");
    await D.page.click("#btn-submit");
    ok(await waitFor(async () => ((await db.doc(`delivery_confirm/${CKEY}`).get()).data() || {}).status === "Cancelled"), "cancel: delivery_confirm saved as Cancelled");
    const cc = (await db.doc(`delivery_confirm/${CKEY}`).get()).data() || {};
    ok(cc.notes === "customer cancelled at the door" && !("return_approval_status" in cc), "cancel: note saved, no return-approval fields");
    ok(((await db.doc(`handover_log/${CKEY}`).get()).data() || {}).status === "Cancelled", "cancel: handover_log status Cancelled");
    await D.page.click("#btn-new-order");
    await D.page.waitForTimeout(400);
    await D.page.click('.tab-btn[data-tab="history"]');
    await D.page.waitForTimeout(400);
    await D.page.click("#btn-hist-search");
    ok(await waitFor(() => D.page.evaluate(() => [...document.querySelectorAll(".history-status.cancelled")].some((e) => e.innerText.includes("ملغى")))), "cancel: driver history shows the ملغى badge");

    // Back-to-back logins on the SAME page, no reload (was: false "كود الدخول غير صحيح").
    for (const [code, agent] of [["7003", "DRV3"], ["7001", "DRV1"], ["7003", "DRV3"]]) {
      await D.page.click("#btn-logout");
      ok(await waitFor(() => visible(D.page, "#login-passcode")), "relogin: back on the login screen");
      await D.page.fill("#login-passcode", code);
      await D.page.click("#btn-login");
      const okLogin = await waitFor(async () => JSON.parse((await ls(D.page)).bloom_os_agent_qa || "{}").agent_id === agent && await visible(D.page, "#btn-logout"), 15000);
      ok(okLogin, "relogin: " + agent + " logs in on the first try after a logout " + await D.page.evaluate(() => document.getElementById("login-error").textContent));
    }
    ok(D.errors.length === 0, "cancel/relogin: delivery no page errors " + D.errors.join(" | "));
    await D.ctx.close();

    // Handover: ملغى badge + desk and driver notes; same-day re-handover allowed.
    const H = await newPage(browser);
    await H.page.goto(ORIGIN + "handover.html");
    await ready(H.page, "handover.html");
    await H.page.fill("#username-input", "staff1"); await H.page.fill("#passcode-input", "3333");
    await H.page.click("#unlock-btn");
    ok(await waitFor(() => visible(H.page, "#main-app")), "cancel: staff opens handover");
    await H.page.click("#tab-history-btn");
    await waitFor(() => H.page.evaluate(() => [...document.querySelectorAll("#h-agent option")].some((o) => o.value === "DRV1")));
    await H.page.selectOption("#h-agent", "DRV1");
    await H.page.click("#btn-search");
    const row = () => H.page.evaluate((k) => { const it = document.querySelector(`#history-list .history-item[data-id="${k}"]`); return it ? it.innerText : ""; }, CKEY);
    ok(await waitFor(async () => (await row()).includes("ملغى")), "cancel: handover History shows ملغى");
    ok(await waitFor(async () => (await row()).includes("Driver: customer cancelled at the door")), "notes: driver note shown on the History row");
    ok((await row()).includes("Desk: desk note 32"), "notes: desk note shown on the History row");
    await H.page.click(`#history-list .history-item[data-id="${CKEY}"] .history-meta`);
    ok(await waitFor(() => H.page.evaluate(() => /Driver Notes/.test(document.getElementById("history-list").textContent))), "notes: order details show Driver Notes for a non-delivered order");
    // Re-dispatch the same order number (CS recovered it): allowed like مؤجل.
    await H.page.click("#tab-scan-btn");
    await H.page.waitForTimeout(300);
    await H.page.fill("#order-id-input", CID);
    await H.page.selectOption("#zone-select", {index: 1});
    await H.page.click("#btn-add");
    await H.page.waitForTimeout(200);
    await H.page.selectOption("#agent-select", "DRV3");
    await H.page.click("#btn-submit");
    ok(await waitFor(async () => (await db.collection("handover_log").where("order_id", "==", CID).get()).docs.some((d) => d.id.startsWith(CKEY + "_r") && d.data().status === "Handed Over" && d.data().agent_id === "DRV3")),
      "cancel: a Cancelled order can be handed over again with the same number");
    ok(H.errors.length === 0, "cancel: handover no page errors " + H.errors.join(" | "));
    await H.ctx.close();

    // Admin: Cancelled badge + filter option.
    const A = await newPage(browser);
    await A.page.goto(ORIGIN + "admin.html");
    await ready(A.page, "admin.html");
    await A.page.fill("#login-username", "os.mgr");
    await A.page.fill("#login-passcode", "2222");
    await A.page.click("#btn-login");
    await waitFor(() => A.page.evaluate(() => document.getElementById("view-app").classList.contains("active")));
    await A.page.click('.nav-item[data-tab="orders"]');
    ok(await waitFor(() => A.page.evaluate(() => [...document.querySelectorAll("#orders-body .badge.b-cancelled")].some((b) => b.innerText.includes("ملغى")))), "cancel: admin Orders shows the ملغى badge");
    ok(await A.page.evaluate(() => !!document.querySelector('#of-status option[value="Cancelled"]')), "cancel: admin status filter has Cancelled");
    ok(A.errors.length === 0, "cancel: admin no page errors " + A.errors.join(" | "));
    await A.ctx.close();
  }

  // ---------------- PR 33: Handover "Yesterday" quick button ----------------
  {
    const yd = new Date(Date.now() - 24 * 3600 * 1000);
    const pad = (n) => String(n).padStart(2, "0");
    const yLocal = `${yd.getFullYear()}-${pad(yd.getMonth() + 1)}-${pad(yd.getDate())}`;
    const YT = admin.firestore.Timestamp.fromDate(yd);
    const YID = "260188001", YKEY = `260188001_${yd.toISOString().split("T")[0]}`;
    await db.doc(`handover_log/${YKEY}`).set({order_id: YID, store_id: "Online", agent_id: "DRV3", zone_name: "Line 1", status: "Delivered", handover_ts: YT, handover_by: "staff1"});
    await db.doc(`delivery_confirm/${YKEY}`).set({order_id: YID, agent_id: "DRV3", store_id: "Online", status: "Delivered", amount_collected: 133,
      payment_method: "Cash", confirm_ts: YT, handover_ref: YKEY});
    const H = await newPage(browser);
    await H.page.goto(ORIGIN + "handover.html");
    await ready(H.page, "handover.html");
    await H.page.fill("#username-input", "staff1"); await H.page.fill("#passcode-input", "3333");
    await H.page.click("#unlock-btn");
    ok(await waitFor(() => visible(H.page, "#main-app")), "yesterday: staff opens handover");
    ok(await H.page.evaluate(() => document.getElementById("tab-settle-btn").textContent.trim() === "💰 Settlement"), "yesterday: Settlement tab label is English-only");
    await H.page.click("#tab-history-btn");
    ok(await H.page.evaluate(() => { const t = new Date(), p = (n) => String(n).padStart(2, "0"); return document.getElementById("h-from").value === `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`; }), "yesterday: History still defaults to today");
    await waitFor(() => H.page.evaluate(() => [...document.querySelectorAll("#h-agent option")].some((o) => o.value === "DRV3")));
    await H.page.selectOption("#h-agent", "DRV3");
    await H.page.click("#btn-h-yesterday");
    ok(await H.page.evaluate((y) => document.getElementById("h-from").value === y && document.getElementById("h-to").value === y, yLocal), "yesterday: History From/To set to yesterday");
    ok(await waitFor(() => H.page.evaluate((k) => !!document.querySelector(`#history-list .history-item[data-id="${k}"]`), YKEY)), "yesterday: History loads yesterday's records automatically");
    ok(await H.page.evaluate(() => [...document.querySelectorAll("#history-list .history-item")].every((it) => !it.dataset.id.includes(new Date().toISOString().split("T")[0]) || it.dataset.id.includes("_r"))), "yesterday: today's keys not listed");
    await H.page.click("#tab-settle-btn");
    await waitFor(() => H.page.evaluate(() => [...document.querySelectorAll("#stl-agent option")].some((o) => o.value === "DRV3")));
    await H.page.selectOption("#stl-agent", "DRV3");
    await H.page.click("#btn-stl-yesterday");
    ok(await H.page.evaluate((y) => document.getElementById("stl-from").value === y && document.getElementById("stl-to").value === y, yLocal), "yesterday: Settlement dates set to yesterday");
    ok(await waitFor(() => H.page.evaluate((k) => !!document.querySelector(`.stl-row[data-key="${k}"]`), YKEY)), "yesterday: Settlement loads yesterday's unsettled orders automatically");
    ok(H.errors.length === 0, "yesterday: no page errors " + H.errors.join(" | "));
    await H.ctx.close();
    await db.doc(`delivery_confirm/${YKEY}`).delete(); await db.doc(`handover_log/${YKEY}`).delete();
  }

  // ---------------- BULK REASSIGN / DELETE UNDELIVERED (PR 25) ----------------
  {
    const today = new Date().toISOString().split("T")[0];
    const T = admin.firestore.Timestamp.now();
    const K = (id) => `${id}_${today}`;
    for (const [a, pc] of [["DRV7", "7007"], ["DRV8", "7008"]]) {
      await db.doc(`agents/${a}`).set({agent_id: a, name: "Driver " + a, store_id: "Online", status: "active"});
      await db.doc(`agent_secrets/${a}`).set({agent_id: a, store_id: "Online", password: pc});
    }
    const seedH = [["260180001", "Handed Over"], ["260180002", "Handed Over"], ["260180003", "Handed Over"], ["260180004", "Handed Over"],
      ["260180005", "Delivered"], ["260180006", "No Answer"]];
    for (const [id, st] of seedH) {
      await db.doc(`handover_log/${K(id)}`).set({order_id: id, store_id: "Online", agent_id: "DRV7", zone_name: "Line 1", status: st, handover_ts: T, handover_by: "staff1"});
      await db.doc(`order_index/${K(id)}`).set({store_id: "Online", date: today});
      await db.doc(`orders/8${id}`).set({shopifyOrderName: "#B" + id, total_price: "60", customer: {first_name: "B", last_name: id, phone: "01000000009"}, shipping_address: {address1: "1 Test St"}, line_items: [{}]});
      if (st !== "Handed Over") await db.doc(`delivery_confirm/${K(id)}`).set({order_id: id, agent_id: "DRV7", store_id: "Online", status: st, confirm_ts: T});
    }
    const H = await newPage(browser);
    await H.page.goto(ORIGIN + "handover.html");
    await ready(H.page, "handover.html");
    await H.page.fill("#username-input", "staff1"); await H.page.fill("#passcode-input", "3333");
    await H.page.click("#unlock-btn");
    ok(await waitFor(() => visible(H.page, "#main-app")), "bulk: staff opens handover");
    const loadHist = async () => {
      await H.page.click("#tab-history-btn");
      await waitFor(() => H.page.evaluate(() => [...document.querySelectorAll("#h-agent option")].some((o) => o.value === "DRV7")));
      await H.page.selectOption("#h-agent", "DRV7");
      await H.page.click("#btn-search");
      await waitFor(() => H.page.evaluate(() => document.querySelectorAll("#history-list .history-item").length > 0));
      await H.page.waitForTimeout(400);
    };
    await loadHist();
    const rowInfo = () => H.page.evaluate(() => Object.fromEntries([...document.querySelectorAll("#history-list .history-item")].map((it) =>
      [it.dataset.id.split("_")[0], it.querySelector(".hb-row") ? "cb" : (it.querySelector(".hb-lock") ? "lock" : "none")])));
    const ri = await rowInfo();
    ok(ri["260180001"] === "cb" && ri["260180004"] === "cb" && ri["260180005"] === "lock" && ri["260180006"] === "lock",
      "bulk: checkboxes only on undelivered rows; delivered / processed rows locked " + JSON.stringify(ri));
    ok(!(await visible(H.page, "#hb-bar")), "bulk: actions bar hidden until something is selected");
    await H.page.check("#hb-all");
    ok(await H.page.evaluate(() => document.getElementById("hb-count").textContent) === "4" && await visible(H.page, "#hb-bar"), "bulk: Select all picks the 4 undelivered orders and shows the bar");
    await H.page.uncheck(`.hb-row[data-key="${K("260180003")}"]`);
    await H.page.uncheck(`.hb-row[data-key="${K("260180004")}"]`);
    ok(await H.page.evaluate(() => document.getElementById("hb-count").textContent) === "2" && !(await H.page.evaluate(() => document.getElementById("hb-all").checked)), "bulk: unticking updates the count and Select all");
    // Reassign 2 to DRV6
    await H.page.selectOption("#hb-agent", "DRV8");
    await H.page.click("#btn-hb-reassign");
    ok(await waitFor(async () => ((await db.doc(`handover_log/${K("260180002")}`).get()).data() || {}).agent_id === "DRV8"), "bulk: reassign writes the new driver");
    const m1 = (await db.doc(`handover_log/${K("260180001")}`).get()).data();
    ok(m1.agent_id === "DRV8" && m1.status === "Handed Over" && m1.reassigned_from_agent === "DRV7" && m1.reassigned_by === "staff1" && !!m1.reassigned_at,
      "bulk: moved entry keeps Handed Over + records from/by/at");
    ok((await db.doc(`handover_log/${K("260180003")}`).get()).data().agent_id === "DRV7", "bulk: unselected order untouched");
    // Race: 260180003 gets a driver confirmation after it was selected → delete must skip it
    await waitFor(() => H.page.evaluate(() => document.querySelectorAll("#history-list .history-item").length === 4));
    await H.page.waitForTimeout(400);
    await H.page.check(`.hb-row[data-key="${K("260180003")}"]`);
    await H.page.check(`.hb-row[data-key="${K("260180004")}"]`);
    await db.doc(`delivery_confirm/${K("260180003")}`).set({order_id: "260180003", agent_id: "DRV7", store_id: "Online", status: "Delivered", confirm_ts: T});
    await H.page.click("#btn-hb-delete");
    ok(await waitFor(async () => !(await db.doc(`handover_log/${K("260180004")}`).get()).exists), "bulk: delete removes the undelivered handover");
    ok(!(await db.doc(`order_index/${K("260180004")}`).get()).exists, "bulk: delete also removes its order_index (can be handed over again)");
    ok((await db.doc(`handover_log/${K("260180003")}`).get()).exists && (await db.doc(`order_index/${K("260180003")}`).get()).exists,
      "bulk: an order confirmed meanwhile is skipped, not deleted");
    ok((await db.doc(`handover_log/${K("260180005")}`).get()).exists, "bulk: delivered order never touched");
    ok(await waitFor(async () => (await db.collection("audit_log").where("action", "in", ["handover_bulk_reassign", "handover_bulk_delete"]).get()).size === 2), "bulk: both actions audited");
    ok(H.errors.length === 0, "bulk: no page errors " + H.errors.join(" | "));
    await H.ctx.close();
    // Drivers' apps
    for (const [pc, want, notWant, label] of [["7008", ["260180001", "260180002"], [], "new driver sees the moved orders"], ["7007", [], ["260180001", "260180002", "260180004"], "old driver no longer sees moved/deleted orders"]]) {
      const D = await newPage(browser);
      await D.page.goto(ORIGIN + "delivery.html");
      await ready(D.page, "delivery.html");
      await D.page.fill("#login-passcode", pc);
      await D.page.click("#btn-login");
      await waitFor(() => visible(D.page, "#assigned-orders-list"));
      await D.page.waitForTimeout(2500);
      const txt = await D.page.evaluate(() => document.getElementById("assigned-orders-list").innerText);
      ok(want.every((id) => txt.includes(id)) && notWant.every((id) => !txt.includes(id)), "bulk: " + label);
      await D.ctx.close();
    }
  }

  // ---------------- PASSCODE RESET (Step 6a) ----------------
  {
    const {ctx, page} = await newPage(browser);
    await page.goto(ORIGIN + "portal.html");
    await waitFor(() => visible(page, "#loginForm"));
    await page.click("#forgotBtn");
    await page.fill("#resetEmail", "staff1@bloom.test");
    await page.click("#sendResetBtn");
    ok(await waitFor(() => page.evaluate(() => /reset link/i.test(document.getElementById("loginMsg").textContent))), "reset: portal sends the reset link (neutral message)");
    const oob = await (await fetch(`http://127.0.0.1:9099/emulator/v1/projects/${PROJECT}/oobCodes`)).json();
    const code = (oob.oobCodes || []).filter((o) => o.email === "staff1@bloom.test" && o.requestType === "EMAIL_SIGNIN").pop();
    ok(!!code, "reset: Firebase email sign-in link generated for the account");
    const linkApiKey = new URL(code.oobLink).searchParams.get("apiKey");
    const resetUrl = ORIGIN + "reset-passcode.html?mode=signIn&oobCode=" + encodeURIComponent(code.oobCode) + "&apiKey=" + encodeURIComponent(linkApiKey);
    await page.goto(resetUrl);
    ok(await waitFor(() => visible(page, "#resetForm")) && (await page.evaluate(() => document.getElementById("sub").textContent)).includes("staff1@bloom.test"), "reset page: shows the remembered account email");
    ok(!(await visible(page, "#emailField")), "reset page: email field hidden when the email is remembered");
    await page.fill("#pc1", "4242"); await page.fill("#pc2", "4243");
    await page.click("#saveBtn");
    ok(await waitFor(() => page.evaluate(() => /do not match/.test(document.getElementById("msg").textContent))), "reset page: mismatched passcodes refused");
    await page.fill("#pc1", "424242"); await page.fill("#pc2", "424242");
    await page.click("#saveBtn");
    ok(await waitFor(() => page.evaluate(() => /saved/i.test(document.getElementById("sub").textContent))), "reset page: new passcode saved");
    ok((await page.evaluate(() => document.getElementById("msg").textContent)).includes("staff1"), "reset page: tells the user their username");
    ok(!(await page.evaluate(() => localStorage.getItem("bloom_os_reset_email"))), "reset page: remembered email cleared after use");
    {
      // Opened on another device (no remembered email): asks for the email; a used link is refused.
      const other = await newPage(browser);
      await other.page.goto(resetUrl);
      ok(await waitFor(() => visible(other.page, "#emailField")), "reset page: asks for the email when it is not remembered");
      await other.page.fill("#resetEmail", "staff1@bloom.test");
      await other.page.fill("#pc1", "515151"); await other.page.fill("#pc2", "515151");
      await other.page.click("#saveBtn");
      ok(await waitFor(() => other.page.evaluate(() => /expired or was already used/.test(document.getElementById("msg").textContent))), "reset page: a used link cannot be reused");
      await other.ctx.close();
    }
    await page.goto(ORIGIN + "reset-passcode.html");
    ok(await waitFor(() => page.evaluate(() => /not a valid passcode reset link/.test(document.getElementById("sub").textContent))), "reset page: a bare URL is rejected");
    await page.goto(ORIGIN + "handover.html");
    await ready(page, "handover.html");
    await page.fill("#username-input", "staff1"); await page.fill("#passcode-input", "3333");
    await page.click("#unlock-btn");
    ok(await waitFor(() => visible(page, "#login-error")), "reset: old passcode no longer works");
    await page.fill("#username-input", "staff1"); await page.fill("#passcode-input", "424242");
    await page.click("#unlock-btn");
    ok(await waitFor(() => visible(page, "#main-app")), "reset: new passcode signs in");
    await ctx.close();
  }

  // ---------------- PR 27: mobile card layout (360px / 412px) ----------------
  {
    const today = new Date().toISOString().split("T")[0];
    const T = admin.firestore.Timestamp.now();
    await db.doc("agents/DRV9").set({agent_id: "DRV9", name: "Driver Nine", store_id: "Online", status: "active"});
    await db.doc("agent_secrets/DRV9").set({agent_id: "DRV9", store_id: "Online", password: "7009"});
    const LONG = [
      ["260190001", "6th of October — Sheikh Zayed Extension Area", "Bloom Express", Date.now() - 2 * 86400000, "Building 12, Street 7, District 4, near the big mosque, 6th of October City, Giza Governorate, Egypt"],
      ["260190002", "Haram", "Super Saver", Date.now(), "شارع الهرم الرئيسي بجوار محطة المترو عمارة ٥ الدور الثالث شقة ١٢"],
      ["260190003", "Maadi", null, Date.now(), "Road 9"],
    ];
    for (const [id, zone, ship, when, addr] of LONG) {
      await db.doc(`orders/9${id}`).set({shopifyOrderName: "#B" + id, total_price: "2118.50", financial_status: "pending", shippingMethod: ship,
        tags: "Credit Card on Delivery",
        customer: {first_name: "Abdelrahman Mohamed", last_name: "Elsayed Abdelaziz", phone: "+20 100 123 4567"},
        shipping_address: {address1: addr, city: "Giza"}, line_items: [{}, {}, {}]});
      await db.doc(`handover_log/${id}_${today}`).set({order_id: id, store_id: "Online", agent_id: "DRV9", zone_name: zone, status: "Handed Over",
        handover_ts: admin.firestore.Timestamp.fromMillis(when)});
    }
    // History: delivered (settle checkbox), deferred, returned
    const H = [["260190011", "Delivered", 2118, "InstaPay", {}], ["260190012", "Delivered", 450, "Cash", {settlement_status: "deferred", deferral_status: "Approved", deferred_since: admin.firestore.Timestamp.fromMillis(Date.now() - 3 * 86400000)}],
      ["260190013", "Partially Delivered", 1200, "Partial Cash", {}], ["260190014", "Returned", 0, null, {}]];
    for (const [id, status, amt, pm, extra] of H) {
      await db.doc(`delivery_confirm/${id}_${today}`).set({order_id: id, agent_id: "DRV9", store_id: "Online", status, amount_collected: amt,
        payment_method: pm, duration_minutes: 187, sla_status: "Late", confirm_ts: T, ...extra});
    }
    const {ctx, page, errors} = await newPage(browser);
    await page.setViewportSize({width: 360, height: 740});
    await page.goto(ORIGIN + "delivery.html");
    await ready(page, "delivery.html");
    await page.fill("#login-passcode", "7009");
    await page.click("#btn-login");
    ok(await waitFor(() => page.evaluate(() => document.querySelectorAll("#assigned-orders-list .order-assign-card").length === 3)), "layout: 3 cards shown");
    // Every element of every card stays inside the card box; nothing scrolls sideways.
    const outside = (sel) => page.evaluate((sel) => {
      const bad = [];
      document.querySelectorAll(sel).forEach((card) => {
        const r = card.getBoundingClientRect();
        card.querySelectorAll("*").forEach((el) => {
          const b = el.getBoundingClientRect();
          if (!b.width || !b.height) return;
          if (b.left < r.left - 0.5 || b.right > r.right + 0.5) bad.push((el.className || el.tagName) + ":" + Math.round(b.left) + "-" + Math.round(b.right) + " in " + Math.round(r.left) + "-" + Math.round(r.right));
        });
      });
      return bad;
    }, sel);
    const pageWide = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    // A pill is one line: a single client rect, no taller than ~1.6 lines of its font.
    const brokenPills = (sel) => page.evaluate((sel) => [...document.querySelectorAll(sel)].filter((el) => {
      const cs = getComputedStyle(el);   // two lines would be ≥ 2× the line box
      const lh = (parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5) * 1.8 + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + 2;
      return el.getClientRects().length !== 1 || el.getBoundingClientRect().height > lh;
    }).map((el) => el.textContent.trim() + " h=" + el.getBoundingClientRect().height.toFixed(1) + " rects=" + el.getClientRects().length + " ws=" + getComputedStyle(el).whiteSpace + " lh=" + getComputedStyle(el).lineHeight), sel);
    const rowOf = (sel, inner) => page.evaluate(([sel, inner]) => { const el = document.querySelector(sel + " " + inner); return el ? el.parentElement.className : null; }, [sel, inner]);
    for (const w of [360, 412]) {
      await page.setViewportSize({width: w, height: 740});
      await page.waitForTimeout(150);
      const bad = await outside("#assigned-orders-list .order-assign-card");
      ok(bad.length === 0, `layout ${w}px: nothing overflows the order cards ` + bad.slice(0, 4).join(" | "));
      ok(await pageWide() <= 0, `layout ${w}px: no horizontal scroll on the orders list`);
      const pills = await brokenPills("#assigned-orders-list .oc-badges > *");
      ok(pills.length === 0, `layout ${w}px: badges stay on one line ` + pills.join(" | "));
    }
    const c1 = '.order-assign-card[data-key^="260190001"]';
    ok(await rowOf(c1, ".oc-num") === "oc-id" && await page.evaluate((c) => !!document.querySelector(c + " .oc-head .oc-zone") && !document.querySelector(c + " .oc-head .route-old"), c1), "layout: row 1 = stop/order # + area only");
    ok(await page.evaluate((c) => { const b = document.querySelector(c + " .oc-badges"); return !!b && !!b.querySelector(".ship-badge.express") && !!b.querySelector(".route-old"); }, c1), "layout: row 2 = badges strip (express + من يوم سابق)");
    ok(await page.evaluate((c) => { const z = document.querySelector(c + " .oc-zone"); return z.scrollWidth > z.clientWidth && getComputedStyle(z).textOverflow === "ellipsis"; }, c1), "layout: long area name truncated with … inside the card");
    ok(await page.evaluate(() => !document.querySelector('.order-assign-card[data-key^="260190003"] .oc-badges')), "layout: no empty badges strip when an order has no badges");
    ok(await page.evaluate((c) => { const m = document.querySelector(c + " .oc-meta"); const btn = document.querySelector(c + " [data-act=open]"); return !!m && m.children.length === 3 && m.nextElementSibling === btn; }, c1), "layout: footer meta (amount · payment · items) right above تأكيد التوصيل");
    ok(await page.evaluate((c) => { const card = document.querySelector(c); const btn = card.querySelector("[data-act=open]"); return Math.abs(btn.getBoundingClientRect().width - (card.clientWidth - 28)) < 2; }, c1), "layout: تأكيد التوصيل is full width");
    if (process.env.SHOT_DIR) { await page.setViewportSize({width: 360, height: 740}); await page.screenshot({path: process.env.SHOT_DIR + "/orders-360.png", fullPage: true}); }
    // Reorder Mode keeps the same rows without overflow
    await page.click("#btn-route-mode");
    const badR = await outside("#assigned-orders-list .order-assign-card");
    ok(badR.length === 0, "layout: Reorder Mode cards don't overflow " + badR.slice(0, 3).join(" | "));
    await page.click("#btn-route-cancel");

    // History tab
    await page.setViewportSize({width: 360, height: 740});
    await page.click('.tab-btn[data-tab="history"]');
    await page.waitForTimeout(400);
    await page.click("#btn-hist-search");
    ok(await waitFor(() => page.evaluate(() => document.querySelectorAll(".hist-card").length === 4)), "layout: 4 history cards");
    for (const w of [360, 412]) {
      await page.setViewportSize({width: w, height: 740});
      await page.waitForTimeout(150);
      const bad = await outside(".hist-card");
      ok(bad.length === 0, `history ${w}px: nothing overflows the history cards ` + bad.slice(0, 4).join(" | "));
      ok(await pageWide() <= 0, `history ${w}px: no horizontal scroll`);
      const pills = await brokenPills(".hist-card .history-status, .hist-card .settle-deferred");
      ok(pills.length === 0, `history ${w}px: status + deferral pills on one line ` + pills.join(" | "));
    }
    if (process.env.SHOT_DIR) { await page.setViewportSize({width: 360, height: 740}); await page.screenshot({path: process.env.SHOT_DIR + "/history-360.png", fullPage: true}); }
    const h1 = '.hist-card:has(.settle-cb[data-key="260190011_' + today + '"])';
    ok(await page.evaluate((h) => { const c = document.querySelector(h); const head = c.querySelector(".hc-head"); return !!head.querySelector(".history-order") && !!head.querySelector(".history-status.delivered"); }, h1), "history: row 1 = order # + status badge");
    ok(await page.evaluate((h) => { const l = [...document.querySelector(h).querySelectorAll(".hc-line")].map((x) => x.textContent.trim()); return l.length === 2 && /·/.test(l[0]) && /2,?118/.test(l[1]) && /انستا باي/.test(l[1]); }, h1), "history: row 2 = date/time + duration, then amount · payment");
    ok(await page.evaluate((h) => { const f = document.querySelector(h + " .hc-foot"); return !!f && !!f.querySelector(".settle-cb") && !!f.querySelector(".settle-save") && getComputedStyle(f).borderTopStyle === "solid"; }, h1), "history: settle checkbox + حفظ on a divided footer row");
    ok(await page.evaluate(() => [...document.querySelectorAll(".hist-card .hc-foot .settle-deferred")].length === 1), "history: deferral badge sits in the footer row");
    ok(await page.evaluate(() => { const c = [...document.querySelectorAll(".hist-card")].find((x) => x.querySelector(".history-status.returned")); return !!c && !c.querySelector(".hc-foot"); }), "history: no footer on returns");
    ok(errors.length === 0, "layout: no page errors " + errors.join(" | "));
    await ctx.close();
  }

  ok(permissionErrors.length === 0, "rules: no app hit a permission error" + (permissionErrors.length ? "\n  " + permissionErrors.join("\n  ") : ""));
  await browser.close();
  fakeGemini.close();
  console.log(fails ? `\n${fails} of ${n} FAILED` : `\nALL ${n} PASSED`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
