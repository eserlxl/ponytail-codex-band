// SPDX-FileCopyrightText: 2026 Eser KUBALI
// SPDX-License-Identifier: GPL-3.0-or-later

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawnSync } = require('node:child_process');
const { CSV_HEADER } = require('../hooks/board');
const compat = path.resolve(__dirname, '../scripts/compat.js');
// A broken change must fail here, not write into the ledgers of whoever runs the tests.
Object.assign(process.env, { HOME: '/nonexistent', USERPROFILE: '/nonexistent', XDG_CONFIG_HOME: '', PONYTAIL_BAND_DIR: '' });

// A minimal Ponytail install: a board that reads keys from the first column, and no ledger.js or threads.js by default.
function fakePonytail(dir, header, { board, threads, ledger, navigation = 'for (const t of tasks) t.root = t.kind === "chat" ? t : tasks.find(p => p.key === t.parent);' } = {}) {
  const band = path.join(dir, 'hooks', 'band');
  fs.mkdirSync(band, { recursive: true });
  fs.writeFileSync(path.join(band, 'logo.ts'), `export const LOGO = 'L'\n`);
  fs.writeFileSync(path.join(band, 'metrics.ts'), `export const CSV_HEADER = '${header}'\n`);
  fs.writeFileSync(path.join(band, 'board.ts'), board ?? `import { LOGO } from './logo'
export function tasksFrom(text: string) { return text.trim().split('\\n').slice(1).map(l => ({ key: l.split(',')[0] })) }
export function boardHtml(tasks: { key: string }[], now: number, metadata = ''): string { return LOGO + tasks.length }
`);
  fs.writeFileSync(path.join(band, 'navigation.mjs'), `export function navigation(tasks) { ${navigation} }\n`);
  if (threads !== undefined) fs.writeFileSync(path.join(band, 'threads.js'), `exports.indexThreads = async dir => { ${threads} }\n`);
  // A writer that adds its rows under the shared lock, after the given code.
  if (ledger !== undefined) fs.writeFileSync(path.join(band, 'ledger.js'), `const fs = require('fs');
const { withLedgerLock } = require(${JSON.stringify(path.resolve(__dirname, '../hooks/board.js'))});
exports.upsertLedger = (file, header, key, row) => {
  ${ledger}
  withLedgerLock(require('path').dirname(file), () => {
    fs.writeFileSync(file + '.new', (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : header + '\\n') + row + '\\n');
    fs.renameSync(file + '.new', file);
  });
};
`);
}

function runCompat(t, header, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-compat-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fakePonytail(path.join(dir, 'ponytail'), header, files);
  fs.mkdirSync(path.join(dir, 'bin'));
  if (files?.codex) fs.writeFileSync(path.join(dir, 'bin', 'codex'), files.codex, { mode: 0o755 });
  // The lock check holds the lock for longer than a user's own limit may allow.
  const env = { ...process.env, HOME: dir, CODEX_HOME: dir, PONYTAIL_PLUGIN_DIR: 'ponytail', TMPDIR: dir, PATH: path.join(dir, 'bin'), PONYTAIL_LOCK_TIMEOUT_MS: '500',
    CODEX_SQLITE_HOME: dir, PONYTAIL_BAND_DIR: path.join(dir, 'own') };
  if (files?.preload) {
    fs.writeFileSync(path.join(dir, 'bin', 'preload.js'), files.preload);
    env.NODE_OPTIONS = '--require ./bin/preload.js';
  }
  return new Promise(resolve => execFile(process.execPath, ['--no-warnings', compat], { cwd: dir, env, timeout: 30000 },
    (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr, left: fs.readdirSync(dir).filter(name => name !== 'ponytail' && name !== 'bin') })));
}

test('compat passes a working Ponytail and skips the index and lock checks without their files', async t => {
  const res = await runCompat(t, CSV_HEADER);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /^PASS .* board template loads/m);
  assert.match(res.stdout, /^PASS .* ledger header and rows$/m);
  assert.match(res.stdout, /^SKIP .* board index/m);
  assert.match(res.stdout, /^SKIP .* lock interop/m);
  assert.match(res.stdout, /^no Codex found$/m);
  assert.doesNotMatch(res.stdout, /^FAIL/m);
});

