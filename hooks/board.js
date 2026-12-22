// SPDX-FileCopyrightText: 2026 Eser KUBALI
// SPDX-License-Identifier: GPL-3.0-or-later

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const CSV_HEADER =
  'key,started,project,name,cost_usd,turns,agent_minutes,tokens_total,tokens_output,reuse_pct,reused,new,callers_open,tests,level,model';
function defaultLedgerDir() {
  if (process.env.PONYTAIL_BAND_DIR) return process.env.PONYTAIL_BAND_DIR;
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'ponytail', 'band');
}

let atomicSeq = 0;
const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));
const LOCK_STALE_MS = 15000;
// A lock whose holder is still running is kept this long; ponytail-agy-band uses the same limit.
const LOCK_MAX_HOLD_MS = 5 * 60 * 1000;
const TMP_ORPHAN_RE = /\.tmp\.\d+\.\d+\.\d+$/;

/** Remove orphaned writeAtomic temporary files older than LOCK_STALE_MS in dir. */
function sweepStaleTempFiles(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {} // A ledger can still be written to a folder that cannot be listed.
  const cutoff = Date.now() - LOCK_STALE_MS;
  for (const name of names) {
    if (!TMP_ORPHAN_RE.test(name)) continue;
    const full = path.join(dir, name);
    try {
      if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full);
    } catch {}
  }
}

/**
 * Write filePath through a temp file and rename. With `expected`, the rename happens only while the file
 * still holds that text (a writer outside the ledger lock may have changed it); returns false otherwise.
 */
function writeAtomic(filePath, content, expected) {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${++atomicSeq}`;
  // Keep an existing file's permissions (a 0600 ledger stays private) instead of the umask default.
  let mode;
  try {
    mode = fs.statSync(filePath).mode & 0o777;
  } catch {}
  try {
    fs.writeFileSync(tmp, content, { mode });
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    if (expected !== undefined) {
      let current = '';
      try {
        current = fs.readFileSync(filePath, 'utf8');
      } catch {}
      if (current !== expected) {
        fs.rmSync(tmp, { force: true });
        return false;
      }
    }
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw Object.assign(err, { unwritten: true });
  }
  return true;
}

function isLockHolderAlive(token) {
  const pid = Number(/^(\d+):/.exec(token)?.[1]);
  try {
    return pid > 0 && process.kill(pid, 0);
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** Serialize read-modify-write ledger mutations across concurrent hook/import processes. */
function withLedgerLock(ledgerDir, fn) {
  fs.mkdirSync(ledgerDir, { recursive: true });
  // In a folder that cannot be written an old lock would look busy until the timeout.
  fs.accessSync(ledgerDir, fs.constants.W_OK);
  // Share the lock with Ponytail 5.4.0 and ponytail-agy-band, which write the same ledgers.
  const lockPath = path.join(ledgerDir, '.agy-band.lock');
  const lockToken = `${process.pid}:${Date.now()}:${++atomicSeq}\n`;
  const readLockToken = () => {
    try {
      return fs.readFileSync(lockPath, 'utf8');
    } catch {
      return '';
    }
  };
  const ageMs = file => Date.now() - fs.statSync(file).mtimeMs;
  // A dead process left this file. In both directions: after the clock was set back, its date is in the future.
  const isLeftOver = file => Math.abs(ageMs(file)) > LOCK_STALE_MS;
  /** Run action while this process alone has the guard file; throws if another one has it. */
  const guarded = (guard, action) => {
    try {
      if (isLeftOver(guard)) fs.rmSync(guard, { force: true });
    } catch {}
    fs.closeSync(fs.openSync(guard, 'wx'));
    try {
      action();
    } finally {
      fs.rmSync(guard, { force: true });
    }
  };
  /** Remove the lock if its holder is gone. */
  const removeStaleLock = () => {
    const token = readLockToken();
    const isStale = () => readLockToken() === token &&
      (isLockHolderAlive(token) ? ageMs(lockPath) > LOCK_MAX_HOLD_MS : isLeftOver(lockPath));
    if (!isStale()) return;
    // The other plugins use the .reap file too, but two processes can both replace an old one. The outer guard is named after
    // the token of the stale lock, so a process that gets it late finds another token. The sweep removes leftover guards. The
    // text of a damaged lock can be longer than a file name may be.
    guarded(`${lockPath}.tmp.${token.trim().replace(/\D+/g, '.').slice(0, 99)}`, () => guarded(`${lockPath}.reap`, () => {
      if (isStale()) fs.rmSync(lockPath, { force: true });
    }));
  };

  const deadline = Date.now() + (Math.max(0, Number(process.env.PONYTAIL_LOCK_TIMEOUT_MS)) || 5000);
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, lockToken);
      } catch (err) {
        // On a full disk: a lock without its token would keep every writer out until it is stale.
        fs.rmSync(lockPath, { force: true });
        throw err;
      } finally {
        fs.closeSync(fd);
      }
      if (readLockToken() === lockToken) break; // Else another process took the still empty file for a stale lock.
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ledger lock: ${lockPath}`);
    try {
      removeStaleLock();
    } catch {} // Another process released the lock or is replacing it.
    // Ponytail leaves its lock behind as a stale one, so after most of its writes the lock was removed just now.
    if (fs.lstatSync(lockPath, { throwIfNoEntry: false })) Atomics.wait(SLEEP_VIEW, 0, 0, 15);
  }

  try {
    // Before any ledger is read: a Ponytail that lost the lock learns it when its own temp file is gone.
    sweepStaleTempFiles(ledgerDir);
    return fn();
  } finally {
    if (readLockToken() === lockToken) fs.rmSync(lockPath, { force: true });
  }
}

