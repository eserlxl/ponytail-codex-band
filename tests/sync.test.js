// SPDX-FileCopyrightText: 2026 Eser KUBALI
// SPDX-License-Identifier: GPL-3.0-or-later

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync, spawnSync } = require('node:child_process');
const { CSV_HEADER, formatStamp, parseCsvLocal, withLedgerLock, writeAtomic } = require('../hooks/board');
const script = path.resolve(__dirname, '../hooks/sync-band.js');
// A broken change must fail here, not write into the ledgers of whoever runs the tests.
Object.assign(process.env, { HOME: '/nonexistent', USERPROFILE: '/nonexistent', XDG_CONFIG_HOME: '', PONYTAIL_BAND_DIR: '' });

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
  const foreign = ['claude-key','','demo','older, task','','','','500','','','','','','two\nlines','',''];
  // Old writers left a bare carriage return in a title unquoted; it does not end the row.
  const old = ['claude-old','','demo','fix the\rbug','1.25','3','4.0','1000','100','','','','','','','Claude'];
  fs.writeFileSync(ledger, CSV_HEADER + '\n' + foreign.join(',').replace('older, task','"older, task"').replace('two\nlines','"two\nlines"') + '\n' + old.join(',') + '\r\n');
  run([], JSON.stringify({ hook_event_name: 'Stop', session_id: id, transcript_path: file }));
  assert.equal(parseCsvLocal(fs.readFileSync(ledger,'utf8')).length, 4);
  assert.deepEqual(parseCsvLocal('key,name\r\na\rb,c\r\n'), [['key', 'name'], ['a\rb', 'c']]);
  // Some spreadsheets end every line with a carriage return alone. A line feed is then a line break in a cell, or ends a row added later.
  assert.deepEqual(parseCsvLocal('key,name\r"a\rb","c\nd"\re,f\n'), [['key', 'name'], ['a\rb', 'c\nd'], ['e', 'f']]);
  const result = JSON.parse(run(['--import']));
  assert.equal(result.totalTasks, 4);
  assert.equal(result.sessions, 2);
  const first = fs.readFileSync(ledger,'utf8');
  run(['--import']);
  assert.equal(fs.readFileSync(ledger,'utf8'), first);
  const [,kept,keptOld,parent,subagent] = parseCsvLocal(first);
  assert.deepEqual(kept, foreign);
  assert.deepEqual(keptOld, old);
  assert.deepEqual(parent.slice(7,9), ['100','20']);
  assert.deepEqual(subagent.slice(7,9), ['41','9']);
  const board = fs.readFileSync(result.boardFile,'utf8');
  assert.match(board, /older, task/);
  assert.match(board, /<title>Ponytail Board<\/title>/);
});

