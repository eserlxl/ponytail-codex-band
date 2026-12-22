#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Checks this plugin against every installed Ponytail and the installed Codex: run after each update of either; the release
// script's --gate runs it too. It only reads the installs; everything it writes goes to temp dirs it removes.
'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { json } = require('stream/consumers');
const { pathToFileURL } = require('url');
const { spawn, spawnSync } = require('child_process');
const { CSV_HEADER, loadPonytailBoardModule, parseCsvLocal, withLedgerLock } = require('../hooks/board');

const syncScript = path.join(__dirname, '..', 'hooks', 'sync-band.js');
const STRESS_ROWS = 20;

// Worker mode for the lock check: one process appending rows through Ponytail's writer or ours.
if (process.argv[2] === '--worker') {
  const [, , , who, ledgerDir, ponytailDir, header] = process.argv;
  const file = path.join(ledgerDir, 'compat.csv');
  const width = header.split(',').length;
  // A writer that waits for the lock without taking it loses a row only now and then: look who has it when a new ledger is put in place.
  const { renameSync } = fs;
  let looked = false;
  fs.renameSync = (from, to) => {
    let holder;
    try { holder = parseInt(fs.readFileSync(path.join(ledgerDir, '.agy-band.lock'), 'utf8'), 10); } catch {}
    const ledger = path.basename(to) === 'compat.csv';
    if (ledger && holder !== process.pid) throw new Error('wrote without holding .agy-band.lock');
    looked ||= ledger;
    renameSync(from, to);
  };
  fs.writeFileSync(path.join(ledgerDir, `ready-${process.pid}`), '');
  for (let i = 0; i < STRESS_ROWS; i++) {
    const key = `${who}-${process.pid}-${i}`;
    const fields = [key, '2026-01-01 00:00', 'compat', key, '', '1', '1.0', '10', '1'];
    if (who === 'ponytail') {
      const { upsertLedger } = require(path.join(ponytailDir, 'hooks', 'band', 'ledger.js'));
      upsertLedger(file, header, key, fields.concat(Array(width - fields.length).fill('')).join(','));
    } else {
      require(syncScript).sync([fields.concat(Array(16 - fields.length).fill(''))]);
    }
  }
  if (!looked) throw new Error('wrote without fs.renameSync, so nobody saw who held .agy-band.lock');
  process.exit(0);
}

