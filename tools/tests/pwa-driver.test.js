/* PWA installability check for the driver app (delivery.html).
 *
 * Serves the repo under /bloom-online-delivery/ (same subpath as GitHub Pages)
 * from a real local HTTP server and checks, in headless Chromium:
 *   - manifest-driver.json: 200, valid JSON, relative start_url/scope/icons inside the subpath
 *   - every icon: 200, PNG, pixel size == declared size
 *   - Chrome's own verdict: Page.getAppManifest (no errors) + Page.getInstallabilityErrors (none)
 *   - sw-driver.js registers + activates, scope = .../delivery.html, controls the page
 *   - Firebase/CDN (cross-origin) requests are never cached; new HTML is served after a deploy
 *   - works offline from cache; no manifest/service-worker console errors
 * Run: node tools/tests/pwa-driver.test.js   (no emulators needed)
 */
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {chromium} = require("playwright");

const ROOT = path.resolve(__dirname, "../..");
const BASE = "/bloom-online-delivery/";
const PORT = 5611, OTHER = 5612;
const ORIGIN = `http://127.0.0.1:${PORT}${BASE}`;
let n = 0, fails = 0;
const ok = (c, m) => { n++; if (!c) fails++; console.log((c ? "PASS " : "FAIL ") + m); };

let htmlVersion = 1;
const TYPES = {".html": "text/html; charset=utf-8", ".json": "application/json", ".js": "text/javascript", ".png": "image/png"};
const server = http.createServer((req, res) => {
  const u = new URL(req.url, ORIGIN);
  if (!u.pathname.startsWith(BASE)) { res.writeHead(404); return res.end(); }
  const f = path.join(ROOT, decodeURIComponent(u.pathname.slice(BASE.length)) || "index.html");
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end("nf"); }
  let body = fs.readFileSync(f);
  // Stand-in for a new deploy: the HTML carries a version marker the test can bump.
  if (f.endsWith(".html")) body = Buffer.from(body.toString("utf8").replace("<head>", `<head><meta name="test-version" content="${htmlVersion}">`));
  res.writeHead(200, {"Content-Type": TYPES[path.extname(f)] || "application/octet-stream", "Cache-Control": "max-age=600"});
  res.end(body);
});
// A second origin standing in for Firebase / CDNs.
const other = http.createServer((req, res) => { res.writeHead(200, {"Content-Type": "application/json", "Access-Control-Allow-Origin": "*"}); res.end('{"x":1}'); });

function pngSize(buf) {
  const sig = buf.slice(0, 8).toString("hex") === "89504e470d0a1a0a";
  return sig ? [buf.readUInt32BE(16), buf.readUInt32BE(20)] : null;
}