test('compat fails with what the installed Codex said when no row is written', async t => {
  const res = await runCompat(t, CSV_HEADER, { codex: '#!/bin/sh\n[ "$1" = --version ] && echo codex-cli 9.9.9 || echo "unknown command $1" >&2\n' });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /^FAIL codex-cli 9\.9\.9 hooks: rows none; expected .*\n(unknown command plugin\n){2}unknown command exec$/m);
  assert.match(res.stdout, /^FAIL codex-cli 9\.9\.9 import: rows none; expected /m);

  // Right rows from the hooks do not make up for an import that finds none, and wrong rows fail. No folder of the caller reaches Codex.
  await Promise.all([['0.1', 300], ['0.1', 299], ['0.0', 300]].map(async ([minutes, tokens], i) => {
    const { status, stdout } = await runCompat(t, CSV_HEADER, { codex: `#!/bin/sh
[ "$1" = --version ] && echo codex && exit
[ "\${CODEX_HOME%/*}" = "$HOME" ] && [ "\${PONYTAIL_BAND_DIR%/*}" = "$HOME" ] && [ -z "$CODEX_SQLITE_HOME" ] || exit
/bin/mkdir -p "$PONYTAIL_BAND_DIR"
printf '%s\\n' key ',,,Codex · compat_child,,1,0.1,41,9,,,,,,,Codex · gpt 5.2' ',,,ROOT-PROMPT,,1,${minutes},${tokens},60,,,,,,,Codex · gpt 5.2' > "$PONYTAIL_BAND_DIR/compat.csv"
` });
    assert.equal(status, 1);
    assert.match(stdout, i ? /^FAIL codex hooks: rows /m : /^PASS codex hooks$/m);
    assert.match(stdout, /^FAIL codex import: rows none; expected /m);
  }));
});

test('compat ends and leaves nothing behind when Codex cannot start or a signal stops it', { timeout: 15000 }, async t => {
  const broken = await runCompat(t, CSV_HEADER, { codex: '#!/dev/null/codex\n' });
  assert.match(broken.stdout, /^FAIL codex checks stopped: spawn ENOTDIR$/m);
  const stopped = await Promise.all(['INT', 'TERM', 'HUP'].map(signal =>
    runCompat(t, CSV_HEADER, { codex: `#!/bin/sh\n[ "$1" = --version ] || kill -${signal} $PPID\n` })));
  for (const { status, left } of [broken, ...stopped]) assert.deepEqual([status, left], [1, []]);
});