const results = [];
const report = (install, check, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${install} ${check}${detail ? ': ' + detail : ''}`);
};

function withTemp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-compat-'));
  // Not in a finally block: Node ends without it if a promise of Ponytail's never settles.
  process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  return fn(dir);
}

function ponytailHeader(dir) {
  const text = fs.readFileSync(path.join(dir, 'hooks', 'band', 'metrics.ts'), 'utf8');
  return /CSV_HEADER\s*=\s*'([^']+)'/.exec(text)?.[1];
}

async function checkInstall(name, dir) {
  const ledgerJs = path.join(dir, 'hooks', 'band', 'ledger.js');
  const threadsJs = path.join(dir, 'hooks', 'band', 'threads.js');

  // a) The board template compiles in our loader and renders an import.
  let board;
  try {
    board = loadPonytailBoardModule(dir);
    if (typeof board.tasksFrom !== 'function' || typeof board.boardHtml !== 'function') throw new Error('tasksFrom or boardHtml missing');
  } catch (error) {
    report(name, 'board template loads', false, error.message);
  }

  // b) Ponytail's header extends ours, and one ledger holds a Ponytail row and ours, both read back by its board.
  const header = ponytailHeader(dir);
  const old = header === CSV_HEADER; // 5.4.0 added a column, and the files that the last two checks need.
  if (!(header + ',').startsWith(CSV_HEADER + ',')) {
    return report(name, 'ledger header', false, `Ponytail writes "${header}", ours is "${CSV_HEADER}"`);
  } else {
    await withTemp(async tmp => {
      const ledgerDir = path.join(tmp, 'band');
      fs.mkdirSync(ledgerDir);
      const index = path.join(ledgerDir, 'board-threads.json');
      fs.writeFileSync(index, '{"gone":{"kind":"chat"}}'); // Without a row: Ponytail's scan drops it, if it still uses this file.
      const file = path.join(ledgerDir, 'compat.csv');
      const width = header.split(',').length;
      const claude = ['compat-claude', '2026-01-01 00:00', 'compat', 'Claude row', '0.5', '1', '1.0', '10', '5'];
      const line = claude.concat(Array(width - claude.length).fill('')).join(',');
      if (fs.existsSync(ledgerJs)) require(ledgerJs).upsertLedger(file, header, 'compat-claude', line);
      else fs.writeFileSync(file, header + '\n' + line + '\n');

      const id = '00000000-0000-4000-8000-00000000c0de';
      const child = '00000000-0000-4000-8000-00000000c0da';
      const sessions = path.join(tmp, 'sessions');
      fs.mkdirSync(sessions);
      for (const [own, parent] of [[id], [child, id]]) fs.writeFileSync(path.join(sessions, `rollout-${own}.jsonl`), [
        { type: 'session_meta', payload: { id: own, parent_thread_id: parent, cwd: '/work/compat', timestamp: '2026-01-01T00:00:00Z' } },
        { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 100, output_tokens: 10 } } } },
      ].map(r => JSON.stringify(r)).join('\n') + '\n');
      const env = { ...process.env, CODEX_HOME: tmp, XDG_CONFIG_HOME: tmp, PONYTAIL_BAND_DIR: ledgerDir, PONYTAIL_PLUGIN_DIR: dir };
      const res = spawnSync(process.execPath, ['--no-warnings', syncScript, '--import'], { env, encoding: 'utf8', timeout: 30000 });
      if (res.status !== 0) return report(name, 'ledger header and rows', false, `import exited ${res.status}: ${res.stderr.trim()}`);
      const out = JSON.parse(res.stdout);
      if (board) report(name, 'board template loads', out.renderer === 'ponytail', out.templateError || `renderer ${out.renderer}`);
      const text = fs.readFileSync(file, 'utf8');
      const keys = board ? board.tasksFrom(text).map(t => t.key) : [];
      const kept = parseCsvLocal(text)[0].join(',') === header;
      const ok = kept && keys.includes('compat-claude') && keys.includes(`codex-${id}`);
      report(name, 'ledger header and rows', ok, ok ? '' : board ? `header kept: ${kept}, rows on Ponytail's board: ${keys.join(' ') || 'none'}` : 'board template unavailable to read the rows');

      // The board lists our session and its subagent under their project, and Ponytail's own scan keeps the entry that puts them there.
      if (old && !fs.existsSync(threadsJs)) return console.log(`SKIP ${name} board index: no hooks/band/threads.js (Ponytail before 5.4.0)`);
      const data = /id="board-data">([^]*?)<\/script>/.exec(fs.readFileSync(out.boardFile, 'utf8'));
      const tasks = data ? JSON.parse(data[1]).tasks : [];
      (await import(pathToFileURL(path.join(dir, 'hooks', 'band', 'navigation.mjs')))).navigation(tasks);
      const [listed, childListed] = [id, child].map(own => tasks.find(t => t.key === `codex-${own}`)?.root?.project);
      await require(threadsJs).indexThreads(ledgerDir, path.join(tmp, 'projects'));
      const { gone, [`codex-${id}`]: entry } = JSON.parse(fs.readFileSync(index, 'utf8'));
      report(name, 'board index', listed === 'compat' && childListed === 'compat' && entry?.kind === 'chat' && !gone,
        `session listed under ${listed}, its subagent under ${childListed}, its entry after Ponytail's scan: ${entry?.kind}` + (gone ? '; the scan left board-threads.json as it was' : ''));
    });
  }

  // c) Ponytail's writer and ours, two processes each, on one ledger: no row lost, no temp file left.
  if (old && !fs.existsSync(ledgerJs)) return console.log(`SKIP ${name} lock interop: no hooks/band/ledger.js (Ponytail before 5.4.0)`);
  await withTemp(tmp => {
    const env = { ...process.env, XDG_CONFIG_HOME: tmp, PONYTAIL_BAND_DIR: tmp, PONYTAIL_PLUGIN_DIR: dir, PONYTAIL_LOCK_TIMEOUT_MS: '30000' };
    // Writers without a common lock lose a row only now and then. So all four start while this process has the lock, and none
    // may write before it is released.
    const [workers, early] = withLedgerLock(tmp, () => {
      const started = ['ponytail', 'ponytail', 'codex', 'codex'].map(who =>
        spawn(process.execPath, ['--no-warnings', __filename, '--worker', who, tmp, dir, header], { env, stdio: ['ignore', 'ignore', 'pipe'] }));
      const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      // Starting can take a while on a busy computer, and a writer that has not started yet cannot be early.
      for (let i = 0; i < 100 && fs.readdirSync(tmp).filter(f => f.startsWith('ready-')).length < started.length; i++) sleep(100);
      sleep(1000);
      return [started, fs.existsSync(path.join(tmp, 'compat.csv'))];
    });
    const done = workers.map(w => new Promise(resolve => {
      let err = '';
      w.stderr.on('data', d => { err += d; });
      w.on('close', code => resolve({ code, err }));
    }));
    return Promise.all(done).then(exits => {
      const rows = parseCsvLocal(fs.readFileSync(path.join(tmp, 'compat.csv'), 'utf8')).slice(1);
      const keys = new Set(rows.map(r => r[0]));
      const temps = fs.readdirSync(tmp).filter(f => f.includes('.tmp.'));
      const failed = exits.filter(e => e.code !== 0);
      const ok = !early && !failed.length && rows.length === 4 * STRESS_ROWS && keys.size === rows.length && !temps.length;
      report(name, 'lock interop', ok, ok ? `${rows.length} rows from 4 writers` :
        `exits ${exits.map(e => e.code).join(',')}, ${rows.length}/${4 * STRESS_ROWS} rows, ${keys.size} unique, temp files ${temps.length}` +
        (early ? '; a writer did not wait for .agy-band.lock' : '') +
        (failed.length ? `; ${failed[0].err.split('\n').find(l => /^\w*Error:/.test(l)) || failed[0].err.trim()}` : ''));
    });
  });
}