(async () => {
  await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
  await new Promise((r) => other.listen(OTHER, "127.0.0.1", r));

  // 1. Static checks over HTTP
  const html = fs.readFileSync(path.join(ROOT, "delivery.html"), "utf8");
  const link = html.match(/<link rel="manifest" href="([^"]+)"/);
  ok(!!link && !link[1].startsWith("/") && !/^https?:/.test(link[1]), "delivery.html links a relative manifest " + (link && link[1]));
  const mUrl = new URL(link ? link[1] : "x", ORIGIN + "delivery.html").href;
  const mRes = await fetch(mUrl);
  ok(mRes.status === 200, "manifest → 200");
  let man = {};
  try { man = await mRes.json(); ok(true, "manifest is valid JSON"); } catch (e) { ok(false, "manifest is valid JSON " + e.message); }
  ok(man.name && man.short_name && man.short_name.length <= 15, "name + short_name (≤15 chars) " + JSON.stringify([man.name, man.short_name]));
  ok(man.display === "standalone" && /^#[0-9a-f]{6}$/i.test(man.theme_color || "") && /^#[0-9a-f]{6}$/i.test(man.background_color || ""), "display standalone + theme/background colours");
  for (const k of ["id", "start_url", "scope"]) ok(typeof man[k] === "string" && !man[k].startsWith("/") && !/^https?:/.test(man[k]), `${k} is relative (${man[k]})`);
  const start = new URL(man.start_url, mUrl).href, scope = new URL(man.scope, mUrl).href;
  ok(start === ORIGIN + "delivery.html" && start.startsWith(scope) && scope.startsWith(ORIGIN), "start_url resolves to the subpath's delivery.html and lies in scope");
  const icons = man.icons || [];
  ok(icons.some((i) => i.sizes === "192x192" && /any/.test(i.purpose || "any")) && icons.some((i) => i.sizes === "512x512" && /any/.test(i.purpose || "any")), "192 + 512 'any' icons declared");
  for (const ic of icons) {
    ok(!ic.src.startsWith("/") && !/^https?:/.test(ic.src), `icon src relative (${ic.src})`);
    const r = await fetch(new URL(ic.src, mUrl));
    const buf = Buffer.from(await r.arrayBuffer());
    const sz = pngSize(buf);
    ok(r.status === 200 && sz && `${sz[0]}x${sz[1]}` === ic.sizes && ic.type === "image/png", `icon ${ic.src} → 200, PNG ${sz && sz.join("x")} = ${ic.sizes} (${ic.purpose})`);
  }
  ok((await fetch(ORIGIN + "sw-driver.js")).status === 200, "sw-driver.js → 200");

  // 2. Browser checks (persistent profile: installability is never reported for incognito)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pwa-"));
  const ctx = await chromium.launchPersistentContext(dir, {headless: true});
  const page = ctx.pages()[0] || await ctx.newPage();
  const consoleBad = [];
  page.on("console", (m) => { if (/manifest|service ?worker|sw-driver/i.test(m.text()) && ["error", "warning"].includes(m.type())) consoleBad.push(m.type() + ": " + m.text()); });
  page.on("pageerror", (e) => { if (/manifest|service ?worker/i.test(e.message)) consoleBad.push("pageerror: " + e.message); });
  // Keep the real Firebase/CDNs out of the test: abort anything not on loopback.
  await ctx.route((u) => !u.hostname.startsWith("127.0.0.1"), (r) => r.abort());

  await page.goto(ORIGIN + "delivery.html", {waitUntil: "load"});
  const sw = await page.evaluate(async () => {
    const reg = await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(() => r(null), 10000))]);
    if (!reg) return null;
    const w = reg.active;
    if (w && w.state !== "activated") await new Promise((r) => w.addEventListener("statechange", () => w.state === "activated" && r(), {once: false}));
    return {scope: reg.scope, state: reg.active && reg.active.state, script: reg.active && reg.active.scriptURL};
  });
  ok(sw && sw.state === "activated", "service worker registered and activated " + JSON.stringify(sw));
  ok(sw && sw.scope === ORIGIN + "delivery.html" && sw.script === ORIGIN + "sw-driver.js", "SW scope is delivery.html only (admin/handover/portal untouched)");
  await page.reload({waitUntil: "load"});
  ok(await page.evaluate(() => !!navigator.serviceWorker.controller), "page is controlled by the SW after reload");

  const cdp = await ctx.newCDPSession(page);
  const am = await cdp.send("Page.getAppManifest");
  ok(am.url === mUrl && (am.errors || []).length === 0, "Chrome parsed the manifest with no errors " + JSON.stringify(am.errors || []));
  let inst = null;
  for (let i = 0; i < 20; i++) {             // Chrome re-checks after the SW takes control
    inst = await cdp.send("Page.getInstallabilityErrors");
    if (!(inst.installabilityErrors || []).length) break;
    await page.waitForTimeout(500);
  }
  ok(!(inst.installabilityErrors || []).length, "Chrome reports the page installable " + JSON.stringify(inst.installabilityErrors));

  // Other pages stay outside the SW
  await page.goto(ORIGIN + "portal.html", {waitUntil: "load"});
  ok(await page.evaluate(() => !navigator.serviceWorker.controller), "portal.html is not controlled by the driver SW");

  // Cross-origin (Firebase-like) requests are never cached
  await page.goto(ORIGIN + "delivery.html", {waitUntil: "load"});
  await ctx.unroute(() => true).catch(() => {});
  await ctx.route((u) => !u.hostname.startsWith("127.0.0.1"), (r) => r.abort());
  await page.evaluate((u) => fetch(u).then((r) => r.text()).catch(() => ""), `http://127.0.0.1:${OTHER}/firestore`);
  const keys = await page.evaluate(async () => {
    const out = [];
    for (const k of await caches.keys()) for (const r of await (await caches.open(k)).keys()) out.push(k + " " + r.url);
    return out;
  });
  ok(keys.length > 0 && keys.every((k) => k.startsWith("bloom-os-driver-") && k.includes(`:${PORT}/`)), "cache holds only this app's same-origin files " + JSON.stringify(keys.slice(0, 6)));

  // A new deploy is picked up on the next load (network-first, no stale HTML)
  htmlVersion = 2;
  await page.reload({waitUntil: "load"});
  ok(await page.evaluate(() => document.querySelector('meta[name="test-version"]').content) === "2", "new HTML served right after a deploy (no stale page)");

  // Offline: the cached page still opens
  await ctx.setOffline(true);
  await page.reload({waitUntil: "load"}).catch(() => {});
  ok(await page.evaluate(() => document.querySelector('meta[name="test-version"]')?.content) === "2", "offline: last page version opens from cache");
  await ctx.setOffline(false);

  ok(consoleBad.length === 0, "no manifest / service worker console errors " + consoleBad.join(" | "));
  await ctx.close();
  server.close(); other.close();
  console.log(fails ? `\n${fails} of ${n} FAILED` : `\nALL ${n} PASSED`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