test('SubagentStop and Interrupt record the session whose turn ended, with that turn timed from its start', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CODEX_HOME: dir, PONYTAIL_BAND_DIR: dir, PONYTAIL_PLUGIN_DIR: path.join(dir, 'absent') };
  const [root, child] = ['b1', 'b2'].map(n => '00000000-0000-0000-0000-0000000000' + n);
  const file = id => path.join(dir, 'sessions', `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  const append = (id, records) => fs.appendFileSync(file(id), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  const turnEvent = (type, extra, timestamp) => ({ timestamp, type: 'event_msg', payload: { type, turn_id: 't1', ...extra } });
  const usage = (id, turn, total) => ({ type: 'token_usage_record', payload: { thread_id: id, turn_id: turn, thread_token_usage: { total_tokens: total, output_tokens: 20 } } });
  fs.mkdirSync(path.dirname(file(root)));
  const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();
  // The first turn never got an end, as when Codex is killed. The second has worked for just under three minutes and waited an
  // hour for an approval; Codex writes its end only after the hooks return.
  for (const id of [root, child]) append(id, [
    { type: 'session_meta', payload: { id, cwd: '/work/demo', timestamp: '2026-01-01T00:00:00Z' } },
    turnEvent('task_started', { turn_id: 't0' }, '2026-01-01T00:00:00Z'),
    usage(id, 't0', 50),
    turnEvent('task_started', {}, ago(62.96)),
    { timestamp: ago(62), type: 'response_item', payload: { type: 'function_call', name: 'exec_command' } },
    { timestamp: ago(2), type: 'response_item', payload: { type: 'function_call_output' } },
    usage(id, 't1', 100),
  ]);
  const run = args => execFileSync(process.execPath, ['--no-warnings', script, ...args], { env, timeout: 5000 });
  const { hooks } = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../hooks/hooks.json'), 'utf8'));
  const hook = (event, extra) => execFileSync('/bin/sh', ['-c', hooks[event][0].hooks[0].command.replace('node', '"$0"'), process.execPath], {
    env: { ...env, PLUGIN_ROOT: path.resolve(__dirname, '..') }, timeout: 5000,
    input: JSON.stringify({ hook_event_name: event, session_id: root, transcript_path: file(root), turn_id: 't1', ...extra }) });
  // A turn interrupted before the first response has no usage yet: nothing to record, and no error.
  const unused = '00000000-0000-0000-0000-0000000000b3';
  append(unused, [{ type: 'session_meta', payload: { id: unused, cwd: '/work/demo', timestamp: '2026-01-01T00:00:00Z' } }, turnEvent('task_started')]);
  hook('Interrupt', { session_id: unused, transcript_path: file(unused) });
  hook('Stop', { transcript_path: null }); // A session that Codex keeps in no file.
  assert.deepEqual(fs.readdirSync(dir), ['sessions']);
  const rows = () => (fs.existsSync(path.join(dir, 'demo.csv')) ? parseCsvLocal(fs.readFileSync(path.join(dir, 'demo.csv'), 'utf8')).slice(1).map(row => [row[0], ...row.slice(5, 7)]) : []);

  // A subagent without a transcript of its own is not recorded under its parent's numbers.
  hook('SubagentStop', { agent_id: child, agent_transcript_path: null });
  assert.deepEqual(rows(), []);
  hook('SubagentStop', { agent_id: child, agent_transcript_path: file(child) });
  assert.deepEqual(rows(), [['codex-' + child, '2', '3.0']]);
  hook('Interrupt');
  assert.deepEqual(rows(), [['codex-' + child, '2', '3.0'], ['codex-' + root, '2', '3.0']]);

  // The time Codex records for the turn replaces the plugin's own.
  append(child, [turnEvent('task_complete', { duration_ms: 60000 }, ago(0))]);
  append(root, [turnEvent('turn_aborted', { duration_ms: 90000 }, ago(0))]);
  run(['--import']);
  assert.deepEqual(rows(), [['codex-' + child, '2', '1.0'], ['codex-' + root, '2', '1.5']]);

  // A turn interrupted before its first response has no usage record, but it counts. An interrupted review ends in this file
  // under a turn that never started in it; it has a row of its own.
  append(root, [turnEvent('task_started', { turn_id: 't2' }, ago(2.96))]);
  hook('Interrupt', { turn_id: 't2' });
  assert.deepEqual(rows()[1], ['codex-' + root, '3', '4.5']);
  append(root, [turnEvent('turn_aborted', { turn_id: 't2', duration_ms: 60000 }), turnEvent('turn_aborted', { turn_id: 'review', duration_ms: 60000 })]);
  run(['--import']);
  assert.deepEqual(rows()[1], ['codex-' + root, '3', '2.5']);

  // Codex gives an Interrupt hook 3 seconds at most and warns about a higher value.
  assert.deepEqual(Object.fromEntries(Object.entries(hooks).map(([event, [{ hooks: [{ timeout }] }]]) => [event, timeout])),
    { Stop: 30, SubagentStop: 30, Interrupt: 3 });
});

/** What the standalone page shows in a German browser: its summary line and the text of each table cell. */
function showBoard(html) {
  const element = () => ({ children: [], appendChild(child) { this.children.push(child); } });
  const elements = { 'board-data': { textContent: html.match(/id="board-data">(.*)<\/script>/)[1] }, 'board-summary': {}, 'board-rows': element() };
  const page = vm.createContext({ document: { getElementById: id => elements[id], createElement: element } });
  vm.runInContext("{ const f = Number.prototype.toLocaleString; Number.prototype.toLocaleString = function (locale = 'de') { return f.call(this, locale); }; }", page);
  vm.runInContext(html.match(/<script>([^]*)<\/script>/)[1], page);
  return [elements['board-summary'].textContent, ...elements['board-rows'].children.map(tr => tr.children.map(td => td.textContent))];
}

test('history import writes the standalone board over any page when no Ponytail template is usable', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CODEX_HOME: dir, PONYTAIL_PLUGIN_DIR: path.join(dir, 'absent') };
  const dataBlock = '<script type="application/json" id="board-data">{}</script>';

  function importBoard(name, html, extra) {
    const bandDir = path.join(dir, name);
    fs.mkdirSync(bandDir);
    fs.writeFileSync(path.join(bandDir, 'demo.csv'), `${CSV_HEADER}\nk1,2026-01-01 00:00,demo,One,,2,1.5,1234,5,,,,,,,m\n`);
    fs.symlinkSync('user@host.1', path.join(bandDir, '.#demo.csv')); // As Emacs does.
    fs.mkdirSync(path.join(bandDir, 'old.csv'));
    const boardFile = path.join(bandDir, 'board.html');
    fs.writeFileSync(boardFile, html);
    const output = execFileSync(process.execPath, ['--no-warnings', script, '--import'], {
      env: { ...env, PONYTAIL_BAND_DIR: bandDir, ...extra }, timeout: 5000, encoding: 'utf8',
    });
    const { renderer, templateError } = JSON.parse(output);
    return { renderer, templateError, html: fs.readFileSync(boardFile, 'utf8') };
  }

  const standalone = importBoard('standalone', `<html><head><title>Old</title></head><body><span id="board-summary"></span>${dataBlock}</body></html>`);
  assert.equal(standalone.renderer, 'standalone');
  // The fallback says why the template was not used.
  assert.match(standalone.templateError, /Ponytail board sources missing under .*absent/);
  assert.match(standalone.html, /<title>Ponytail Board<\/title>/);
  const row = ['2026-01-01 00:00', 'demo', 'One', '-', '2', '1.5', '1,234', '', '', 'm'];
  assert.deepEqual(showBoard(standalone.html), [`1 task(s) · Ponytail template not used: ${standalone.templateError}`, row]);
  // Without a Ponytail the plain table is what the user expects.
  const alone = importBoard('alone', '', { HOME: dir, CLAUDE_CONFIG_DIR: '', PONYTAIL_PLUGIN_DIR: '' });
  assert.deepEqual([alone.templateError, ...showBoard(alone.html)], ['no Ponytail install found', '1 task(s)', row]);

  // A linked ledger out of reach is not left out in silence.
  const bandDir = path.join(dir, 'alone');
  fs.symlinkSync('circle.csv', path.join(bandDir, 'circle.csv'));
  fs.writeFileSync(path.join(bandDir, 'board.html'), 'OLD-PAGE');
  const { status, stderr } = spawnSync(process.execPath, ['--no-warnings', script, '--import'], { env: { ...env, PONYTAIL_BAND_DIR: bandDir }, timeout: 5000, encoding: 'utf8' });
  assert.deepEqual([status, fs.readFileSync(path.join(bandDir, 'board.html'), 'utf8')], [1, 'OLD-PAGE']);
  assert.match(stderr, /ELOOP.*circle\.csv/);

  // A page Ponytail 5.4.0 rendered needs fields that only its template fills in: with fresh rows alone it lists none.
  const ponytail = importBoard('ponytail', `<html><body>OLD-PAGE${dataBlock}</body></html>`);
  assert.equal(ponytail.renderer, 'standalone');
  assert.match(ponytail.templateError, /Ponytail board sources missing/);
  assert.doesNotMatch(ponytail.html, /OLD-PAGE/);
  assert.deepEqual(showBoard(ponytail.html)[1], row);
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

  withLedgerLock(dir, () => assert.equal(fs.existsSync(orphan), false)); // Gone before the first ledger is read.

  assert.equal(fs.existsSync(ledger), true);
});

function setLockTimeout(t, ms) {
  const before = process.env.PONYTAIL_LOCK_TIMEOUT_MS;
  t.after(() => { if (before === undefined) delete process.env.PONYTAIL_LOCK_TIMEOUT_MS; else process.env.PONYTAIL_LOCK_TIMEOUT_MS = before; });
  process.env.PONYTAIL_LOCK_TIMEOUT_MS = ms;
}

test('withLedgerLock does not reap a lock held by a live process', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, '.agy-band.lock');
  const writeLock = (pid, ageMs) => {
    fs.writeFileSync(lockPath, `${pid}:${Date.now()}:1\n`);
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(lockPath, when, when);
  };
  let entered = 0;
  const enter = () => withLedgerLock(dir, () => { entered++; });
  setLockTimeout(t, 200);

  for (const ageMs of [60000, -60 * 60 * 1000]) { // On a file server whose clock is ahead, a new lock has a date in the future.
    writeLock(process.pid, ageMs);
    assert.throws(enter, /Timed out waiting for ledger lock/);
  }
  assert.equal(entered, 0);

  writeLock(process.pid, 6 * 60 * 1000);
  enter();
  assert.equal(entered, 1);

  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  for (const ageMs of [60000, -60 * 60 * 1000]) { // The second one died before the clock was set back an hour.
    writeLock(deadPid, ageMs);
    fs.cpSync(lockPath, lockPath + '.reap', { preserveTimestamps: true }); // It was itself replacing a lock.
    enter();
  }
  assert.equal(entered, 3);
});

test('withLedgerLock lets one process replace a stale lock and leaves none behind when it cannot write', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => {
    fs.chmodSync(dir, 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const lockPath = path.join(dir, '.agy-band.lock');
  // Ponytail 5.4.0 releases both files by dating them back to 1980.
  const retire = file => {
    fs.writeFileSync(file, '1:2:3\n');
    fs.utimesSync(file, 315532800, 315532800);
  };
  const { openSync } = fs;
  const opened = t.mock.method(fs, 'openSync');
  let entered = 0;
  const enter = () => withLedgerLock(dir, () => { entered++; });
  setLockTimeout(t, 100);

  retire(lockPath);
  retire(lockPath + '.reap');
  fs.writeFileSync(lockPath + '.tmp.1.2.3', ''); // Another process is replacing this very lock.
  assert.throws(enter, /Timed out waiting for ledger lock/);
  assert.ok(opened.mock.callCount() < 30, 'it waits between two attempts');
  retire(lockPath + '.tmp.1.2.3'); // That process died.
  const waits = t.mock.method(Atomics, 'wait');
  enter();
  assert.equal(entered, 1);
  assert.equal(waits.mock.callCount(), 0, 'it takes a lock at once after removing the old one');
  assert.deepEqual(fs.readdirSync(dir), []);

  retire(lockPath);
  opened.mock.mockImplementation((file, flags) => {
    if (file.endsWith('.reap')) fs.writeFileSync(lockPath, process.pid + ':4:5\n'); // Another process was faster.
    return openSync(file, flags);
  });
  assert.throws(enter, /Timed out waiting for ledger lock/);
  opened.mock.restore();
  fs.rmSync(lockPath);

  // Another process took this one's lock before it held a token.
  const { writeSync } = fs;
  const written = t.mock.method(fs, 'writeSync', (fd, text) => {
    fs.rmSync(lockPath);
    fs.writeFileSync(lockPath, process.pid + ':4:5\n');
    return writeSync(fd, text);
  });
  assert.throws(enter, /Timed out waiting for ledger lock/);
  written.mock.restore();

  fs.writeFileSync(lockPath, '1'.repeat(300)); // Damaged.
  fs.utimesSync(lockPath, 315532800, 315532800);
  enter();
  assert.equal(entered, 2);

  withLedgerLock(dir, () => fs.writeFileSync(lockPath, 'taken over'));
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'taken over');
  fs.rmSync(lockPath);

  t.mock.method(fs, 'writeSync', () => { throw new Error('ENOSPC: no space left on device'); });
  assert.throws(enter, /ENOSPC/);
  assert.deepEqual(fs.readdirSync(dir), []);

  retire(lockPath);
  fs.chmodSync(dir, 0o555);
  if (process.getuid() !== 0) assert.throws(enter, /EACCES/); // Root can write there.
  assert.equal(entered, 2);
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
  // A session that never used a token, and two whose header lacks the folder or a readable start. The archive is read first.
  const archive = path.join(dir, 'archived_sessions');
  fs.mkdirSync(archive);
  for (const [last, cwd, timestamp, folder] of [['c', '/work/unused', '2026-01-01T00:00:00Z', sessions], ['d', undefined, '2026-01-01T00:00:00Z', archive], ['e', '/work/demo', 'soon', sessions]])
    fs.writeFileSync(path.join(folder, `rollout-${id.slice(0, -1) + last}.jsonl`), JSON.stringify(
      { type: 'session_meta', payload: { id: id.slice(0, -1) + last, cwd, timestamp } }) + '\n');

  const res = spawnSync(process.execPath, ['--no-warnings', script, '--import'], { env, timeout: 5000, encoding: 'utf8' });

  assert.equal(res.status, 0);
  const result = JSON.parse(res.stdout);
  assert.equal(result.sessions, 1);
  assert.equal(result.totalTasks, 1);
  const warnings = res.stderr.trim().split('\n');
  assert.equal(warnings.length, 4);
  assert.match(warnings[0], /^skip .*rollout-00000000-0000-0000-0000-00000000000d\.jsonl: no session header$/);
  assert.match(warnings[1], /^skip .*rollout-00000000-0000-0000-0000-00000000000a\.jsonl: EISDIR/);
  assert.match(warnings[2], /^skip .*rollout-00000000-0000-0000-0000-00000000000e\.jsonl: no session header$/);
  assert.equal(warnings[3], 'skip codex-00000000-0000-0000-0000-00000000000c: no token usage recorded as its own');
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.csv')), ['demo.csv']);
  const rows = parseCsvLocal(fs.readFileSync(path.join(dir, 'demo.csv'), 'utf8'));
  assert.equal(rows.length, 2);
  assert.equal(rows[1][0], 'codex-' + id);
});

test('history import follows a session file that is archived or brought back while it reads', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const place = (folder, last) => path.join(dir, folder, `rollout-00000000-0000-0000-0000-0000000000${last}.jsonl`);
  // In the order of the import. There are older copies of the one with 300 tokens, read before and after it.
  for (const [folder, last, total] of [['archived_sessions', 'a1', 100], ['archived_sessions', 'a2', 200], ['archived_sessions', 'a3', 70],
    ['archived_sessions', 'a4', 400], ['sessions', 'a3', 300], ['sessions/z', 'a3', 70], ['sessions/z', 'a5', 500]]) {
    const records = [
      { type: 'session_meta', payload: { id: '00000000-0000-0000-0000-0000000000' + last, cwd: '/work/demo', timestamp: '2026-01-01T00:00:00Z' } },
      { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total, output_tokens: 10 } } } },
    ];
    fs.mkdirSync(path.join(dir, folder), { recursive: true });
    fs.writeFileSync(place(folder, last), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  }
  // Two copies that cannot be read, each beside one that can.
  fs.mkdirSync(place('sessions', 'a1'));
  fs.symlinkSync('gone', place('sessions', 'a4'));
  // One comes back while the import opens its first file. Just before their turn, the sixth is archived over the copy read already
  // and the ninth leaves both folders.
  const moves = { 1: [place('archived_sessions', 'a2'), place('sessions', 'a2')], 6: [place('sessions', 'a3'), place('archived_sessions', 'a3')],
    9: [place('sessions/z', 'a5'), path.join(dir, 'elsewhere')] };
  const shim = path.join(dir, 'shim.js');
  fs.writeFileSync(shim, `const fs = require('fs'), { createReadStream } = fs, moves = ${JSON.stringify(moves)};
let count = 0;
fs.createReadStream = (...args) => { if (moves[++count]) fs.renameSync(...moves[count]); return createReadStream(...args); };\n`);
  const env = { ...process.env, CODEX_HOME: dir, PONYTAIL_BAND_DIR: dir, PONYTAIL_PLUGIN_DIR: path.join(dir, 'absent'), NODE_OPTIONS: `--require "${shim}"` };

  const res = spawnSync(process.execPath, ['--no-warnings', script, '--import'], { env, timeout: 5000, encoding: 'utf8' });

  assert.equal(res.status, 0, res.stderr);
  const rows = parseCsvLocal(fs.readFileSync(path.join(dir, 'demo.csv'), 'utf8')).slice(1);
  assert.deepEqual(rows.map(row => row[7]).sort(), ['100', '200', '300', '400']);
  assert.match(res.stderr, /^skip .*sessions.*a1\.jsonl: EISDIR.*\nskip .*a4\.jsonl: ENOENT.*\nskip .*a5\.jsonl: ENOENT.*\n$/);
});

test('history import keeps one row per session, with the highest count of an active and archived copy', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CODEX_HOME: dir, PONYTAIL_BAND_DIR: dir, PONYTAIL_PLUGIN_DIR: path.join(dir, 'absent') };
  // Tokens, turns, and whether the last turn's end is there. The fuller copy is the active one for one session and the archived
  // one for the next, so neither directory order wins by accident. A turn can end without more tokens.
  const copies = [
    ['00000000-0000-0000-0000-0000000000d1', [200, 1], [100, 2, true]],
    ['00000000-0000-0000-0000-0000000000d2', [100, 2, true], [300, 1]],
    ['00000000-0000-0000-0000-0000000000d3', [100, 2], [100, 1, true]],
    ['00000000-0000-0000-0000-0000000000d4', [100, 1, true], [100, 2]],
    ['00000000-0000-0000-0000-0000000000d5', [100, 1, true], [100, 1]],
    ['00000000-0000-0000-0000-0000000000d6', [100, 1], [100, 1, true]],
  ];
  for (const [id, active, archived] of copies) {
    for (const [sub, [total, turns, ended]] of [['sessions', active], ['archived_sessions', archived]]) {
      const records = [
        { type: 'session_meta', payload: { id, cwd: '/work/demo', timestamp: '2026-01-01T00:00:00Z' } },
        ...Array.from({ length: turns }, (_, i) => ({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't' + i } })),
        { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total, output_tokens: 10 } } } },
        ...(ended ? [{ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't0', duration_ms: 60000 } }] : []),
      ];
      fs.mkdirSync(path.join(dir, sub), { recursive: true });
      fs.writeFileSync(path.join(dir, sub, `rollout-${id}.jsonl`), records.map(r => JSON.stringify(r)).join('\n') + '\n');
    }
  }

  const res = spawnSync(process.execPath, ['--no-warnings', script, '--import'], { env, timeout: 5000, encoding: 'utf8' });

  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).sessions, 6);
  const rows = parseCsvLocal(fs.readFileSync(path.join(dir, 'demo.csv'), 'utf8')).slice(1);
  assert.deepEqual(rows.map(row => [row[0].slice(-2), row[7], row[5], row[6]].join(' ')).sort(),
    ['d1 200 1 0.0', 'd2 300 1 0.0', 'd3 100 2 0.0', 'd4 100 2 0.0', 'd5 100 1 1.0', 'd6 100 1 1.0']);
});

test('a session counts what its own rollout files add: after going back, in a fork, at the context limit, and when an older Codex began it', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CODEX_HOME: dir, PONYTAIL_BAND_DIR: dir, PONYTAIL_PLUGIN_DIR: path.join(dir, 'absent') };
  const run = (args, input) => execFileSync(process.execPath, ['--no-warnings', script, ...args], { env, input, timeout: 5000, encoding: 'utf8' });
  const [root, second, third, fourth, fork, old, long, none, titled, cut, redone, restarted, copied, edited, unknown] = ['a1', 'a2', 'a7', 'a8', 'a3', 'a4', 'a5', 'a6', 'a9', 'aa', 'ab', 'ac', 'ad', 'ae', 'af'].map(n => '00000000-0000-0000-0000-0000000000' + n);
  const usage = total => ({ total_tokens: total, output_tokens: total / 5 });
  const spend = (id, turn, total, own = 100) => ({ type: 'token_usage_record', payload: { thread_id: id, turn_id: turn, usage: usage(own), thread_token_usage: usage(total) } });
  const event = payload => ({ type: 'event_msg', payload });
  const count = total => event({ type: 'token_count', info: { total_token_usage: usage(total) } });
  function rollout(folder, hour, name, meta, records) {
    const file = path.join(dir, folder, `rollout-2026-01-01T0${hour}-00-00-${name}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = { id: name.slice(0, 36), cwd: '/work/demo', timestamp: `2026-01-01T0${hour}:00:00Z`, ...meta };
    fs.writeFileSync(file, [{ type: 'session_meta', payload }, ...records].map(r => JSON.stringify(r)).join('\n') + '\n');
    return file;
  }
  const rows = () => parseCsvLocal(fs.readFileSync(path.join(dir, 'demo.csv'), 'utf8')).slice(1)
    .map(row => [row[0].slice(6), row[3], ...row.slice(5, 9), row[15]]);
  const ended = (turn, minutes) => event({ type: 'task_complete', turn_id: turn, duration_ms: minutes * 60000 });
  const prompt = (text, model) => [{ type: 'turn_context', payload: { model } }, event({ type: 'user_message', message: text })];
  const start = turn => event({ type: 'task_started', turn_id: turn });
  const stop = turn => event({ type: 'turn_aborted', turn_id: turn, duration_ms: 60000 });

  // Three turns, then back to the second prompt and one more turn: Codex goes on in a second file, from the turn it kept.
  rollout('sessions', 0, root, {}, [...prompt('First prompt', 'gpt-1'), spend(root, 'r1', 100), ended('r1', 1), spend(root, 'r2', 200), spend(root, 'r3', 300)]);
  const back = { history_base: { thread_id: root } };
  const later = rollout('sessions', 1, `${root}_${second}`, back, [...prompt('Edited prompt', 'gpt-2'), spend(root, 'r4', 200)]);
  rollout('archived_sessions', 1, `${root}_${second}`, back, [spend(root, 'r4', 200)]);
  // Then back to the first prompt: that file starts from nothing.
  const last = rollout('sessions', 2, `${root}_${third}`, {}, [...prompt('Edited again', 'gpt-2'), spend(root, 'r5', 100), ended('r5', 2), ...prompt('Last', 'gpt-3'), spend(root, 'r6', 200)]);
  // Back a third time, and stopped before the first response: Codex has only noted the count of the turns it kept.
  const stopped = rollout('sessions', 3, `${root}_${fourth}`, back, [start('r7'), count(100), stop('r7')]);
  fs.writeFileSync(path.join(dir, 'sessions', `rollout-2026-01-01T04-00-00-${root}_${old}.jsonl`), ''); // Codex was killed before it wrote the header.
  const rootRow = [root, 'First prompt', '7', '4.0', '600', '120', 'Codex · gpt 3'];
  run([], JSON.stringify({ hook_event_name: 'Stop', session_id: root, transcript_path: last }));
  assert.deepEqual(rows(), [rootRow]); // Read from the last file first, then from the others.
  run([], JSON.stringify({ hook_event_name: 'Interrupt', session_id: root, transcript_path: stopped }));
  assert.deepEqual(rows(), [rootRow]);
  assert.equal(parseCsvLocal(fs.readFileSync(path.join(dir, 'demo.csv'), 'utf8'))[1][1], formatStamp(Date.parse('2026-01-01T00:00:00Z')));

  // Two turns in a fork, whose counter goes on from the 300 tokens it inherited; up to 0.3.4 they were in its row too.
  // Its first response reported no tokens, and its last turn was interrupted before the first response.
  rollout('sessions', 2, fork, { forked_from_id: root, history_base: { thread_id: root } }, [spend(fork, 'f1', 300, 0), spend(fork, 'f1', 400), spend(fork, 'f2', 500),
    start('f3'), stop('f3')]);
  fs.appendFileSync(path.join(dir, 'demo.csv'), `codex-${fork},,demo,,,2,0.0,500,100,,,,,,,\n`);
  // An old fork row that counted more than its file holds now, inherited tokens included.
  rollout('sessions', 7, cut, { forked_from_id: root, history_base: { thread_id: root } }, [spend(cut, 'c1', 400)]);
  const cutRow = [cut, '', '3', '0.0', '600', '120', 'Codex'];
  fs.appendFileSync(path.join(dir, 'demo.csv'), `codex-${cut},,demo,,,3,0.0,600,120,,,,,,,Codex\n`);
  // A fork that this version recorded, with a turn that this reading of its file does not hold.
  rollout('sessions', 6, titled, { forked_from_id: root, history_base: { thread_id: root } }, [...prompt('Another way', 'gpt-2'), spend(titled, 't1', 400), spend(titled, 't2', 500)]);
  fs.appendFileSync(path.join(dir, 'demo.csv'), `codex-${titled},,demo,Another way,,3,0.0,300,60,,,,,,,Codex\n`);
  // Back to a turn that spent nothing: the second file goes on from the whole count of the first.
  const first = rollout('sessions', 8, redone, {}, [spend(redone, 'd1', 100)]);
  rollout('sessions', 9, `${redone}_${second}`, { history_base: { thread_id: redone } }, [spend(redone, 'd2', 200)]);
  // One turn under a Codex that wrote only token_count events, then one under a newer Codex.
  // A request that exceeds the context window: Codex puts the window size in the count, and goes on from there.
  const full = event({ type: 'token_count', info: { total_token_usage: { total_tokens: 9000, input_tokens: 0, output_tokens: 0 } } });
  const afterFull = event({ type: 'token_count', info: { total_token_usage: { total_tokens: 9100, input_tokens: 80, output_tokens: 20 } } });
  const oldFile = rollout('sessions', 3, old, {}, [start('o1'), count(100), full, afterFull, start('o2'), spend(old, 'o2', 100), afterFull]);
  rollout('sessions', 4, long, {}, [start('l1'), full, start('l2'), spend(long, 'l2', 100), afterFull]);
  rollout('sessions', 5, none, {}, [start('n1'), full]);
  // A first prompt that did not fit, then one stopped before its answer, both left behind by going back to the start: the first
  // file spent nothing. The user went back once more and has written nothing since.
  rollout('sessions', 5, restarted, {}, [...prompt('Too long', 'gpt-1'), start('s1'), full, start('s2'), stop('s2')]);
  rollout('sessions', 6, `${restarted}_${second}`, {}, [...prompt('Shorter', 'gpt-2'), spend(restarted, 's3', 100)]);
  rollout('sessions', 7, `${restarted}_${third}`, {}, []);
  // A file that opens with a copy of the parent's turns: one stopped there, the one that was cut off to start this session, then
  // two of its own, the second stopped before its first response.
  const aborted = (turn, hour, extra) => event({ type: 'turn_aborted', turn_id: turn, started_at: Date.parse(`2026-01-01T0${hour}:00:00Z`) / 1000, ...extra });
  rollout('sessions', 8, copied, { forked_from_id: root, timestamp: '2026-01-01T08:00:00.900Z' }, [{ type: 'session_meta', payload: { id: root } }, start('p1'), aborted('p1', 7, { duration_ms: 60000 }),
    start('p2'), aborted('p2', 8), spend(copied, 'k1', 100), start('k2'), aborted('k2', 8, { duration_ms: 60000 })]);
  rollout('sessions', 9, `${copied}_${second}`, { forked_from_id: root, history_base: { thread_id: copied } }, prompt('Its own prompt'));
  // A fork whose first prompt was stopped and then edited: its first file spent nothing, and starts with the parent's count.
  rollout('sessions', 7, edited, { forked_from_id: root, history_base: { thread_id: root } }, [...prompt('Stopped', 'gpt-1'), start('e1'), count(300), stop('e1')]);
  rollout('sessions', 8, `${edited}_${second}`, { forked_from_id: root, history_base: { thread_id: edited } }, [...prompt('Edited', 'gpt-2'), spend(edited, 'e2', 400)]);
  // A fork by an older Codex, whose file does not tell what it used itself: its row stays as 0.3.4 recorded it.
  rollout('sessions', 9, unknown, { forked_from_id: root }, [start('u1'), count(300)]);
  fs.appendFileSync(path.join(dir, 'demo.csv'), `codex-${unknown},,demo,,,1,0.0,300,60,,,,,,,Codex\n`);
  // What 0.3.4 recorded for these three.
  for (const id of [long, none, restarted]) fs.appendFileSync(path.join(dir, 'demo.csv'), `codex-${id},,demo,,,1,0.0,9000,0,,,,,,,Codex\n`);
  run(['--import']);
  const forkRow = [fork, 'Codex · ' + fork.slice(-8), '3', '1.0', '200', '40', 'Codex'];
  const oldRow = minutes => [old, 'Codex · ' + old.slice(-8), '2', minutes, '300', '60', 'Codex'];
  const longRow = [long, 'Codex · ' + long.slice(-8), '1', '0.0', '100', '20', 'Codex'];
  const noneRow = [none, 'Codex · ' + none.slice(-8), '0', '0.0', '0', '0', 'Codex'];
  const restartedRow = [restarted, 'Too long', '2', '1.0', '100', '20', 'Codex · gpt 2'];
  const titledRow = [titled, 'Another way', '3', '0.0', '300', '60', 'Codex'];
  const copiedRow = [copied, 'Its own prompt', '2', '1.0', '100', '20', 'Codex'];
  const editedRow = [edited, 'Stopped', '2', '1.0', '100', '20', 'Codex · gpt 2'];
  const unknownRow = [unknown, '', '1', '0.0', '300', '60', 'Codex'];
  const redoneRow = [redone, 'Codex · ' + redone.slice(-8), '2', '0.0', '200', '40', 'Codex'];
  assert.deepEqual(rows(), [rootRow, forkRow, cutRow, titledRow, unknownRow, longRow, noneRow, restartedRow, oldRow('0.0'), editedRow, redoneRow, copiedRow]);

  // With one of its files gone a session adds up to less, so its row stays; at an equal count the newer reading counts.
  for (const folder of ['sessions', 'archived_sessions']) fs.rmSync(path.join(dir, folder, path.basename(later)));
  fs.rmSync(first);
  fs.appendFileSync(oldFile, JSON.stringify(event({ type: 'task_complete', turn_id: 'o1', duration_ms: 60000 })) + '\n');
  run(['--import']);
  assert.deepEqual(rows(), [rootRow, forkRow, cutRow, titledRow, unknownRow, longRow, noneRow, restartedRow, oldRow('1.0'), editedRow, redoneRow, copiedRow]);
});

