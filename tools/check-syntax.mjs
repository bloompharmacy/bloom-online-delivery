#!/usr/bin/env node
// Syntax smoke check for the single-file apps.
// Extracts every inline <script> block from each HTML file and runs `node --check` on it.
// Usage: node tools/check-syntax.mjs [file.html ...]   (defaults to all root *.html)
import { readFileSync, writeFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root  = join(dirname(fileURLToPath(import.meta.url)), '..');
const files = process.argv.slice(2).length
  ? process.argv.slice(2)
  : readdirSync(root).filter(f => f.endsWith('.html')).map(f => join(root, f));

const tmp = mkdtempSync(join(tmpdir(), 'bloom-check-'));
let failed = 0, checked = 0;
for (const file of files) {
  const html = readFileSync(file, 'utf8');
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m, i = 0;
  while ((m = re.exec(html))) {
    const attrs = m[1], body = m[2];
    if (/\bsrc\s*=/.test(attrs) || !body.trim()) continue;
    if (/type\s*=\s*["']?(application\/(ld\+)?json|text\/template)/i.test(attrs)) continue;
    const isModule = /type\s*=\s*["']?module/i.test(attrs);
    const out = join(tmp, `${file.split(/[\\/]/).pop()}.${i++}.${isModule ? 'mjs' : 'cjs'}`);
    writeFileSync(out, body);
    checked++;
    try { execFileSync(process.execPath, ['--check', out], { stdio: 'pipe' }); }
    catch (e) { failed++; console.error(`FAIL ${file} script #${i - 1}\n${e.stderr}`); }
  }
}
rmSync(tmp, { recursive: true, force: true });
console.log(`${checked} script block(s) checked, ${failed} failed`);
process.exit(failed ? 1 : 0);
