#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Checks this plugin against every installed Ponytail: run after each Ponytail update and before each release.
// It only reads the Ponytail installs; everything it writes goes to temp dirs it removes.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { spawn, spawnSync } = require('child_process');
const { CSV_HEADER, loadPonytailBoardModule, parseCsvLocal } = require('../hooks/board');

const syncScript = path.join(__dirname, '..', 'hooks', 'sync-band.js');
const STRESS_ROWS = 20;

// Worker mode for the lock check: one process appending rows through Ponytail's writer or ours.
if (process.argv[2] === '--worker') {
  const [, , , who, ledgerDir, ponytailDir, header] = process.argv;
  const file = path.join(ledgerDir, 'compat.csv');
  const width = header.split(',').length;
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
  if (!header || (header !== CSV_HEADER && !header.startsWith(CSV_HEADER + ','))) {
    report(name, 'ledger header', false, `Ponytail writes "${header}", ours is "${CSV_HEADER}"`);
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
      const sessions = path.join(tmp, 'sessions');
      fs.mkdirSync(sessions);
      fs.writeFileSync(path.join(sessions, `rollout-${id}.jsonl`), [
        { type: 'session_meta', payload: { id, cwd: '/work/compat', timestamp: '2026-01-01T00:00:00Z' } },
        { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 100, output_tokens: 10 } } } },
      ].map(r => JSON.stringify(r)).join('\n') + '\n');
      const env = { ...process.env, CODEX_HOME: tmp, PONYTAIL_BAND_DIR: ledgerDir, PONYTAIL_PLUGIN_DIR: dir };
      const res = spawnSync(process.execPath, ['--no-warnings', syncScript, '--import'], { env, encoding: 'utf8', timeout: 30000 });
      if (res.status !== 0) return report(name, 'ledger header and rows', false, `import exited ${res.status}: ${res.stderr.trim()}`);
      const out = JSON.parse(res.stdout);
      if (board) report(name, 'board template loads', out.renderer === 'ponytail', out.templateError || `renderer ${out.renderer}`);
      const text = fs.readFileSync(file, 'utf8');
      const keys = board ? board.tasksFrom(text).map(t => t.key) : [];
      const kept = parseCsvLocal(text)[0].join(',') === header;
      const ok = kept && keys.includes('compat-claude') && keys.includes(`codex-${id}`);
      report(name, 'ledger header and rows', ok, ok ? '' : board ? `header kept: ${kept}, rows on Ponytail's board: ${keys.join(' ') || 'none'}` : 'board template unavailable to read the rows');

      // The board lists our session under its project, and Ponytail's own scan keeps the index entry that puts it there.
      if (old && !fs.existsSync(threadsJs)) return console.log(`SKIP ${name} board index: no hooks/band/threads.js (Ponytail before 5.4.0)`);
      const data = /id="board-data">([^]*?)<\/script>/.exec(fs.readFileSync(out.boardFile, 'utf8'));
      const tasks = data ? JSON.parse(data[1]).tasks : [];
      (await import(pathToFileURL(path.join(dir, 'hooks', 'band', 'navigation.mjs')))).navigation(tasks);
      const listed = tasks.find(t => t.key === `codex-${id}`)?.root?.project;
      await require(threadsJs).indexThreads(ledgerDir, path.join(tmp, 'projects'));
      const { gone, [`codex-${id}`]: entry } = JSON.parse(fs.readFileSync(index, 'utf8'));
      report(name, 'board index', listed === 'compat' && entry?.kind === 'chat' && !gone,
        `session listed under ${listed}, its entry after Ponytail's scan: ${entry?.kind}` + (gone ? '; the scan left board-threads.json as it was' : ''));
    });
  }

  // c) Ponytail's writer and ours, two processes each, on one ledger: no row lost, no temp file left.
  if (old && !fs.existsSync(ledgerJs)) return console.log(`SKIP ${name} lock interop: no hooks/band/ledger.js (Ponytail before 5.4.0)`);
  if (!header) return;
  await withTemp(tmp => {
    const env = { ...process.env, PONYTAIL_BAND_DIR: tmp, PONYTAIL_PLUGIN_DIR: dir };
    const workers = ['ponytail', 'ponytail', 'codex', 'codex'].map(who =>
      spawn(process.execPath, ['--no-warnings', __filename, '--worker', who, tmp, dir, header], { env, stdio: ['ignore', 'ignore', 'pipe'] }));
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
      const ok = !failed.length && rows.length === 4 * STRESS_ROWS && keys.size === rows.length && !temps.length;
      report(name, 'lock interop', ok, ok ? `${rows.length} rows from 4 writers` :
        `exits ${exits.map(e => e.code).join(',')}, ${rows.length}/${4 * STRESS_ROWS} rows, ${keys.size} unique, temp files ${temps.length}` +
        (failed.length ? `; ${failed[0].err.split('\n').find(l => /^\w*Error:/.test(l)) || failed[0].err.trim()}` : ''));
    });
  });
}

async function main() {
  process.exitCode = 1; // Until every check has run: Node would end with 0 if a promise of Ponytail's never settled.
  const override = process.env.PONYTAIL_PLUGIN_DIR;
  // The plugin passes over an incomplete install, but when the newest one is, its board files have moved.
  const installs = override ? [{ dir: override, version: 'override' }]
    : require(syncScript).ponytailInstalls().filter((install, i) => install.complete || i === 0);
  if (!installs.length) console.log('no Ponytail install found');
  for (const { dir, version } of installs) {
    const name = `ponytail ${version} (${dir.replace(os.homedir(), '~')})`;
    // A changed Ponytail can throw anywhere in the checks: say so and go on with the next install.
    await checkInstall(name, path.resolve(dir)).catch(error => report(name, 'checks stopped', false, error.message));
  }
  process.exitCode = results.includes(false) ? 1 : 0;
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
