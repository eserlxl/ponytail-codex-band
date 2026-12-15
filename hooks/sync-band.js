// SPDX-FileCopyrightText: 2026 Eser KUBALI
// SPDX-License-Identifier: GPL-3.0-or-later

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { CSV_HEADER, defaultLedgerDir, formatStamp, parseCsvLocal, csvField,
  rebuildBoardHtml, withLedgerLock, writeAtomic } = require('./board');

const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const uuid = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/** Every complete Ponytail install in the Claude Code and Codex caches, newest first. */
function ponytailInstalls() {
  // Use the newest complete install from either cache. Claude Code renders the same board.html with its own
  // copy, so on equal versions its copy wins and the board layout does not flip with the last writer.
  const found = [];
  for (const home of [path.join(os.homedir(), '.claude'), codexHome]) {
    const cache = path.join(home, 'plugins/cache/ponytail/ponytail');
    let names;
    try { names = fs.readdirSync(cache); } catch { continue; }
    for (const name of names) {
      const dir = path.join(cache, name);
      // The board loader needs logo.ts too; a partial install would fall back to the standalone board.
      if (!['board.ts', 'logo.ts'].every(f => fs.existsSync(path.join(dir, 'hooks/band', f)))) continue;
      let version = name;
      try { version = String(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version || name); } catch {}
      found.push({ dir, version });
    }
  }
  // shortcut: a numeric compare ranks 1.0.0-rc.1 above 1.0.0; Ponytail publishes no pre-releases, use SemVer precedence if it starts.
  return found.sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }));
}

function installedPonytail() {
  return process.env.PONYTAIL_PLUGIN_DIR || ponytailInstalls()[0]?.dir;
}

function validUsage(value) {
  return value && Number.isSafeInteger(value.total_tokens) && value.total_tokens > 0 &&
    Number.isSafeInteger(value.output_tokens) && value.output_tokens >= 0 && value.output_tokens <= value.total_tokens;
}

/** Extract and normalize a prompt title from a Codex event payload. */
function eventTitle(p) {
  let raw;
  if (p.type === 'user_message' && typeof p.message === 'string') raw = p.message;
  else if (p.type === 'item_completed' && p.item?.type === 'UserMessage' && Array.isArray(p.item.content))
    raw = p.item.content
      .filter(part => part?.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join(' ');
  // Cut by code points so an emoji at the limit is never split into a lone surrogate.
  return raw ? Array.from(raw.trim().replace(/\s+/g, ' ')).slice(0, 100).join('') : '';
}

async function readSession(file) {
  const id = path.basename(file, '.jsonl').match(uuid)?.[0];
  if (!id) return;
  let meta, started, model, title, modern, legacy, fork = false;
  const turns = new Set();
  const legacyTurns = new Set();
  const durations = new Map();
  const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const p = record?.payload;
    if (!p) continue;
    if (record.type === 'session_meta') {
      if (p.id !== id) { fork = true; continue; }
      meta = p;
      started = Date.parse(p.timestamp || record.timestamp);
      fork ||= Boolean(p.forked_from_id);
    }
    if (record.type === 'token_usage_record' && p.thread_id === id && validUsage(p.thread_token_usage)) {
      modern = p.thread_token_usage;
      if (p.turn_id) turns.add(p.turn_id);
    }
    if (record.type === 'turn_context') model = p.model || model;
    if (record.type !== 'event_msg') continue;
    if (p.type === 'token_count' && validUsage(p.info?.total_token_usage)) legacy = p.info.total_token_usage;
    if (p.type === 'task_started' && p.turn_id) legacyTurns.add(p.turn_id);
    if (p.type === 'task_complete' && p.turn_id && Number.isFinite(p.duration_ms) && p.duration_ms >= 0)
      durations.set(p.turn_id, p.duration_ms);
    if (!title) title = eventTitle(p);
  }
  const usage = modern || (!fork && legacy);
  if (!usage || !meta?.cwd || !Number.isFinite(started)) return;
  const project = path.basename(meta.cwd) || 'codex';
  const counted = modern ? turns : legacyTurns;
  const ms = [...counted].filter(t => durations.has(t)).map(t => durations.get(t));
  return [`codex-${id}`, formatStamp(started), project, (!fork && title) || `Codex · ${id.slice(-8)}`,
    // Ponytail 5.4.0's board drops a row whose turns or agent_minutes is empty, so none is ever left empty.
    '', counted.size, (ms.reduce((a, b) => a + b, 0) / 60000).toFixed(1),
    usage.total_tokens, usage.output_tokens, '', '', '', '', '', '', model ? 'Codex · ' + model.replaceAll('-', ' ') : 'Codex'];
}

