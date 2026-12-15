// SPDX-FileCopyrightText: 2026 Eser KUBALI
// SPDX-License-Identifier: GPL-3.0-or-later

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { CSV_HEADER } = require('../hooks/board');
const compat = path.resolve(__dirname, '../scripts/compat.js');

// A minimal Ponytail install: a board that reads keys from the first column, and no ledger.js.
function fakePonytail(dir, header, board) {
  const band = path.join(dir, 'hooks', 'band');
  fs.mkdirSync(band, { recursive: true });
  fs.writeFileSync(path.join(band, 'logo.ts'), `export const LOGO = 'L'\n`);
  fs.writeFileSync(path.join(band, 'metrics.ts'), `export const CSV_HEADER = '${header}'\n`);
  fs.writeFileSync(path.join(band, 'board.ts'), board ?? `import { LOGO } from './logo'
export function tasksFrom(text: string) { return text.trim().split('\\n').slice(1).map(l => ({ key: l.split(',')[0] })) }
export function boardHtml(tasks: { key: string }[], now: number, metadata = ''): string { return LOGO + tasks.length }
`);
}

function runCompat(t, header, board) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-compat-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fakePonytail(path.join(dir, 'ponytail'), header, board);
  const env = { ...process.env, HOME: dir, CODEX_HOME: dir, PONYTAIL_PLUGIN_DIR: path.join(dir, 'ponytail') };
  return spawnSync(process.execPath, ['--no-warnings', compat], { env, timeout: 30000, encoding: 'utf8' });
}

test('compat passes a working Ponytail and skips the lock check without ledger.js', t => {
  const res = runCompat(t, CSV_HEADER + ',import_usage');
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /^PASS .* board template loads/m);
  assert.match(res.stdout, /^PASS .* ledger header and rows$/m);
  assert.match(res.stdout, /^SKIP .* lock interop/m);
  assert.doesNotMatch(res.stdout, /^FAIL/m);
});

test('compat fails a board template the loader cannot compile, and says why', t => {
  const res = runCompat(t, CSV_HEADER, `import LOGO from './logo'\nexport function tasksFrom() { return [] }\nexport function boardHtml() { return '' }\n`);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /^FAIL .* board template loads: \S/m);
  assert.match(res.stdout, /^FAIL .* ledger header and rows: board template unavailable/m);
});

test('compat fails a Ponytail header that does not extend ours', t => {
  const res = runCompat(t, 'key,other');
  assert.equal(res.status, 1);
  assert.match(res.stdout, /^FAIL .* ledger header: Ponytail writes "key,other"/m);
});

test('compat fails a template that compiles but cannot render, or loses rows', t => {
  const res = runCompat(t, CSV_HEADER, `export function tasksFrom(text: string) { return [] }
export function boardHtml(): string { throw new Error('render broke') }
`);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /^FAIL .* board template loads: render broke$/m);
  assert.match(res.stdout, /^FAIL .* ledger header and rows: header kept: true, rows on Ponytail's board: none$/m);
});