/** One turn with a subagent in the installed Codex, answered by a model server of our own: its hooks and an import must record both. */
async function checkCodex() {
  const { error, stdout } = spawnSync('codex', ['--version'], { encoding: 'utf8', timeout: 60000 });
  if (error?.code === 'ENOENT') return console.log('no Codex found');
  const name = stdout?.trim() || 'codex';
  await withTemp(async tmp => {
    const [plugin, home, cwd, ledgerDir] = ['plugin', 'home', 'compat', 'band'].map(dir => path.join(tmp, dir));
    for (const part of ['.agents', '.codex-plugin', 'hooks', 'skills']) fs.cpSync(path.join(__dirname, '..', part), path.join(plugin, part), { recursive: true });
    fs.mkdirSync(home);
    fs.mkdirSync(cwd);
    const server = http.createServer(async (req, res) => {
      if (req.method !== 'POST') return res.writeHead(404).end();
      const { input, tools } = await json(req);
      const call = (tool, args) => ({ type: 'function_call', call_id: tool, name: tool, arguments: JSON.stringify(args),
        namespace: tools.find(group => group.tools?.some(t => t.name === tool))?.name });
      const child = JSON.stringify(input.filter(item => item.type !== 'function_call')).includes('CHILD-PROMPT');
      // The ledger rounds to 0.1 minutes, so a turn of less than 3 seconds would show none.
      if (child) await new Promise(resolve => setTimeout(resolve, 3500));
      const calls = child ? [] : [call('spawn_agent', { task_name: 'compat_child', message: 'CHILD-PROMPT' }), call('wait_agent', {})];
      const item = calls[input.filter(i => i.type === 'function_call_output').length] ||
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
      const usage = child ? { input_tokens: 32, output_tokens: 9, total_tokens: 41 } : { input_tokens: 80, output_tokens: 20, total_tokens: 100 };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end([{ type: 'response.output_item.done', item }, { type: 'response.completed', response: { id: 'r', usage } }]
        .map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    server.unref(); // An error before close() would leave it open and keep this process alive for good.
    fs.writeFileSync(path.join(home, 'config.toml'), `model = "gpt-5.2"
model_provider = "compat"
[model_providers.compat]
name = "compat"
base_url = "http://127.0.0.1:${server.address().port}/v1"
[features]
multi_agent_v2 = true
`);
    // Codex gets none of the caller's own settings for it: with their CODEX_SQLITE_HOME it would add these sessions to their history.
    const others = Object.entries(process.env).filter(([key]) => !key.startsWith('CODEX_'));
    const env = { ...Object.fromEntries(others), HOME: tmp, CODEX_HOME: home, XDG_CONFIG_HOME: tmp, PONYTAIL_BAND_DIR: ledgerDir, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' };
    let said = '';
    for (const args of ['plugin marketplace add ../plugin', 'plugin add ponytail-codex-band@ponytail-codex-band',
      'exec --skip-git-repo-check --dangerously-bypass-hook-trust ROOT-PROMPT']) {
      await new Promise(resolve => {
        const codex = spawn('codex', args.split(' '), { env, cwd, stdio: ['ignore', 'ignore', 'pipe'], timeout: 60000 });
        codex.stderr.on('data', data => { said += data; });
        codex.on('close', resolve);
      });
    }
    server.close();
    const file = path.join(ledgerDir, 'compat.csv');
    const expected = 'Codex · compat_child 1 timed 41 9 Codex · gpt 5.2, ROOT-PROMPT 1 timed 300 60 Codex · gpt 5.2';
    const show = row => [row[3], row[5], row[6] > 0 ? 'timed' : 'untimed', row[7], row[8], row[15]].join(' ');
    const check = what => {
      const rows = fs.existsSync(file) ? parseCsvLocal(fs.readFileSync(file, 'utf8')).slice(1).map(show).sort().join(', ') : 'none';
      report(name, what, rows === expected, rows === expected ? '' : `rows ${rows}; expected ${expected}\n${said.trim()}`);
    };
    check('hooks');
    fs.rmSync(file, { force: true });
    said = spawnSync(process.execPath, ['--no-warnings', path.join(plugin, 'hooks', 'sync-band.js'), '--import'], { env, encoding: 'utf8' }).stderr;
    check('import');
  });
}

async function main() {
  process.exitCode = 1; // Until every check has run: Node would end with 0 if a promise of Ponytail's never settled.
  const override = process.env.PONYTAIL_PLUGIN_DIR;
  // The plugin passes over an incomplete install, but when the newest one is, its board files have moved.
  const installs = override ? [{ dir: override, version: 'override' }]
    : require(syncScript).ponytailInstalls().filter((install, i) => install.complete || i === 0);
  if (!installs.length) report('ponytail', 'install', false, 'none found');
  for (const { dir, version } of installs) {
    const name = `ponytail ${version} (${dir.replace(os.homedir(), '~')})`;
    // A changed Ponytail can throw anywhere in the checks: say so and go on with the next install.
    await checkInstall(name, path.resolve(dir)).catch(error => report(name, 'checks stopped', false, error.message));
  }
  await checkCodex().catch(error => report('codex', 'checks stopped', false, error.message));
  process.exitCode = results.includes(false) ? 1 : 0;
}

// Node runs the 'exit' handlers, which remove the temp folders, only if the process is not ended by the signal itself.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1));
main();