/*
 * The next five functions, up to tasksFromLocal, come from Ponytail's board (https://github.com/DietrichGebert/ponytail) and
 * reached this file with changes through ponytail-agy-band. Ponytail's license for them:
 *
 * MIT License
 *
 * Copyright (c) 2026 DietrichGebert
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
const two = n => String(n).padStart(2, '0');
function formatStamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

function csvField(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function parseCsvLocal(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  // Ponytail's rule: only LF and CRLF end a record, since old writers left bare carriage returns in titles. Unless the header
  // itself ends with a bare one: then all lines do.
  const crOnly = /^[^\r\n]*\r(?!\n)/.test(text);
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || (c === '\r' && (crOnly || text[i + 1] === '\n'))) {
      row.push(field);
      if (row.some(f => f !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += c;
    }
  }
  row.push(field);
  if (row.some(f => f !== '')) rows.push(row);
  return rows;
}

function tasksFromLocal(text) {
  const [head, ...rows] = parseCsvLocal(text);
  if (!head || !head.includes('key')) return [];
  const at = (r, col) => r[head.indexOf(col)] ?? '';
  const num = (r, col) => Number(at(r, col)) || 0;
  return rows.map(r => ({
    started: at(r, 'started'),
    project: at(r, 'project'),
    name: at(r, 'name'),
    cost: num(r, 'cost_usd'),
    turns: num(r, 'turns'),
    agentMinutes: num(r, 'agent_minutes'),
    tokens: num(r, 'tokens_total'),
    tests: at(r, 'tests'),
    level: at(r, 'level'),
    model: at(r, 'model'),
  }));
}

function loadPonytailBoardModule(ponytailDir) {
  const { stripTypeScriptTypes } = require('module');
  const bandDir = path.join(ponytailDir, 'hooks', 'band');
  const boardPath = path.join(bandDir, 'board.ts');
  const logoPath = path.join(bandDir, 'logo.ts');
  if (!fs.existsSync(boardPath) || !fs.existsSync(logoPath)) {
    throw new Error(`Ponytail board sources missing under ${bandDir}`);
  }

  // Ponytail 5.4.0's board.ts also imports './rows.mjs' and './navigation.mjs'. Each relative import is
  // compiled the same way, once; one without an extension is a .ts file. Only files in hooks/band load.
  const modules = new Map();
  const compileTs = tsPath => {
    if (modules.has(tsPath)) return modules.get(tsPath);
    const exports = {};
    modules.set(tsPath, exports);
    const deps = {};
    const js = stripTypeScriptTypes(fs.readFileSync(tsPath, 'utf8'))
      .replace(/^import\s+\{\s*([^}]+)\s*\}\s+from\s+['"](\.\/[\w.-]+)['"]/gm, (_, names, spec) => {
        const depPath = path.join(bandDir, path.extname(spec) ? spec : spec + '.ts');
        deps[spec] = compileTs(depPath);
        return `const { ${names.replace(/(\w+)\s+as\s+(\w+)/g, '$1: $2')} } = __deps[${JSON.stringify(spec)}];`;
      })
      .replace(/^export\s+\{\s*([^}]+)\s*\}/gm, (_, names) =>
        `Object.assign(exports, { ${names.replace(/(\w+)\s+as\s+(\w+)/g, '$2: $1')} })`)
      .replace(/^export\s+const\s+(\w+)/gm, 'const $1 = exports.$1')
      .replace(/^export\s+function\s+(\w+)/gm, 'exports.$1 = $1; function $1');
    vm.runInNewContext(js, { exports, __deps: deps });
    return exports;
  };

  return compileTs(boardPath);
}

/** Render a standalone HTML board when Ponytail's TypeScript board renderer is not installed. */
function renderStandaloneBoardHtml(tasks, templateError) {
  const payload = JSON.stringify({ tasks, templateError }).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ponytail Board</title>
<style>
  :root{color-scheme:dark;--bg:#0d1117;--fg:#e6edf3;--muted:#8b949e;--card:#161b22;--border:#30363d;--accent:#58a6ff}
  body{margin:0;padding:24px;font:14px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg)}
  header{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:12px;margin-bottom:16px}
  h1{margin:0;font-size:18px;font-weight:600}
  .meta{color:var(--muted);font-size:12px}
  .wrap{overflow-x:auto;background:var(--card);border:1px solid var(--border);border-radius:8px}
  table{width:100%;border-collapse:collapse;text-align:left}
  th,td{padding:8px 12px;border-bottom:1px solid var(--border);white-space:nowrap}
  th{color:var(--muted);font-weight:500;font-size:12px}
  td.title{white-space:normal;min-width:220px}
  tr:last-child td{border-bottom:none}
  .num{text-align:right;font-variant-numeric:tabular-nums}
  .empty{padding:24px;color:var(--muted);text-align:center}
</style>
</head>
<body>
<header>
  <h1>Ponytail Board</h1>
  <span class="meta" id="board-summary"></span>
</header>
<div class="wrap">
  <table>
    <thead>
      <tr><th>Started</th><th>Project</th><th>Task</th><th class="num">Cost</th><th class="num">Turns</th><th class="num">Min</th><th class="num">Tokens</th><th>Tests</th><th>Level</th><th>Model</th></tr>
    </thead>
    <tbody id="board-rows"></tbody>
  </table>
</div>
<script type="application/json" id="board-data">${payload}</script>
<script>
(function(){
  var data = JSON.parse(document.getElementById('board-data').textContent || '{}');
  var tasks = Array.isArray(data.tasks) ? data.tasks.slice() : [];
  tasks.sort(function(a,b){ return String(b.started || '').localeCompare(String(a.started || '')); });
  document.getElementById('board-summary').textContent = tasks.length + ' task(s)' +
    (data.templateError ? ' · Ponytail template not used: ' + data.templateError : '');
  var tbody = document.getElementById('board-rows');
  if (!tasks.length) {
    var tr = document.createElement('tr');
    var td = document.createElement('td');
    td.colSpan = 10;
    td.className = 'empty';
    td.textContent = 'No sessions recorded yet.';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }
  tasks.forEach(function(t){
    var tr = document.createElement('tr');
    var cells = [
      [t.started || '', ''],
      [t.project || '', ''],
      [t.name || '', 'title'],
      [t.cost ? '$' + Number(t.cost).toFixed(2) : '-', 'num'],
      [String(t.turns || 0), 'num'],
      [Number(t.agentMinutes || 0).toFixed(1), 'num'],
      [Number(t.tokens || 0).toLocaleString('en'), 'num'],
      [t.tests || '', ''],
      [t.level || '', ''],
      [t.model || '', '']
    ];
    cells.forEach(function(pair){
      var td = document.createElement('td');
      if (pair[1]) td.className = pair[1];
      td.textContent = pair[0];
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
})();
</script>
</body>
</html>
`;
}

/**
 * Ponytail's thread index with an entry for every Codex row, and whether the file holds an index at all: Ponytail 5.4.0's
 * board lists a row under its project only if it has an entry. `parents` maps a subagent's key to the key of the session
 * that started it.
 */
function indexCodexThreads(text, tasks, parents) {
  let saved;
  try { saved = JSON.parse(text); } catch {}
  const sound = Boolean(saved) && typeof saved === 'object' && !Array.isArray(saved);
  const index = sound ? saved : {};
  // Ponytail takes trailing digits of a key for a start time and looks the row up without them.
  const threadId = key => key.replace(/-\d+$/, '');
  for (const { key } of tasks) {
    // Until Ponytail has made or repaired the file, no other writer can have entered its rows either. Ponytail joins the rows
    // of one ID, so without a UUID, nightly-1 and nightly-2 of another program would become one task.
    if (!key?.startsWith('codex-') && (sound || !/[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}(-\d+)?$/i.test(key))) continue;
    const parent = parents?.get(key);
    if (parent) index[threadId(key)] = { ...index[threadId(key)], kind: 'child', parent: threadId(parent) };
    else index[threadId(key)] ??= { kind: 'chat' };
  }
  return { index: JSON.stringify(index), sound };
}

/** Rebuild board.html from the ledgers. The caller holds the ledger lock. */
function rebuildBoardHtml(ledgerDir, ponytailDir, parents) {
  // Not a folder, nor the link to nowhere, .#name.csv, that Emacs puts beside a file with unsaved changes. A linked ledger
  // out of reach stops the rebuild with the reason: a page without its rows would look complete.
  const isFile = file => fs.statSync(file, { throwIfNoEntry: false })?.isFile();
  const ledgers = fs.readdirSync(ledgerDir).filter(f => f.endsWith('.csv')).sort()
    .map(f => path.join(ledgerDir, f)).filter(isFile).map(file => fs.readFileSync(file, 'utf8'));
  const boardFile = path.join(ledgerDir, 'board.html');
  const indexFile = path.join(ledgerDir, 'board-threads.json');

  try {
    const board = loadPonytailBoardModule(ponytailDir);
    const tasks = ledgers.flatMap(text => board.tasksFrom(text));
    let text = '';
    try { text = fs.readFileSync(indexFile, 'utf8'); } catch {}
    const { index, sound } = indexCodexThreads(text, tasks, parents);
    // One may fail without the other: on a full disk, or when the index cannot be replaced.
    try {
      // Never create or repair the file: Ponytail reads the Claude history only while it is missing or damaged.
      if (sound && index !== text) writeAtomic(indexFile, index);
    } finally {
      writeAtomic(boardFile, board.boardHtml(tasks, Date.now(), index)); // Boards before Ponytail 5.4.0 ignore the index.
    }
    return { boardFile, totalTasks: tasks.length, renderer: 'ponytail' };
  } catch (error) {
    if (error.unwritten) throw error; // A full disk is no fault of the template: no plain table for that.
    // Say why Ponytail's template was not used; a silent fallback hid two Ponytail 5.4.0 breaks.
    const templateError = ponytailDir ? error.message : 'no Ponytail install found';
    const tasks = ledgers.flatMap(text => tasksFromLocal(text));
    writeAtomic(boardFile, renderStandaloneBoardHtml(tasks, ponytailDir && templateError));
    return { boardFile, totalTasks: tasks.length, renderer: 'standalone', templateError };
  }
}

module.exports = { CSV_HEADER, defaultLedgerDir, formatStamp, parseCsvLocal, csvField, loadPonytailBoardModule, rebuildBoardHtml, withLedgerLock, writeAtomic };
