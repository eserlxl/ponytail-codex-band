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
const activeLedgerLocks = new Map();
const LOCK_STALE_MS = 15000;
// A lock whose holder is still running is kept this long; ponytail-agy-band uses the same limit.
const LOCK_MAX_HOLD_MS = 5 * 60 * 1000;
const TMP_ORPHAN_RE = /\.tmp\.\d+\.\d+\.\d+$/;

function defaultLockTimeoutMs() {
  const raw = String(process.env.PONYTAIL_LOCK_TIMEOUT_MS || '').trim();
  if (/^\d+$/.test(raw)) {
    const ms = Number(raw);
    if (Number.isSafeInteger(ms) && ms > 0) return ms;
  }
  return 5000;
}

/** Remove orphaned writeAtomic temporary files older than staleMs in dir. */
function sweepStaleTempFiles(dir, staleMs = LOCK_STALE_MS) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  const cutoff = Date.now() - staleMs;
  let removed = 0;
  for (const name of entries) {
    if (!TMP_ORPHAN_RE.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile() && st.mtimeMs < cutoff) {
        fs.rmSync(full, { force: true });
        removed++;
      }
    } catch {}
  }
  return removed;
}

/**
 * Write filePath through a temp file and rename. With `expected`, the rename happens only while the file
 * still holds that text (a writer outside the ledger lock may have changed it); returns false otherwise.
 */
function writeAtomic(filePath, content, expected) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${++atomicSeq}`;
  // Keep an existing file's permissions (a 0600 ledger stays private) instead of the umask default.
  let mode;
  try {
    mode = fs.statSync(filePath).mode & 0o777;
  } catch {}
  try {
    fs.writeFileSync(tmp, content, mode === undefined ? 'utf8' : { encoding: 'utf8', mode });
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
    throw err;
  }
  return true;
}

function isLockHolderAlive(token) {
  const m = /^(\d+):/.exec(token);
  const pid = m ? Number(m[1]) : 0;
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** Serialize read-modify-write ledger mutations across concurrent hook/import processes. */
function withLedgerLock(ledgerDir, fn, timeoutOrOpts, staleMsArg) {
  const key = path.resolve(ledgerDir);
  const depth = activeLedgerLocks.get(key) || 0;
  if (depth > 0) {
    activeLedgerLocks.set(key, depth + 1);
    try {
      return fn();
    } finally {
      activeLedgerLocks.set(key, depth);
    }
  }

  const opts = timeoutOrOpts && typeof timeoutOrOpts === 'object'
    ? timeoutOrOpts
    : { timeoutMs: timeoutOrOpts, staleMs: staleMsArg };
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : defaultLockTimeoutMs();
  const staleMs = Number.isFinite(opts.staleMs) && opts.staleMs > 0 ? opts.staleMs : LOCK_STALE_MS;
  const maxHoldMs = Math.max(LOCK_MAX_HOLD_MS, staleMs);
  const isReapable = (ageMs, token) => ageMs > staleMs && (ageMs > maxHoldMs || !isLockHolderAlive(token));

  fs.mkdirSync(ledgerDir, { recursive: true });
  // Share the lock with ponytail-agy-band, which writes the same ledgers.
  const lockPath = path.join(ledgerDir, '.agy-band.lock');
  const reapPath = `${lockPath}.reap`;
  const lockToken = `${process.pid}:${Date.now()}:${++atomicSeq}\n`;
  const readLockToken = p => {
    try {
      return fs.readFileSync(p, 'utf8');
    } catch {
      return '';
    }
  };
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, lockToken);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err && err.code !== 'EEXIST') throw err;
      let reaped = false;
      try {
        const st = fs.statSync(lockPath);
        const staleToken = readLockToken(lockPath);
        if (isReapable(Date.now() - st.mtimeMs, staleToken)) {
          let reapAcquired = false;
          try {
            try {
              const rst = fs.statSync(reapPath);
              if (Date.now() - rst.mtimeMs > staleMs) fs.rmSync(reapPath, { force: true });
            } catch {}
            const rfd = fs.openSync(reapPath, 'wx');
            fs.closeSync(rfd);
            reapAcquired = true;
            const st2 = fs.statSync(lockPath);
            if (readLockToken(lockPath) === staleToken && isReapable(Date.now() - st2.mtimeMs, staleToken)) {
              fs.rmSync(lockPath, { force: true });
              reaped = true;
            }
          } catch {} finally {
            if (reapAcquired) {
              try {
                fs.rmSync(reapPath, { force: true });
              } catch {}
            }
          }
        }
      } catch {}
      if (reaped) continue;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for ledger lock: ${lockPath}`);
      }
      Atomics.wait(SLEEP_VIEW, 0, 0, 15);
    }
  }

  activeLedgerLocks.set(key, 1);
  try {
    sweepStaleTempFiles(ledgerDir, staleMs);
    return fn();
  } finally {
    activeLedgerLocks.delete(key);
    if (acquired && readLockToken(lockPath) === lockToken) {
      fs.rmSync(lockPath, { force: true });
    }
  }
}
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
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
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
    reuse: at(r, 'reuse_pct') === '' ? null : num(r, 'reuse_pct'),
    tests: at(r, 'tests'),
    level: at(r, 'level'),
    model: at(r, 'model'),
  }));
}