test('history import reads dated folders into the default ledger folder and writes whole rows and a readable board', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, TZ: 'Europe/Istanbul', PONYTAIL_PLUGIN_DIR: path.join(home, 'absent') };
  for (const name of ['CODEX_HOME', 'XDG_CONFIG_HOME', 'PONYTAIL_BAND_DIR']) delete env[name];
  const [modern, legacy] = ['d1', 'd2'].map(n => '00000000-0000-0000-0000-0000000000' + n);
  const title = 'say "hi", a """b""" <b></script>';
  const usage = (total, output) => ({ total_tokens: total, input_tokens: total - output, output_tokens: output });
  const event = payload => ({ type: 'event_msg', payload });
  const count = (total, output) => event({ type: 'token_count', info: { total_token_usage: usage(total, output) } });
  // Each record is longer than one read of the file (64 KB).
  const spend = (turn, total, output) => ({ type: 'token_usage_record', payload: { pad: '.'.repeat(70000), thread_id: modern, turn_id: turn, usage: usage(100, 10), thread_token_usage: usage(total, output) } });
  const model = name => ({ type: 'turn_context', payload: { model: name } });
  const turn = (id, seconds, ...records) => [event({ type: 'task_started', turn_id: id }), ...records, event({ type: 'task_complete', turn_id: id, duration_ms: seconds * 1000 })];
  function rollout(id, project, records) {
    const file = path.join(home, '.codex/sessions/2026/03/04', `rollout-2026-03-04T21-07-00-${id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Codex starts a session at 21:07 UTC, which is the next day in Istanbul.
    const meta = { type: 'session_meta', payload: { id, cwd: '/work/' + project, timestamp: '2026-03-04T21:07:00Z' } };
    const text = pad => [meta, { pad }, ...records].map(r => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n');
    // The pasted prompt has a letter of three bytes: the first read of the file ends inside it.
    fs.writeFileSync(file, text('.'.repeat(65535 - Buffer.byteLength(text('').split('\u2028')[0]))));
  }
  // JSON leaves the Unicode line separators in a pasted prompt as they are; they do not end a record.
  const pasted = title.replace(' a', '\u2028a').replace(' <', '\u2029<');
  // Lines that say nothing about usage, or are damaged, in the middle of a session that goes on.
  const noise = ['{"broken":', { type: 'ghost' }, event({ type: 'token_count', info: null }), event({ type: 'agent_message', message: 'done' })];
  rollout(modern, 'one', [model('gpt-1'), event({ type: 'user_message', message: pasted }), ...turn('m1', 60, spend('m1', 100, 10), count(900, 90)), ...noise,
    event({ type: 'user_message', message: 'Second prompt' }), model('gpt-2'), ...turn('m2', 90, spend('m2', 250, 30), count(999, 99))]);
  rollout(legacy, 'two words', [model('gpt-1'), ...turn('o1', 60, count(100, 10)), ...noise, model('gpt-2'), ...turn('o2', 30, count(250, 30))]);
  const row = (id, project, name, minutes) => [`codex-${id}`, '2026-03-05 00:07', project, name, '', '2', minutes, '250', '30', '', '', '', '', '', 'import', 'Codex · gpt 2'];
  const expected = [row(modern, 'one', title, '2.5'), row(legacy, 'two words', 'Codex · ' + legacy.slice(-8), '1.5')];

  const ledgers = dir => ['one', 'two_words'].map(name => parseCsvLocal(fs.readFileSync(path.join(dir, 'ponytail/band', name + '.csv'), 'utf8'))[1]);
  const run = extra => JSON.parse(execFileSync(process.execPath, ['--no-warnings', script, '--import'], { env: { ...env, ...extra }, timeout: 5000, encoding: 'utf8' }));
  run();
  const { boardFile } = run();
  assert.deepEqual(ledgers(path.join(home, '.config')), expected);
  const [, data] = /id="board-data">([^]*?)<\/script>/.exec(fs.readFileSync(boardFile, 'utf8'));
  assert.deepEqual(JSON.parse(data).tasks.map(task => [task.started, task.project, task.name, task.turns, task.agentMinutes, task.tokens, task.model]),
    expected.map(r => [r[1], r[2], r[3], Number(r[5]), Number(r[6]), Number(r[7]), r[15]]));

  run({ XDG_CONFIG_HOME: path.join(home, 'xdg') });
  assert.deepEqual(ledgers(path.join(home, 'xdg')), expected);
});

test('history import keeps rows another writer adds while the ledger is merged', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = '00000000-0000-0000-0000-0000000000e1';
  const records = [
    { type: 'session_meta', payload: { id, cwd: '/work/demo', timestamp: '2026-01-01T00:00:00Z' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 100, output_tokens: 20 } } } },
  ];
  fs.mkdirSync(path.join(dir, 'sessions'));
  fs.writeFileSync(path.join(dir, 'sessions', `rollout-${id}.jsonl`), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  const ledger = path.join(dir, 'demo.csv');
  const claudeRow = key => CSV_HEADER.split(',').map((_, i) => (i === 0 ? key : i === 2 ? 'demo' : '')).join(',');
  // Claude's Ponytail writes without the ledger lock. 'append' adds its row after our temp file is written;
  // 'torn' makes our first read see the empty file of its non-atomic rewrite; 'endless' appends after every
  // temp-file write, so the ledger never settles.
  const shim = path.join(dir, 'other-writer.cjs');
  fs.writeFileSync(shim, `
const fs = require('node:fs');
const ledger = ${JSON.stringify(ledger)};
const { writeFileSync, readFileSync } = fs;
let done = false;
if (process.env.OTHER_WRITER !== 'torn') {
  fs.writeFileSync = function (file, ...rest) {
    const result = writeFileSync.call(this, file, ...rest);
    if (!done && String(file).startsWith(ledger + '.tmp.')) {
      done = process.env.OTHER_WRITER === 'append';
      fs.appendFileSync(ledger, ${JSON.stringify(claudeRow('claude-late'))} + '\\n');
    }
    return result;
  };
} else {
  fs.readFileSync = function (file, ...rest) {
    if (!done && file === ledger) {
      done = true;
      return '';
    }
    return readFileSync.call(this, file, ...rest);
  };
}
`);

  for (const mode of ['append', 'torn']) {
    fs.writeFileSync(ledger, [CSV_HEADER, claudeRow('claude-early')].join('\n') + '\n');
    const env = {
      ...process.env, CODEX_HOME: dir, PONYTAIL_BAND_DIR: dir, PONYTAIL_PLUGIN_DIR: path.join(dir, 'absent'),
      OTHER_WRITER: mode, NODE_OPTIONS: `--require "${shim}"`,
    };
    const res = spawnSync(process.execPath, ['--no-warnings', script, '--import'], { env, timeout: 5000, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const keys = parseCsvLocal(fs.readFileSync(ledger, 'utf8')).slice(1).map(row => row[0]).sort();
    const expected = mode === 'append' ? ['claude-early', 'claude-late', `codex-${id}`] : ['claude-early', `codex-${id}`];
    assert.deepEqual(keys, expected, mode);
  }

  fs.writeFileSync(ledger, [CSV_HEADER, claudeRow('claude-early')].join('\n') + '\n');
  const endless = spawnSync(process.execPath, ['--no-warnings', script, '--import'], {
    env: {
      ...process.env, CODEX_HOME: dir, PONYTAIL_BAND_DIR: dir, PONYTAIL_PLUGIN_DIR: path.join(dir, 'absent'),
      OTHER_WRITER: 'endless', NODE_OPTIONS: `--require "${shim}"`,
    },
    timeout: 5000,
    encoding: 'utf8',
  });
  assert.equal(endless.status, 1, endless.stderr);
  assert.equal(endless.stderr.trim(), `Ledger kept changing during the write: ${ledger}`);
  const endlessKeys = parseCsvLocal(fs.readFileSync(ledger, 'utf8')).slice(1).map(row => row[0]);
  assert.deepEqual(endlessKeys, ['claude-early', ...Array(5).fill('claude-late')]);
});

test('history import keeps a ledger header that Ponytail extended and pads its rows to it', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CODEX_HOME: dir, PONYTAIL_BAND_DIR: dir, PONYTAIL_PLUGIN_DIR: path.join(dir, 'absent') };
  const id = '00000000-0000-0000-0000-0000000000f1';
  const records = [
    { type: 'session_meta', payload: { id, cwd: '/work/demo', timestamp: '2026-01-01T00:00:00Z' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 100, output_tokens: 10 } } } },
  ];
  fs.mkdirSync(path.join(dir, 'sessions'));
  fs.writeFileSync(path.join(dir, 'sessions', `rollout-${id}.jsonl`), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  // Ponytail 5.4.0 writes its header with a trailing import_usage column. The last one is the user's own.
  const header = CSV_HEADER + ',import_usage,"Budget (""USD"", max)"';
  const claude = 'claude-1,2026-01-01 00:00,demo,Claude task,0.5,1,1.0,10,5,,,,,,,Claude,v1.abc,12';
  const ledger = path.join(dir, 'demo.csv');
  fs.writeFileSync(ledger, `${header}\n${claude}\n`);

  const res = spawnSync(process.execPath, ['--no-warnings', script, '--import'], { env, timeout: 5000, encoding: 'utf8' });

  assert.equal(res.status, 0, res.stderr);
  const lines = fs.readFileSync(ledger, 'utf8').trimEnd().split('\n');
  assert.equal(lines[0], header);
  assert.equal(lines[1], claude);
  const rows = parseCsvLocal(lines.join('\n')).slice(1);
  assert.equal(rows[1][0], `codex-${id}`);
  assert.equal(rows[1].length, 18);
  assert.equal(rows[1][16], '');

  // What the user writes into their own column stays: the row compares equal, so a second import leaves the file alone.
  fs.writeFileSync(ledger, fs.readFileSync(ledger, 'utf8').replace(/,\n$/, ',7\n'));
  const before = fs.statSync(ledger);
  const again = spawnSync(process.execPath, ['--no-warnings', script, '--import'], { env, timeout: 5000, encoding: 'utf8' });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(fs.statSync(ledger).ino, before.ino);

  // Ponytail 5.4.0 writes its own header over the user's: the value stays in the row.
  const cut = fs.readFileSync(ledger, 'utf8').replace(header, CSV_HEADER + ',import_usage');
  fs.writeFileSync(ledger, cut);
  spawnSync(process.execPath, ['--no-warnings', script, '--import'], { env, timeout: 5000 });
  assert.equal(fs.readFileSync(ledger, 'utf8'), cut);

  // A header that is not an extension of ours is still refused.
  fs.writeFileSync(ledger, `key,other\nx,y\n`);
  const refused = spawnSync(process.execPath, ['--no-warnings', script, '--import'], { env, timeout: 5000, encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Unknown ledger schema/);
  // Codex shows this message of a hook, but not what a failed one writes to stderr.
  const input = JSON.stringify({ session_id: id, transcript_path: path.join(dir, 'sessions', `rollout-${id}.jsonl`) });
  const hook = spawnSync(process.execPath, ['--no-warnings', script], { env, input, timeout: 5000, encoding: 'utf8' });
  assert.equal(hook.status, 0, hook.stderr);
  assert.deepEqual(JSON.parse(hook.stdout), { systemMessage: 'Ponytail Band: Unknown ledger schema in ' + ledger });
  assert.equal(fs.readFileSync(ledger, 'utf8'), 'key,other\nx,y\n');
});

test('history import loads a Ponytail 5.4.0-style board with .mjs imports and indexes Codex sessions for it', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pluginDir = path.join(dir, 'ponytail');
  const band = path.join(pluginDir, 'hooks', 'band');
  fs.mkdirSync(band, { recursive: true });
  fs.writeFileSync(path.join(band, 'logo.ts'), `export const LOGO: string = 'L';\n`);
  fs.writeFileSync(path.join(band, 'rows.mjs'), `function parseCsv(text) { return text.trim().split('\\n').map(l => l.split(',')) }
const count = rows => rows.length
export { parseCsv, count as rowCount }
`);
  fs.writeFileSync(path.join(band, 'board.ts'), `import { parseCsv, rowCount as size } from './rows.mjs'
import { LOGO } from './logo'
export type Task = { key: string }
export { parseCsv }
export function tasksFrom(text: string): Task[] { return parseCsv(text).slice(1).map(r => ({ key: r[0] })) }
export function boardHtml(tasks: Task[], now: number, metadata = ''): string {
  return LOGO + ':' + size(tasks) + ':' + tasks.map(t => t.key).sort().join('|') + ':' + metadata.slice(0, 1000)
}
`);
  const ledgerDir = path.join(dir, 'band');
  fs.mkdirSync(ledgerDir);
  // The key of a Claude session: its ID and its start.
  const session = '00000000-0000-0000-0000-0000000000c4';
  fs.writeFileSync(path.join(ledgerDir, 'demo.csv'), `${CSV_HEADER}\nclaude-1,2026-01-01 00:00,demo\n${session}-1767225600,2026-01-01 00:00,demo\n`);
  const index = path.join(ledgerDir, 'board-threads.json');
  const claude = '{"claude-1":{"kind":"chat","title":"Kept"}';
  fs.writeFileSync(index, claude + ',"codex-00000000-0000-0000-0000":{"kind":"chat","title":"Kept"}}', { mode: 0o600 });
  const id = '00000000-0000-0000-0000-0000000000c1';
  // Ponytail reads trailing digits of a key as a start time, so this one is looked up without its last group.
  const child = '00000000-0000-0000-0000-000000000002';
  // Its own subagent, whose record names the parent only in the source.
  const grandchild = '00000000-0000-0000-0000-0000000000c3';
  fs.mkdirSync(path.join(dir, 'sessions'));
  const source = { subagent: { thread_spawn: { parent_thread_id: child, depth: 2 } } };
  for (const [key, extra] of [[id, {}], [child, { parent_thread_id: id }], [grandchild, { source }]]) {
    const records = [
      { type: 'session_meta', payload: { id: key, cwd: '/work/demo', timestamp: '2026-01-01T00:00:00Z', ...extra } },
      { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 100, output_tokens: 10 } } } },
    ];
    fs.writeFileSync(path.join(dir, 'sessions', `rollout-${key}.jsonl`), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  }
  const env = { ...process.env, CODEX_HOME: dir, PONYTAIL_BAND_DIR: ledgerDir, PONYTAIL_PLUGIN_DIR: pluginDir };
  const run = (args, input) => spawnSync(process.execPath, ['--no-warnings', script, ...args], { env, input, timeout: 5000, encoding: 'utf8' });
  function importBoard(metadata) {
    const res = run(['--import']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).renderer, 'ponytail');
    assert.equal(fs.readFileSync(path.join(ledgerDir, 'board.html'), 'utf8'), `L:5:${session}-1767225600|claude-1|codex-${child}|codex-${id}|codex-${grandchild}:${metadata}`);
  }

  // Ponytail 5.4.0's board lists a row under its project only through this index, so Codex sessions get entries.
  const codex = title => `"codex-00000000-0000-0000-0000":{"kind":"child",${title}"parent":"codex-${id}"},"codex-${id}":{"kind":"chat"},"codex-${grandchild}":{"kind":"child","parent":"codex-00000000-0000-0000-0000"}}`;
  const indexed = `${claude},${codex('"title":"Kept",')}`;
  importBoard(indexed);
  assert.equal(fs.readFileSync(index, 'utf8'), indexed);
  assert.equal(fs.statSync(index).mode & 0o777, 0o600);
  // The parent's own hook knows nothing of its subagents: their entries stay, and so does the file.
  const { ino } = fs.statSync(index);
  const input = JSON.stringify({ hook_event_name: 'Stop', session_id: id, transcript_path: path.join(dir, 'sessions', `rollout-${id}.jsonl`) });
  const hook = run([], input);
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(fs.readFileSync(index, 'utf8'), indexed);
  assert.equal(fs.statSync(index).ino, ino);

  // Ponytail scans the Claude history only while the file is missing or damaged, and then writes it. Until then nobody has
  // entered the other rows, and the page lists the sessions among those too.
  for (const damaged of ['{"claude-1":', 'null', '[]', '1', '']) {
    fs.writeFileSync(index, damaged);
    importBoard(`{"${session}":{"kind":"chat"},${codex('')}`);
    assert.equal(fs.readFileSync(index, 'utf8'), damaged);
  }
  fs.rmSync(index);
  importBoard(`{"${session}":{"kind":"chat"},${codex('')}`);
  assert.equal(fs.existsSync(index), false);

  // A file size limit stands in for a nearly full disk: first the index does not fit, then the page. The other one is written,
  // and Codex shows why something is missing.
  const page = path.join(ledgerDir, 'board.html');
  const limited = metadata => {
    fs.writeFileSync(index, metadata);
    fs.writeFileSync(page, 'old');
    const res = spawnSync('/bin/sh', ['-c', 'ulimit -f 100; exec "$0" --no-warnings "$1"', process.execPath, script], { env, input, timeout: 5000, encoding: 'utf8' });
    assert.match(JSON.parse(res.stdout).systemMessage, /^Ponytail Band: EFBIG/, res.stdout + res.stderr);
    return [fs.readFileSync(index, 'utf8'), fs.readFileSync(page, 'utf8').slice(0, 4)];
  };
  const large = 'x'.repeat(200000);
  const metadata = `{"claude-1":{"kind":"chat","title":"${large}"}}`;
  assert.deepEqual(limited(metadata), [metadata, 'L:5:']);
  fs.appendFileSync(path.join(ledgerDir, 'demo.csv'), `claude-${large},2026-01-01 00:00,demo\n`);
  assert.deepEqual(limited(claude + '}'), [`${claude},${codex('').replace(/"kind":"child","parent":"[^"]+"/g, '"kind":"chat"')}`, 'old']);
});

test('history import uses the newest complete Ponytail of all three tools, Claude Code on ties, and honors the override', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: '',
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
  writeBoard(path.join(claudeCache, '1.12.0'), 'Partial board');
  fs.rmSync(path.join(claudeCache, '1.12.0', 'hooks', 'band', 'logo.ts'));
  fs.mkdirSync(path.dirname(codexCache), { recursive: true });
  fs.writeFileSync(codexCache, '');
  checkBoard('Claude board');

  fs.rmSync(codexCache);
  // An older Codex copy does not replace the newer Claude Code one.
  writeBoard(path.join(codexCache, '1.0.0'), 'Codex board');
  checkBoard('Claude board');

  // A newer Codex copy wins; its package.json version counts, not the directory name.
  writeBoard(path.join(codexCache, 'current'), 'Newer Codex board');
  fs.writeFileSync(path.join(codexCache, 'current', 'package.json'), JSON.stringify({ version: '1.13.0' }));
  checkBoard('Newer Codex board');

  // Antigravity, and a user of Codex, keep one copy in a folder that is not named after the version: without one it ranks last.
  let newest = 'Newer Codex board';
  [path.join(home, '.gemini/config'), path.join(home, '.gemini/extensions'), env.CODEX_HOME, path.join(home, '.codex')].forEach((folder, i) => {
    const copy = path.join(folder, folder.endsWith('extensions') ? '' : 'plugins', 'ponytail');
    writeBoard(copy, copy);
    checkBoard(newest);
    fs.writeFileSync(path.join(copy, 'package.json'), JSON.stringify({ version: '1.13.' + i }));
    checkBoard(newest = copy);
  });

  // On equal versions the Claude Code copy wins, since Claude Code renders the same board.
  writeBoard(path.join(claudeCache, '1.13.3'), 'Same-version Claude board');
  checkBoard('Same-version Claude board');

  // Claude Code's folder can be moved: its copy wins on equal versions, and without one the old folder's is used.
  checkBoard('Same-version Claude board', { ...env, CLAUDE_CONFIG_DIR: path.join(dir, 'empty') });
  const moved = path.join(dir, 'moved');
  writeBoard(path.join(moved, cachePath, '1.13.3'), 'Moved Claude board');
  checkBoard('Moved Claude board', { ...env, CLAUDE_CONFIG_DIR: moved });
  // So can Codex's, as here.
  writeBoard(path.join(home, '.codex', cachePath, '1.13.4'), 'Default Codex board');
  checkBoard('Default Codex board');

  const override = path.join(dir, 'override');
  writeBoard(override, 'Override board');
  checkBoard('Override board', { ...env, PONYTAIL_PLUGIN_DIR: override });

  // When an update moved the board files and no other install is left, the reason names that install.
  const bare = path.join(dir, 'bare');
  for (const version of ['1.14.0', '1.15.0']) fs.mkdirSync(path.join(bare, '.claude', cachePath, version), { recursive: true });
  const output = execFileSync(process.execPath, ['--no-warnings', script, '--import'], { env: { ...env, HOME: bare, CODEX_HOME: bare }, timeout: 5000, encoding: 'utf8' });
  assert.match(JSON.parse(output).templateError, /^Ponytail board sources missing under .*1\.15\.0/);
});

test('history import skips legacy forks, truncates user titles to 100 chars, and sums turn durations', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CODEX_HOME: dir, PONYTAIL_BAND_DIR: dir, PONYTAIL_PLUGIN_DIR: path.join(dir, 'absent') };
  const sessions = path.join(dir, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });

  const forkId = '00000000-0000-0000-0000-000000000011';
  const titleId = '00000000-0000-0000-0000-000000000012';
  const durationId = '00000000-0000-0000-0000-000000000013';
  const pausedId = '00000000-0000-0000-0000-000000000015';
  const meta = (id, extra = {}) => ({
    type: 'session_meta',
    payload: { id, cwd: '/work/demo', timestamp: '2026-01-01T00:00:00Z', ...extra },
  });
  const tokenCount = {
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 100, output_tokens: 20 } } },
  };
  const writeRollout = (id, records) => {
    fs.writeFileSync(
      path.join(sessions, `rollout-${id}.jsonl`),
      records.map(r => JSON.stringify(r)).join('\n') + '\n',
    );
  };

  const longMessage = 'a'.repeat(99) + '\u{1F600}' + 'b'.repeat(50);
  const parentId = '00000000-0000-0000-0000-000000000010';
  writeRollout(forkId, [meta(forkId, { forked_from_id: parentId }), tokenCount]);
  // An older fork is known only by its parent's record, which it copied.
  const olderForkId = '00000000-0000-0000-0000-000000000014';
  writeRollout(olderForkId, [meta(olderForkId), meta(parentId), tokenCount]);
  writeRollout(titleId, [
    meta(titleId),
    tokenCount,
    { type: 'event_msg', payload: { type: 'user_message', message: longMessage } },
  ]);
  writeRollout(durationId, [
    meta(durationId),
    tokenCount,
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1', duration_ms: 120000 } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-2' } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-2', duration_ms: 60000 } },
  ]);
  // Turns of 3, 5, 20 and 10 minutes of work: with two hours until an approval, seven minutes until the answer to a question,
  // a command that says nothing for 18 minutes, and a night in which the computer slept and Codex's clock stood still.
  const at = (minute, payload, type = 'response_item') => ({ timestamp: new Date(Date.UTC(2026, 0, 1) + minute * 60000).toISOString(), type, payload });
  const turn = (turn_id, minute, call, answer, end, measured) => [
    at(minute, { type: 'task_started', turn_id }, 'event_msg'),
    at(minute + 1, { type: 'function_call', name: call, call_id: turn_id }),
    at(minute + 1, { type: 'function_call_output', call_id: 'of another call' }),
    at(minute + answer, { type: 'function_call_output', call_id: turn_id }),
    at(minute + end, { type: 'task_complete', turn_id, duration_ms: measured * 60000 }, 'event_msg'),
  ];
  writeRollout(pausedId, [meta(pausedId), tokenCount, ...turn('approval', 0, 'exec_command', 121, 123, 123), ...turn('question', 200, 'request_user_input', 8, 12, 12),
    ...turn('silent', 300, 'exec_command', 19, 20, 20), ...turn('asleep', 400, 'exec_command', 481, 490, 10)]);

  const res = spawnSync(process.execPath, ['--no-warnings', script, '--import'], { env, timeout: 5000, encoding: 'utf8' });

  assert.equal(res.status, 0);
  const result = JSON.parse(res.stdout);
  assert.equal(result.sessions, 3);
  assert.equal(result.totalTasks, 3);
  const [header, ...rows] = parseCsvLocal(fs.readFileSync(path.join(dir, 'demo.csv'), 'utf8'));
  assert.equal(header.join(','), CSV_HEADER);
  assert.equal(rows.length, 3);
  const byKey = new Map(rows.map(row => [row[0], row]));
  assert.deepEqual([...byKey.keys()].sort(), [`codex-${titleId}`, `codex-${durationId}`, `codex-${pausedId}`]);
  assert.equal(byKey.get(`codex-${titleId}`)[3], 'a'.repeat(99) + '\u{1F600}');
  // A session without turn records still gets numbers: Ponytail 5.4.0's board drops empty ones.
  assert.deepEqual(byKey.get(`codex-${titleId}`).slice(5, 7), ['0', '0.0']);
  const durationRow = byKey.get(`codex-${durationId}`);
  assert.equal(durationRow[5], '2');
  assert.equal(durationRow[6], '3.0');
  assert.deepEqual(byKey.get(`codex-${pausedId}`).slice(5, 7), ['4', '38.0']);
});

