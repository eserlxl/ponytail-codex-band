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
function fakePonytail(dir, header, board, threads) {
  const band = path.join(dir, 'hooks', 'band');
  fs.mkdirSync(band, { recursive: true });
  fs.writeFileSync(path.join(band, 'logo.ts'), `export const LOGO = 'L'\n`);
  fs.writeFileSync(path.join(band, 'metrics.ts'), `export const CSV_HEADER = '${header}'\n`);
  fs.writeFileSync(path.join(band, 'board.ts'), board ?? `import { LOGO } from './logo'
export function tasksFrom(text: string) { return text.trim().split('\\n').slice(1).map(l => ({ key: l.split(',')[0] })) }
export function boardHtml(tasks: { key: string }[], now: number, metadata = ''): string { return LOGO + tasks.length }
`);
  if (threads !== undefined) fs.writeFileSync(path.join(band, 'threads.js'), `exports.indexThreads = async dir => { ${threads} }\n`);
}

function runCompat(t, header, board, threads) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-compat-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fakePonytail(path.join(dir, 'ponytail'), header, board, threads);
  const env = { ...process.env, HOME: dir, CODEX_HOME: dir, PONYTAIL_PLUGIN_DIR: path.join(dir, 'ponytail') };
  return spawnSync(process.execPath, ['--no-warnings', compat], { env, timeout: 30000, encoding: 'utf8' });
}

test('compat passes a working Ponytail and skips the index and lock checks without their files', t => {
  const res = runCompat(t, CSV_HEADER + ',import_usage');
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /^PASS .* board template loads/m);
  assert.match(res.stdout, /^PASS .* ledger header and rows$/m);
  assert.match(res.stdout, /^SKIP .* board index/m);
  assert.match(res.stdout, /^SKIP .* lock interop/m);
  assert.doesNotMatch(res.stdout, /^FAIL/m);
});

test('compat checks that the board lists a Codex session and that Ponytail keeps its index entry', t => {
  const board = `export function tasksFrom(text: string) { return text.trim().split('\\n').slice(1).map(l => ({ key: l.split(',')[0] })) }
export function boardHtml(tasks: { key: string }[], now: number, metadata: string): string {
  const index = JSON.parse(metadata)
  return '<script id="board-data">' + JSON.stringify({ tasks: tasks.map(t => ({ ...t, ...index[t.key] })) }) + '</script>'
}
`;
  const kept = runCompat(t, CSV_HEADER, board, '');
  assert.equal(kept.status, 0, kept.stdout + kept.stderr);
  assert.match(kept.stdout, /^PASS .* board index: session on the board: chat, after Ponytail's scan: chat$/m);

  const dropped = runCompat(t, CSV_HEADER, board, `require('fs').writeFileSync(dir + '/board-threads.json', '{}')`);
  assert.equal(dropped.status, 1);
  assert.match(dropped.stdout, /^FAIL .* board index: session on the board: chat, after Ponytail's scan: undefined$/m);

  const ignored = runCompat(t, CSV_HEADER, board.replace('...index[t.key]', ''), '');
  assert.equal(ignored.status, 1);
  assert.match(ignored.stdout, /^FAIL .* board index: session on the board: undefined, after Ponytail's scan: chat$/m);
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

test('compat reports a check that throws and goes on with the next install', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-compat-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cache = path.join(dir, '.claude', 'plugins', 'cache', 'ponytail', 'ponytail');
  fakePonytail(path.join(cache, '9.0.0'), CSV_HEADER);
  fs.rmSync(path.join(cache, '9.0.0', 'hooks', 'band', 'metrics.ts'));
  fakePonytail(path.join(cache, '8.0.0'), CSV_HEADER);
  const env = { ...process.env, HOME: dir, CODEX_HOME: dir, CLAUDE_CONFIG_DIR: '' };
  delete env.PONYTAIL_PLUGIN_DIR;
  const res = spawnSync(process.execPath, ['--no-warnings', compat], { env, timeout: 30000, encoding: 'utf8' });

  assert.equal(res.status, 1);
  assert.equal(res.stderr, '');
  assert.match(res.stdout, /^FAIL ponytail 9\.0\.0 \(~\S*\) checks stopped: ENOENT.*metrics\.ts/m);
  assert.match(res.stdout, /^PASS ponytail 8\.0\.0 \(~\S*\) ledger header and rows$/m);
});

test('compat fails a template that compiles but cannot render, or loses rows', t => {
  const res = runCompat(t, CSV_HEADER, `export function tasksFrom(text: string) { return [] }
export function boardHtml(): string { throw new Error('render broke') }
`);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /^FAIL .* board template loads: render broke$/m);
  assert.match(res.stdout, /^FAIL .* ledger header and rows: header kept: true, rows on Ponytail's board: none$/m);
});