function loadPonytailBoardModule(ponytailDir) {
  const { stripTypeScriptTypes } = require('module');
  if (typeof stripTypeScriptTypes !== 'function') {
    throw new Error('Node stripTypeScriptTypes unavailable');
  }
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
    let js = stripTypeScriptTypes(fs.readFileSync(tsPath, 'utf8'));
    js = js
      .replace(/^import\s+\{\s*([^}]+)\s*\}\s+from\s+['"](\.\/[\w.-]+)['"]/gm, (_, names, spec) => {
        const depPath = path.join(bandDir, path.extname(spec) ? spec : spec + '.ts');
        if (path.dirname(depPath) !== bandDir) throw new Error(`Ponytail board import outside ${bandDir}: ${spec}`);
        deps[spec] = compileTs(depPath);
        return `const { ${names.replace(/(\w+)\s+as\s+(\w+)/g, '$1: $2')} } = __deps[${JSON.stringify(spec)}];`;
      })
      .replace(/^export\s+\{\s*([^}]+)\s*\}/gm, (_, names) =>
        `Object.assign(exports, { ${names.replace(/(\w+)\s+as\s+(\w+)/g, '$2: $1')} })`)
      .replace(/^export\s+const\s+(\w+)/gm, 'const $1 = exports.$1')
      .replace(/^export\s+function\s+(\w+)/gm, 'exports.$1 = $1; function $1');
    vm.runInNewContext(js, {
      exports,
      __deps: deps,
      JSON,
      Math,
      Date,
      Number,
      String,
      Array,
      Object,
      RegExp,
      Set,
      Map,
      encodeURIComponent,
    });
    return exports;
  };

  return compileTs(boardPath);
}

const BOARD_DATA_RE = /(<script type="application\/json" id="board-data">)[\s\S]*?(<\/script>)/;

function serializeBoardPayload(tasks, now) {
  return JSON.stringify({ now, tasks })
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Render a standalone HTML board when Ponytail's TypeScript board renderer is not installed. */
function renderStandaloneBoardHtml(payload) {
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
  var totalCost = tasks.reduce(function(s,t){ return s + (Number(t.cost) || 0); }, 0);
  document.getElementById('board-summary').textContent = tasks.length + ' task(s) · $' + totalCost.toFixed(2);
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
      [Number(t.tokens || 0).toLocaleString(), 'num'],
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
 * Give every Codex row an entry in Ponytail's thread index and return the index text: Ponytail 5.4.0's board lists a row
 * under its project only if it has one. `parents` maps a subagent's key to the key of the session that started it.
 */
function indexCodexThreads(file, tasks, parents) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch {}
  let index;
  try { index = JSON.parse(text || '{}'); } catch {}
  if (!index) return text;
  // Ponytail takes trailing digits of a key for a start time and looks the row up without them.
  const threadId = key => key.replace(/-\d+$/, '');
  for (const { key } of tasks) {
    if (!key?.startsWith('codex-')) continue;
    const parent = parents?.get(key);
    if (parent) index[threadId(key)] = { ...index[threadId(key)], kind: 'child', parent: threadId(parent) };
    else index[threadId(key)] ??= { kind: 'chat' };
  }
  const updated = JSON.stringify(index);
  // Never create the file: Ponytail indexes the Claude history only while it is missing.
  if (text && updated !== text) writeAtomic(file, updated);
  return updated;
}

function rebuildBoardHtml(ledgerDir, ponytailDir, parents) {
  return withLedgerLock(ledgerDir, () => {
    const csvFiles = fs.readdirSync(ledgerDir).filter(f => f.endsWith('.csv')).sort();
    const boardFile = path.join(ledgerDir, 'board.html');

    try {
      const board = loadPonytailBoardModule(ponytailDir);
      const tasks = csvFiles.flatMap(f => board.tasksFrom(fs.readFileSync(path.join(ledgerDir, f), 'utf8')));
      // Boards before Ponytail 5.4.0 ignore the index.
      const html = board.boardHtml(tasks, Date.now(), indexCodexThreads(path.join(ledgerDir, 'board-threads.json'), tasks, parents));
      writeAtomic(boardFile, html);
      return { boardFile, totalTasks: tasks.length, renderer: 'ponytail' };
    } catch (error) {
      // Say why Ponytail's template was not used; a silent fallback hid two Ponytail 5.4.0 breaks.
      const templateError = ponytailDir ? error.message : 'no Ponytail install found';
      const tasks = csvFiles.flatMap(f => tasksFromLocal(fs.readFileSync(path.join(ledgerDir, f), 'utf8')));
      const payload = serializeBoardPayload(tasks, Date.now());
      if (fs.existsSync(boardFile)) {
        const current = fs.readFileSync(boardFile, 'utf8');
        if (BOARD_DATA_RE.test(current) && !current.includes('id="board-summary"')) {
          const updated = current.replace(BOARD_DATA_RE, (_, open, close) => `${open}${payload}${close}`);
          writeAtomic(boardFile, updated);
          return { boardFile, totalTasks: tasks.length, renderer: 'fallback', templateError };
        }
      }
      writeAtomic(boardFile, renderStandaloneBoardHtml(payload));
      return { boardFile, totalTasks: tasks.length, renderer: 'standalone', templateError };
    }
  });
}

module.exports = { CSV_HEADER, defaultLedgerDir, formatStamp, parseCsvLocal, csvField, loadPonytailBoardModule, rebuildBoardHtml, withLedgerLock, writeAtomic };