function sync(rows) {
  const dir = defaultLedgerDir();
  const groups = new Map();
  for (const row of rows) {
    const filename = row[2].replace(/[^\w.-]/g, '_') + '.csv';
    if (!groups.has(filename)) groups.set(filename, new Map());
    groups.get(filename).set(row[0], row);
  }
  return withLedgerLock(dir, () => {
    for (const [filename, updates] of groups) {
      const file = path.join(dir, filename);
      // Ponytail before 5.4.0 writes the same files without this lock: merge again if one changed meanwhile.
      for (let attempt = 1; ; attempt++) {
        const contents = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        const [header, ...prior] = parseCsvLocal(contents);
        // Ponytail 5.4.0 appends columns (import_usage) to the shared header: keep it, and pad our rows to it.
        const columns = header ? header.join(',') : CSV_HEADER;
        if (columns !== CSV_HEADER && !columns.startsWith(CSV_HEADER + ',')) throw new Error('Unknown ledger schema in ' + file);
        const width = header ? header.length : 0;
        const fit = row => (row.length < width ? row.concat(Array(width - row.length).fill('')) : row);
        const pending = new Map(updates);
        const merged = prior.map(row => {
          const next = pending.get(row[0]);
          pending.delete(row[0]);
          return next && next[7] >= Number(row[7]) ? fit(next) : row;
        });
        const csv = [columns, ...merged.concat([...pending.values()].map(fit)).map(row => row.map(csvField).join(','))].join('\n') + '\n';
        if (csv === contents || writeAtomic(file, csv, contents)) break;
        if (attempt === 5) throw new Error('Ledger kept changing during the write: ' + file);
      }
    }
    return rebuildBoardHtml(dir, installedPonytail());
  });
}

async function main(args) {
  if (args.length === 1 && args[0] === '--import') {
    // One session can sit in both directories; keep the copy with the highest cumulative token count.
    const rows = new Map();
    for (const dir of ['sessions', 'archived_sessions']) {
      const cwd = path.join(codexHome, dir);
      if (!fs.existsSync(cwd)) continue;
      for (const file of fs.globSync('**/rollout-*.jsonl', { cwd })) {
        const full = path.join(cwd, file);
        let row;
        try {
          row = await readSession(full);
        } catch (error) {
          console.error(`skip ${full}: ${error.message}`);
          continue;
        }
        if (row && !(rows.get(row[0])?.[7] >= row[7])) rows.set(row[0], row);
      }
    }
    console.log(JSON.stringify({ sessions: rows.size, ...sync([...rows.values()]) }));
  } else if (!args.length) {
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) input += chunk;
    const hook = JSON.parse(input);
    if (hook.hook_event_name === 'Stop' && hook.transcript_path) {
      const row = await readSession(hook.transcript_path);
      if (row && row[0] === 'codex-' + hook.session_id) sync([row]);
    }
  } else if (args.length === 1 && args[0] === '--help') {
    console.log('node hooks/sync-band.js --import   Import local Codex history into Ponytail Band');
  } else throw new Error('Expected --import, --help or a Stop hook on stdin');
}

module.exports = { ponytailInstalls, sync };

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
