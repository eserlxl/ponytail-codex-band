// SPDX-FileCopyrightText: 2026 Eser KUBALI
// SPDX-License-Identifier: GPL-3.0-or-later

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { CSV_HEADER, parseCsvLocal, withLedgerLock } = require('../hooks/board');
const script = path.resolve(__dirname, '../hooks/sync-band.js');

test('Stop and history import share idempotent session rows and preserve foreign usage', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CODEX_HOME: dir, PONYTAIL_BAND_DIR: dir, PONYTAIL_PLUGIN_DIR: path.join(dir,'absent') };
  const run = (args, input) => execFileSync(process.execPath, [script, ...args], { env, input, timeout: 5000, encoding: 'utf8' });
  const id = '00000000-0000-0000-0000-000000000001';
  const child = id.slice(0,-1) + '2';
  const meta = id => ({ type: 'session_meta', payload: { id, cwd: '/work/demo', timestamp: '2026-01-01T00:00:00Z' } });
  const legacy = { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 100, output_tokens: 20 } } } };
  const modern = { type: 'token_usage_record', payload: { thread_id: child, turn_id: 't', thread_token_usage: { total_tokens: 41, output_tokens: 9 } } };
  function rollout(folder, key, records) {
    const root = path.join(dir, folder);
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, 'rollout-' + key + '.jsonl');
    fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n{"partial":');
    return file;
  }
  const file = rollout('sessions', id, [meta(id), legacy, legacy]);
  rollout('archived_sessions', child, [meta(child), meta(id), legacy, modern, modern]);
  const ledger = path.join(dir,'demo.csv');
  const foreign = ['claude-key','','demo','older, task','','','','500','','','','','','','',''];
  fs.writeFileSync(ledger, CSV_HEADER + '\n' + foreign.join(',').replace('older, task','"older, task"') + '\n');
  run([], JSON.stringify({ hook_event_name: 'Stop', session_id: id, transcript_path: file }));
  assert.equal(parseCsvLocal(fs.readFileSync(ledger,'utf8')).length, 3);
  const result = JSON.parse(run(['--import']));
  assert.equal(result.totalTasks, 3);
  assert.equal(result.sessions, 2);
  const first = fs.readFileSync(ledger,'utf8');
  run(['--import']);
  assert.equal(fs.readFileSync(ledger,'utf8'), first);
  const [,kept,parent,subagent] = parseCsvLocal(first);
  assert.deepEqual(kept, foreign);
  assert.deepEqual(parent.slice(7,9), ['100','20']);
  assert.deepEqual(subagent.slice(7,9), ['41','9']);
  const board = fs.readFileSync(result.boardFile,'utf8');
  assert.match(board, /older, task/);
  assert.match(board, /<title>Ponytail Board<\/title>/);
});

test('the ledger lock sweep removes stale writeAtomic temp files and preserves ledgers', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = path.join(dir, 'foo.tmp.1.csv');
  const orphan = path.join(dir, 'x.csv.tmp.1.2.3');
  const staleTime = new Date(Date.now() - 60000);
  for (const file of [ledger, orphan]) {
    fs.writeFileSync(file, CSV_HEADER + '\n');
    fs.utimesSync(file, staleTime, staleTime);
  }

  withLedgerLock(dir, () => {});

  assert.equal(fs.existsSync(ledger), true);
  assert.equal(fs.existsSync(orphan), false);
});

test('history import skips unreadable rollout entries and imports valid sessions', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CODEX_HOME: dir, PONYTAIL_BAND_DIR: dir, PONYTAIL_PLUGIN_DIR: path.join(dir, 'absent') };
  const sessions = path.join(dir, 'sessions');
  const bad = path.join(sessions, 'rollout-00000000-0000-0000-0000-00000000000a.jsonl');
  fs.mkdirSync(bad, { recursive: true });
  const id = '00000000-0000-0000-0000-00000000000b';
  const records = [
    { type: 'session_meta', payload: { id, cwd: '/work/demo', timestamp: '2026-01-01T00:00:00Z' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 100, output_tokens: 20 } } } },
  ];
  fs.writeFileSync(path.join(sessions, `rollout-${id}.jsonl`), records.map(r => JSON.stringify(r)).join('\n') + '\n');

  const res = spawnSync(process.execPath, ['--no-warnings', script, '--import'], { env, timeout: 5000, encoding: 'utf8' });

  assert.equal(res.status, 0);
  const result = JSON.parse(res.stdout);
  assert.equal(result.sessions, 1);
  assert.equal(result.totalTasks, 1);
  const warnings = res.stderr.trim().split('\n').filter(Boolean);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^skip .*rollout-00000000-0000-0000-0000-00000000000a\.jsonl: /);
  const rows = parseCsvLocal(fs.readFileSync(path.join(dir, 'demo.csv'), 'utf8'));
  assert.equal(rows.length, 2);
  assert.equal(rows[1][0], 'codex-' + id);
});

test('history import finds the newest Ponytail board in cache order and honors the override', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(dir, 'codex'),
    PONYTAIL_BAND_DIR: path.join(dir, 'band'),
  };
  delete env.PONYTAIL_PLUGIN_DIR;
  const cachePath = 'plugins/cache/ponytail/ponytail';
  const claudeCache = path.join(home, '.claude', cachePath);
  const codexCache = path.join(env.CODEX_HOME, cachePath);

  function writeBoard(pluginDir, title) {
    const band = path.join(pluginDir, 'hooks', 'band');
    fs.mkdirSync(band, { recursive: true });
    fs.writeFileSync(path.join(band, 'logo.ts'), `export const logo: string = ${JSON.stringify(title)};\n`);
    fs.writeFileSync(path.join(band, 'board.ts'), `import { logo } from './logo';
export function tasksFrom(text: string) { return text.trim().split('\\n').slice(1); }
export function boardHtml(tasks: string[], now: number) { return '<h1>' + logo + '</h1>'; }
`);
  }

  function checkBoard(title, childEnv = env) {
    const output = execFileSync(process.execPath, ['--no-warnings', script, '--import'], {
      env: childEnv, timeout: 5000, encoding: 'utf8',
    });
    const result = JSON.parse(output);
    assert.equal(result.renderer, 'ponytail');
    assert.equal(fs.readFileSync(result.boardFile, 'utf8'), `<h1>${title}</h1>`);
  }

  writeBoard(path.join(claudeCache, '1.9.0'), 'Older Claude board');
  writeBoard(path.join(claudeCache, '1.10.0'), 'Claude board');
  fs.mkdirSync(path.join(claudeCache, '1.11.0'), { recursive: true });
  fs.mkdirSync(path.dirname(codexCache), { recursive: true });
  fs.writeFileSync(codexCache, '');
  checkBoard('Claude board');

  fs.rmSync(codexCache);
  writeBoard(path.join(codexCache, '1.0.0'), 'Codex board');
  checkBoard('Codex board');

  const override = path.join(dir, 'override');
  writeBoard(override, 'Override board');
  checkBoard('Override board', { ...env, PONYTAIL_PLUGIN_DIR: override });
});