test('history import titles a session by its own prompt, a subagent by its task, and anything else by its ID', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CODEX_HOME: dir, PONYTAIL_BAND_DIR: dir, PONYTAIL_PLUGIN_DIR: path.join(dir, 'absent') };
  const sessions = path.join(dir, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });

  const simpleId = '00000000-0000-0000-0000-000000000021';
  const multiId = '00000000-0000-0000-0000-000000000022';
  const forkId = '00000000-0000-0000-0000-000000000023';
  const [ideId, laterForkId, spawnedId, guardianId, reviewId, compactId, emptyForkId] = [4, 5, 6, 7, 8, 9, 'a'].map(n => '00000000-0000-0000-0000-00000000002' + n);
  const meta = (id, extra = {}) => ({
    type: 'session_meta',
    payload: { id, cwd: '/work/demo', timestamp: '2026-01-01T00:00:00Z', ...extra },
  });
  const usage = threadId => ({
    type: 'token_usage_record',
    payload: { thread_id: threadId, turn_id: 'turn-1', usage: { total_tokens: 120, output_tokens: 30 }, thread_token_usage: { total_tokens: 120, output_tokens: 30 } },
  });
  const userMessage = (id, content) => ({
    type: 'event_msg',
    payload: { type: 'item_completed', item: { type: 'UserMessage', id, content } },
  });
  const writeRollout = (id, records) => {
    fs.writeFileSync(
      path.join(sessions, `rollout-${id}.jsonl`),
      records.map(r => JSON.stringify(r)).join('\n') + '\n',
    );
  };

  writeRollout(simpleId, [
    meta(simpleId),
    usage(simpleId),
    userMessage('msg-1', [{ type: 'text', text: 'Fix the parser' }]),
  ]);
  writeRollout(multiId, [
    meta(multiId),
    usage(multiId),
    userMessage('msg-2', [
      { type: 'image', image_url: 'https://example.com/a.png' },
      { type: 'text', text: '  Fix\n  the   ' },
      { type: 'text', text: 'parser ' + 'x'.repeat(110) },
    ]),
    userMessage('msg-3', [{ type: 'text', text: 'Later prompt ignored' }]),
  ]);
  writeRollout(forkId, [
    meta(forkId, { forked_from_id: simpleId }),
    meta(simpleId),
    usage(forkId),
    userMessage('msg-4', [{ type: 'text', text: 'Fork prompt ignored' }]),
  ]);
  // What the IDE extension sends, and two forks whose files hold only their own messages: one taken before the first prompt.
  writeRollout(ideId, [
    meta(ideId),
    usage(ideId),
    { type: 'event_msg', payload: { type: 'user_message', message: '# Context from my IDE setup:\n\n## Active file: a.js\n\n## My request for Codex:\nFix the ## My request for Codex: title' } },
  ]);
  writeRollout(laterForkId, [
    meta(laterForkId, { forked_from_id: simpleId, history_base: { thread_id: simpleId } }),
    usage(laterForkId),
    userMessage('msg-5', [{ type: 'text', text: 'Try another way' }]),
  ]);
  writeRollout(emptyForkId, [
    meta(emptyForkId, { forked_from_id: simpleId }),
    usage(emptyForkId),
    userMessage('msg-8', [{ type: 'text', text: 'Start over' }]),
  ]);
  // A subagent that inherits its parent's messages, and two agents of Codex: one reads what Codex wrote for it, one the user's request.
  writeRollout(spawnedId, [
    meta(spawnedId, { forked_from_id: simpleId, agent_path: '/root/api/spec_review', source: { subagent: { thread_spawn: { depth: 1 } } } }),
    meta(simpleId),
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'p1' } },
    { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'p1', duration_ms: 600000 } },
    usage(spawnedId),
    userMessage('msg-1', [{ type: 'text', text: 'Fix the parser' }]),
  ]);
  writeRollout(guardianId, [meta(guardianId, { source: { subagent: { other: 'guardian' } } }), usage(guardianId), userMessage('msg-6', [{ type: 'text', text: 'Assess this action' }])]);
  writeRollout(reviewId, [meta(reviewId, { source: { subagent: 'review' } }), usage(reviewId), userMessage('msg-7', [{ type: 'text', text: 'Review the parser' }])]);
  writeRollout(compactId, [meta(compactId, { source: { subagent: 'compact' } }), usage(compactId)]);

  const res = spawnSync(process.execPath, ['--no-warnings', script, '--import'], { env, timeout: 5000, encoding: 'utf8' });

  assert.equal(res.status, 0);
  const result = JSON.parse(res.stdout);
  assert.equal(result.sessions, 10);
  assert.equal(result.totalTasks, 10);
  const [header, ...rows] = parseCsvLocal(fs.readFileSync(path.join(dir, 'demo.csv'), 'utf8'));
  const nameCol = header.indexOf('name');
  assert.equal(nameCol, 3);
  const byKey = new Map(rows.map(row => [row[0], row]));
  assert.equal(byKey.get(`codex-${simpleId}`)[nameCol], 'Fix the parser');
  assert.equal(byKey.get(`codex-${multiId}`)[nameCol], ('Fix the parser ' + 'x'.repeat(110)).slice(0, 100));
  assert.equal(byKey.get(`codex-${forkId}`)[nameCol], `Codex · ${forkId.slice(-8)}`);
  assert.equal(byKey.get(`codex-${ideId}`)[nameCol], 'Fix the ## My request for Codex: title');
  assert.equal(byKey.get(`codex-${laterForkId}`)[nameCol], 'Try another way');
  assert.equal(byKey.get(`codex-${emptyForkId}`)[nameCol], 'Start over');
  assert.equal(byKey.get(`codex-${spawnedId}`)[nameCol], 'Codex · api/spec_review');
  assert.deepEqual(byKey.get(`codex-${spawnedId}`).slice(5, 9), ['1', '0.0', '120', '30']);
  assert.equal(byKey.get(`codex-${guardianId}`)[nameCol], 'Codex · guardian 00000027');
  assert.equal(byKey.get(`codex-${reviewId}`)[nameCol], 'Review the parser');
  assert.equal(byKey.get(`codex-${compactId}`)[nameCol], 'Codex · compact 00000029');

  // The last name of a session in Codex goes before its prompt, but not one that a fork took over from its parent.
  const named = (id, name) => JSON.stringify({ id, thread_name: name, updated_at: '2026-01-01T00:00:00Z' }) + '\n';
  fs.writeFileSync(path.join(dir, 'session_index.jsonl'), named(simpleId, 'Parser') + '{"id":\n' + named(simpleId, ' Parser\n cleanup ') +
    named(multiId, '') + named(forkId, 'Parser cleanup') + named(laterForkId, 'Parser') + named(emptyForkId, 'Parser') + named(emptyForkId, 'Second try'));
  const titles = (...ids) => {
    const rows = new Map(parseCsvLocal(fs.readFileSync(path.join(dir, 'demo.csv'), 'utf8')).map(row => [row[0], row[nameCol]]));
    return ids.map(id => rows.get(`codex-${id}`));
  };
  const input = JSON.stringify({ session_id: simpleId, transcript_path: path.join(dir, 'sessions', `rollout-${simpleId}.jsonl`) });
  spawnSync(process.execPath, ['--no-warnings', script], { env, input, timeout: 5000 });
  assert.deepEqual(titles(simpleId, emptyForkId), ['Parser cleanup', 'Start over']);
  spawnSync(process.execPath, ['--no-warnings', script, '--import'], { env, timeout: 5000 });
  assert.deepEqual(titles(simpleId, multiId, forkId, laterForkId, emptyForkId),
    ['Parser cleanup', byKey.get(`codex-${multiId}`)[nameCol], byKey.get(`codex-${forkId}`)[nameCol], 'Try another way', 'Second try']);
});

test('writeAtomic keeps the permissions of the file it replaces', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = path.join(dir, 'demo.csv');
  fs.writeFileSync(ledger, CSV_HEADER + '\n');
  fs.chmodSync(ledger, 0o600);

  writeAtomic(ledger, CSV_HEADER + '\nrow\n');

  assert.equal(fs.statSync(ledger).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(ledger, 'utf8'), CSV_HEADER + '\nrow\n');

  // Under umask 077 creating the temp file alone would give 0600; only the chmod keeps 0640.
  const oldUmask = process.umask(0o077);
  try {
    fs.chmodSync(ledger, 0o640);
    writeAtomic(ledger, CSV_HEADER + '\nrow2\n');
    assert.equal(fs.statSync(ledger).mode & 0o777, 0o640);
  } finally {
    process.umask(oldUmask);
  }
});
