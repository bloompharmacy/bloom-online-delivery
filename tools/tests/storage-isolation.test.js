const { chromium } = require('playwright');
const fs = require('fs'), path = require('path');
// Usage: node tools/tests/storage-isolation.test.js [appDir]   (needs Playwright + Chromium)
// Loads each app with Firebase stubbed out and checks that the online apps use
// their own bloom_os_* keys and never adopt or delete a branches session.
const ROOT = process.argv[2] || path.join(__dirname, '..', '..');
const ORIGIN = 'https://bloompharmacy.github.io/bloom-online-delivery/';
const stub = fs.readFileSync(path.join(__dirname, 'firebase-stub.js'), 'utf8');
const swal = 'window.Swal={fire:async()=>({isConfirmed:true}),mixin(){return this},close(){},showLoading(){},isVisible:()=>false};';
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
(async () => {
  const browser = await chromium.launch();
  async function run(file, seed, after, userDoc) {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await ctx.route('**/*', r => {
      const u = r.request().url();
      if (u.startsWith(ORIGIN)) {
        const f = path.join(ROOT, u.slice(ORIGIN.length).split('?')[0] || 'index.html');
        if (fs.existsSync(f)) return r.fulfill({ body: fs.readFileSync(f), contentType: f.endsWith('.html') ? 'text/html' : undefined });
        return r.fulfill({ status: 404, body: '' });
      }
      if (u.includes('gstatic.com/firebasejs')) return r.fulfill({ body: stub, contentType: 'text/javascript' });
      if (u.includes('sweetalert2')) return r.fulfill({ body: swal, contentType: 'text/javascript' });
      if (/\.js|jsdelivr|unpkg/.test(u)) return r.fulfill({ body: '', contentType: 'text/javascript' });
      return r.fulfill({ body: '', contentType: 'text/css' });
    });
    await ctx.addInitScript(s => { if (!sessionStorage.getItem('_seeded')) { sessionStorage.setItem('_seeded','1'); for (const [k,v] of Object.entries(s)) localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)); } }, seed);
    if (userDoc) await ctx.addInitScript(u => { globalThis.__userDoc = u; }, userDoc);
    await page.goto(ORIGIN + file);
    await page.waitForTimeout(1200);
    const res = await after(page);
    ok(errors.length === 0, `${file}: no page errors ${errors.join(' | ')}`);
    await ctx.close();
    return res;
  }
  const ls = p => p.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
  const vis = (p, sel) => p.evaluate(s => { const e = document.querySelector(s); return !!e && getComputedStyle(e).display !== 'none'; }, sel);

  // Handover
  const onlineHS = { passcode: '1', username: 'os.user', store_id: 'Online', role: 'staff', uid: 'stub-user' };
  const branchHS = { passcode: '2', username: 'br.user', store_id: 'WN01', role: 'staff', uid: 'stub-user' };
  const staged = [{ order_id: '260136718', zone_id: 'Haram', zone_name: 'Haram' }];
  await run('handover.html', { bloom_hs: onlineHS, bloom_ho: staged }, async p => {
    const s = await ls(p);
    ok(JSON.parse(s.bloom_os_hs || 'null')?.username === 'os.user', 'handover: legacy Online session adopted');
    ok(s.bloom_os_ho && JSON.parse(s.bloom_os_ho)[0].order_id === '260136718', 'handover: staged orders carried over');
    ok(!!s.bloom_hs && !!s.bloom_ho, 'handover: legacy keys left untouched');
    ok(await vis(p, '#main-app'), 'handover: app opens without re-login');
  });
  await run('handover.html', { bloom_hs: branchHS, bloom_ho: staged }, async p => {
    const s = await ls(p);
    ok(!s.bloom_os_hs && !s.bloom_os_ho, 'handover: branch session NOT adopted');
    ok(await vis(p, '#login-screen'), 'handover: shows login for branch-only browser');
  });
  await run('handover.html', { bloom_os_hs: onlineHS, bloom_hs: branchHS, bloom_ho: staged }, async p => {
    await p.click('#logout-btn'); await p.waitForTimeout(300);
    const s = await ls(p);
    ok(!s.bloom_os_hs, 'handover logout: clears its own session');
    ok(!!s.bloom_hs && !!s.bloom_ho, 'handover logout: branch keys survive');
  });
  // Delivery
  const now = Date.now();
  await run('delivery.html', { bloomDeliveryAgent: { user: { agent_id: 'a1', name: 'Driver', store_id: 'Online' }, savedAt: now }, bloom_agent_qa: { agent_id: 'a1', passcode: '9' } }, async p => {
    const s = await ls(p);
    ok(JSON.parse(s.bloom_os_agent || 'null')?.user?.agent_id === 'a1', 'delivery: legacy Online driver session adopted');
    ok(JSON.parse(s.bloom_os_agent_qa || 'null')?.agent_id === 'a1', 'delivery: quick-auth carried over for same driver');
    ok(!!s.bloomDeliveryAgent && !!s.bloom_agent_qa, 'delivery: legacy keys left untouched');
  });
  await run('delivery.html', { bloomDeliveryAgent: { user: { agent_id: 'b7', name: 'Branch', store_id: 'WN01' }, savedAt: now }, bloom_agent_qa: { agent_id: 'b7', passcode: '5' } }, async p => {
    const s = await ls(p);
    ok(!s.bloom_os_agent && !s.bloom_os_agent_qa, 'delivery: branch driver NOT adopted');
  });
  // Admin
  await run('admin.html', { bloom_ms: { passcode: '1', username: 'os.mgr', store_id: 'Online', role: 'store_admin', uid: 'stub-user' }, bloom_rc_zones: { ts: now, data: [] } }, async p => {
    const s = await ls(p);
    ok(JSON.parse(s.bloom_os_ms || 'null')?.username === 'os.mgr', 'admin: legacy Online session adopted');
    ok(!!s.bloom_ms && !!s.bloom_rc_zones, 'admin: legacy keys left untouched');
  }, { role: 'store_admin', status: 'active', store_id: 'Online' });
  await run('admin.html', { bloom_ms: { passcode: '3', username: 'br.mgr', store_id: 'WN01', role: 'store_admin', uid: 'stub-user' } }, async p => {
    const s = await ls(p);
    ok(!s.bloom_os_ms, 'admin: branch manager session NOT adopted');
    ok(Object.keys(s).every(k => !k.startsWith('bloom_rc_') || k === 'bloom_rc_zones'), 'admin: writes no un-prefixed cache keys');
  });
  await browser.close();
  console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
  process.exit(fails ? 1 : 0);
})();