test('compat checks that the board lists a Codex session and that Ponytail keeps its index entry', async t => {
  const board = `export function tasksFrom(text: string) { return text.trim().split('\\n').slice(1).map(l => l.split(',')).map(r => ({ key: r[0], project: r[2] })) }
export function boardHtml(tasks: { key: string }[], now: number, metadata: string): string {
  const index = JSON.parse(metadata)
  return '<script id="board-data">' + JSON.stringify({ tasks: tasks.map(t => ({ ...t, ...index[t.key] })) }) + '</script>'
}
`;
  const extended = CSV_HEADER + ',import_usage'; // Ponytail 5.4.0 and later.
  // Like Ponytail's scan, it drops an entry without a row.
  const threads = `const fs = require('fs'), file = dir + '/board-threads.json', { gone, ...index } = JSON.parse(fs.readFileSync(file)); fs.writeFileSync(file, JSON.stringify(index));`;
  const kept = await runCompat(t, extended, { board, threads, ledger: '' });
  assert.equal(kept.status, 0, kept.stdout + kept.stderr);
  assert.match(kept.stdout, /^PASS .* board index: session listed under compat, its subagent under compat, its entry after Ponytail's scan: chat$/m);
  assert.doesNotMatch(kept.stdout, /^SKIP/m);

  await Promise.all([
    [{ threads: `require('fs').writeFileSync(dir + '/board-threads.json', '{}')` }, /^FAIL .* board index: session listed under compat, its subagent under compat, its entry after Ponytail's scan: undefined$/m],
    // Ponytail keeps its index in another file.
    [{ threads: '' }, /^FAIL .* board index: session listed under compat, its subagent under compat, its entry after Ponytail's scan: chat; the scan left board-threads\.json as it was$/m],
    // Ponytail's own rule files the session under no project, or under another one.
    [{ navigation: '' }, /^FAIL .* board index: session listed under undefined, its subagent under undefined, its entry after Ponytail's scan: chat$/m],
    [{ navigation: 'for (const t of tasks) t.root = { project: "other" };' }, /^FAIL .* board index: session listed under other, /m],
    // It looks for the parent of a subagent in another field.
    [{ navigation: 'for (const t of tasks) t.root = t.kind === "chat" ? t : tasks.find(p => p.key === t.owner);' },
      /^FAIL .* board index: session listed under compat, its subagent under undefined, its entry after Ponytail's scan: chat$/m],
    // A file that 5.4.0 has is gone.
    [{ threads: undefined }, /^FAIL .* checks stopped: Cannot find module .*threads\.js/m],
    [{ ledger: undefined }, /^FAIL .* lock interop: exits 1,1,0,0, .*Cannot find module/m],
    // A scan that never ends: Node stops with the checks that are left undone.
    [{ threads: 'await new Promise(() => {});' }, /^PASS .* ledger header and rows$/m],
  ].map(async ([files, expected]) => {
    const res = await runCompat(t, extended, { board, threads, ledger: '', ...files });
    assert.match(res.stdout, expected);
    assert.equal(res.status, 1, res.stdout);
    assert.deepEqual(res.left, []);
  }));
});

test('compat fails a board template the loader cannot compile, and says why', async t => {
  const res = await runCompat(t, CSV_HEADER, { board: `import LOGO from './logo'\nexport function tasksFrom() { return [] }\nexport function boardHtml() { return '' }\n` });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /^FAIL .* board template loads: \S/m);
  assert.match(res.stdout, /^FAIL .* ledger header and rows: board template unavailable/m);
});

test('compat fails a Ponytail header that does not extend ours', async t => {
  const res = await runCompat(t, 'key,other');
  assert.equal(res.status, 1);
  assert.match(res.stdout, /^FAIL .* ledger header: Ponytail writes "key,other"/m);
  assert.doesNotMatch(res.stdout, /lock interop/); // Our writer refuses that header, which says nothing about the lock.
});

test('compat reports a missing Ponytail, a check that throws and a newest install without its board, and goes on with the next install', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-compat-test-'))); // The output shows the real path.
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir, CODEX_HOME: dir, CLAUDE_CONFIG_DIR: '.claude', PATH: '' };
  delete env.PONYTAIL_PLUGIN_DIR;
  const check = () => spawnSync(process.execPath, ['--no-warnings', compat], { cwd: dir, env, timeout: 30000, encoding: 'utf8' });
  const none = check();
  assert.deepEqual([none.status, none.stdout], [1, 'FAIL ponytail install: none found\nno Codex found\n']);

  const cache = path.join(dir, '.claude', 'plugins', 'cache', 'ponytail', 'ponytail');
  for (const version of ['10.0.0', '7.0.0']) {
    fakePonytail(path.join(cache, version), CSV_HEADER);
    fs.rmSync(path.join(cache, version, 'hooks', 'band', 'logo.ts'));
  }
  fakePonytail(path.join(cache, '9.0.0'), CSV_HEADER);
  fs.rmSync(path.join(cache, '9.0.0', 'hooks', 'band', 'metrics.ts'));
  fakePonytail(path.join(cache, '8.0.0'), CSV_HEADER);
  const res = check();

  assert.equal(res.status, 1);
  assert.equal(res.stderr, '');
  assert.match(res.stdout, /^FAIL ponytail 10\.0\.0 \(~\S*\) board template loads: Ponytail board sources missing/m);
  assert.doesNotMatch(res.stdout, /ponytail 7\.0\.0/); // The plugin passes over it, as over any older version.
  assert.match(res.stdout, /^FAIL ponytail 9\.0\.0 \(~\S*\) checks stopped: ENOENT.*metrics\.ts/m);
  // Once: the relative CLAUDE_CONFIG_DIR is the folder in HOME.
  assert.equal(res.stdout.match(/^PASS ponytail 8\.0\.0 \(\S*\) ledger header and rows$/gm)?.length, 1);
});

test('compat fails a template that compiles but cannot render, or loses rows', async t => {
  const res = await runCompat(t, CSV_HEADER, { board: `export function tasksFrom(text: string) { return [] }
export function boardHtml(): string { throw new Error('render broke') }
` });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /^FAIL .* board template loads: render broke$/m);
  assert.match(res.stdout, /^FAIL .* ledger header and rows: header kept: true, rows on Ponytail's board: none$/m);

  for (const [hidden, shown] of [['codex-', /on Ponytail's board: compat-claude$/m], ['compat-', /on Ponytail's board: codex-\S+ codex-\S+$/m]]) {
    const partial = await runCompat(t, CSV_HEADER, { board: `export function tasksFrom(text: string) {
  return text.trim().split('\\n').slice(1).filter(l => !l.startsWith('${hidden}')).map(l => ({ key: l.split(',')[0] }))
}
export function boardHtml(): string { return '' }
` });
    assert.equal(partial.status, 1, hidden);
    assert.match(partial.stdout, shown);
  }
});

test('compat fails a Ponytail whose writer loses, repeats or leaves something behind', async t => {
  const own = "key.startsWith('ponytail-')"; // The rows of the lock check, not the first one.
  const sleep = ms => `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});`;
  const rename = "fs.writeFileSync(file + key, ''); fs.renameSync(file + key, file + '.own');";
  const cases = [
    // Ponytail renames something of its own before it holds the shared lock.
    [rename, /^PASS .* lock interop: 80 rows from 4 writers$/m],
    [`if (${own} && key.endsWith('-3')) return;`, /^FAIL .* lock interop: exits 0,0,0,0, 78\/80 rows, 78 unique, temp files 0$/m],
    [`if (${own} && key.endsWith('-3')) row = row.replaceAll('-3,', '-2,');`, /^FAIL .* lock interop: exits 0,0,0,0, 80\/80 rows, 78 unique, temp files 0$/m],
    [`if (${own}) fs.writeFileSync(file + '.tmp.1.2.3', '');`, /^FAIL .* lock interop: exits 0,0,0,0, 80\/80 rows, 80 unique, temp files 1$/m],
    [`if (${own} && key.endsWith('-0')) process.on('exit', () => { console.error('Error: late'); process.exitCode = 3; });`,
      /^FAIL .* lock interop: exits 3,3,0,0, 80\/80 rows, 80 unique, temp files 0; Error: late$/m],
    // It does not wait for the lock, also when a busy computer lets it start after our writers. Its first row takes it a moment.
    ...['', `if (process.argv.includes('ponytail')) ${sleep(1200)}`].map(preload =>
      [`if (${own} && key.endsWith('-0')) ${sleep(400)}
  if (${own}) return fs.appendFileSync(file, (fs.existsSync(file) ? '' : header + '\\n') + row + '\\n');`,
        /^FAIL .* lock interop: exits .*; a writer did not wait for \.agy-band\.lock; /m, preload]),
    // It does not take the lock, whether it waits for it or not.
    ...["withLedgerLock(require('path').dirname(file), () => {});", ''].map(wait => [`if (${own}) {
    ${wait}
    fs.writeFileSync(file + '.new', header + '\\n' + row + '\\n');
    return fs.renameSync(file + '.new', file);
  }`, /^FAIL .* lock interop: exits 1,1,0,0, 40\/80 rows, 40 unique, temp files 0; Error: wrote without holding \.agy-band\.lock$/m]),
    // It holds the lock, but puts its rows into the file in a way that the check does not see.
    [`${rename}
  if (${own}) return withLedgerLock(require('path').dirname(file), () => fs.appendFileSync(file, (fs.existsSync(file) ? '' : header + '\\n') + row + '\\n'));`,
      /^FAIL .* lock interop: exits 1,1,0,0, 80\/80 rows, 80 unique, temp files 0; Error: wrote without fs\.renameSync, so nobody saw who held \.agy-band\.lock$/m],
  ];
  await Promise.all(cases.map(async ([ledger, expected, preload], i) => {
    const res = await runCompat(t, CSV_HEADER, { ledger, preload });
    assert.match(res.stdout, expected);
    assert.equal(res.status, i ? 1 : 0, ledger);
  }));
});
