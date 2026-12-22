// SPDX-FileCopyrightText: 2026 Eser KUBALI
// SPDX-License-Identifier: GPL-3.0-or-later

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { json } = require('node:stream/consumers');
const { CSV_HEADER, defaultLedgerDir, formatStamp, parseCsvLocal, csvField,
  rebuildBoardHtml, withLedgerLock, writeAtomic } = require('./board');

const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
// rollout-<time>-<thread>.jsonl. When the user goes back to an earlier prompt, Codex continues the same thread
// in a new file, rollout-<time>-<thread>_<rollout>.jsonl.
const rolloutName = /([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})(_[\da-f-]{36})?\.jsonl$/i;

/** Every Ponytail install of Claude Code, Antigravity and Codex, newest first. */
function ponytailInstalls() {
  // The newest complete install is used, as in ponytail-agy-band. Claude Code renders the same board.html with its own
  // copy, so on equal versions its copy wins and the board layout does not flip with the last writer.
  const inHome = dir => path.join(os.homedir(), dir);
  const versionsIn = home => {
    const cache = path.resolve(home, 'plugins/cache/ponytail/ponytail');
    try { return fs.readdirSync(cache).map(name => path.join(cache, name)); } catch { return []; }
  };
  // The board does not move with CLAUDE_CONFIG_DIR or CODEX_HOME, so the installs in ~/.claude and ~/.codex count too.
  const dirs = new Set([
    ...[process.env.CLAUDE_CONFIG_DIR, inHome('.claude')].filter(Boolean).flatMap(versionsIn),
    ...[inHome('.gemini/config/plugins/ponytail'), inHome('.gemini/extensions/ponytail'),
      path.resolve(codexHome, 'plugins/ponytail'), inHome('.codex/plugins/ponytail')].filter(dir => fs.existsSync(dir)),
    ...[codexHome, inHome('.codex')].flatMap(versionsIn),
  ]);
  const found = [...dirs].map(dir => {
    // The board loader needs logo.ts too; a partial install would fall back to the standalone board.
    const complete = ['board.ts', 'logo.ts'].every(f => fs.existsSync(path.join(dir, 'hooks/band', f)));
    let version = path.basename(dir).replace(/^\D.*/, '0'); // A folder named "ponytail" tells no version: it ranks last.
    try { version = String(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version || version); } catch {}
    return { dir, version, complete };
  });
  // shortcut: a numeric compare ranks 1.0.0-rc.1 above 1.0.0; Ponytail publishes no pre-releases, use SemVer precedence if it starts.
  return found.sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }));
}

function installedPonytail() {
  // Without a complete install, the board loader says what the newest one lacks.
  return process.env.PONYTAIL_PLUGIN_DIR || ponytailInstalls().sort((a, b) => b.complete - a.complete)[0]?.dir;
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
  // The IDE extension puts its context first and the prompt after this marker. Cut by code points so an emoji at the
  // limit is never split into a lone surrogate.
  return raw ? Array.from(raw.replace(/^[^]*?## My request for Codex:/, '').trim().replace(/\s+/g, ' ')).slice(0, 100).join('') : '';
}

/** All names each session has had in Codex, the present one last: each naming adds a line to this file. */
function givenNames() {
  const names = new Map();
  let text = '';
  try { text = fs.readFileSync(path.join(codexHome, 'session_index.jsonl'), 'utf8'); } catch {} // Missing until a session gets a name.
  for (const line of text.split('\n')) {
    try {
      const { id, thread_name: message } = JSON.parse(line);
      names.set(id, [...names.get(id) || [], eventTitle({ type: 'user_message', message })]);
    } catch {}
  }
  return names;
}

/** The name of a session without a prompt: a subagent's task ("spec_review"), else the ID, after an internal agent's kind ("guardian"). */
function sessionName({ id, agent_path: agentPath, source }) {
  if (agentPath?.startsWith('/root/')) return agentPath.slice('/root/'.length);
  const kind = source?.subagent?.other || source?.subagent;
  return (typeof kind === 'string' ? kind + ' ' : '') + id.slice(-8);
}

/** The lines of a file. readline would also end one at U+2028 and U+2029, which JSON leaves as they are inside a record. */
async function* readLines(file) {
  let rest = '';
  for await (const chunk of fs.createReadStream(file, 'utf8')) {
    const lines = chunk.split('\n');
    lines[0] = rest + lines[0];
    rest = lines.pop();
    yield* lines;
  }
  yield rest;
}

// A longer pause inside a turn is no work, as in Ponytail's import and in ponytail-agy-band.
const IDLE_MS = 30 * 60 * 1000;

/** What one rollout file adds to its session. `endingTurn` is the turn whose hook is running, if any. */
async function readRollout(file, endingTurn) {
  const [, id, part = ''] = path.basename(file).match(rolloutName) || [];
  if (!id) return;
  let meta, started, model, title, modern, fork = false, copied = false;
  const turns = new Set();
  const legacyTurns = new Set();
  const durations = new Map();
  const offset = { total_tokens: 0, output_tokens: 0 };
  // The token_count events so far, added up, and the last of them.
  const legacy = { ...offset };
  let count = { ...offset };
  // Every total that the file's counter had.
  const counters = new Set();
  // The turn that runs at this place of the file, and its time without work: Codex's own measure of a turn includes the wait
  // for the answer to a question and for an approval. The file does not name the second one; only a long pause shows it.
  let running, begun, last, idle, question;
  const pass = now => {
    if (question || now - last > IDLE_MS) idle += now - last;
    last = now;
  };
  const worked = () => Math.max(0, last - begun - idle);
  for await (const line of readLines(file)) {
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const p = record?.payload;
    if (!p) continue;
    pass(Date.parse(record.timestamp));
    if (p.type === 'function_call' && p.name === 'request_user_input') question = p.call_id;
    if (p.type === 'function_call_output' && p.call_id === question) question = undefined;
    if (record.type === 'session_meta') {
      // A file that opens with a copy of another session's records holds that session's header too.
      if (p.id !== id) { fork = copied = true; continue; }
      meta = p;
      started = Date.parse(p.timestamp || record.timestamp);
      fork ||= Boolean(p.forked_from_id);
    }
    if (record.type === 'token_usage_record' && p.thread_id === id && validUsage(p.thread_token_usage)) {
      if (!modern && p.usage) {
        for (const field of ['total_tokens', 'output_tokens']) {
          const before = p.thread_token_usage[field] - p.usage[field];
          // The counter of a fork, or of a file begun by going back, goes on from turns that another file holds. In a session
          // begun by an older Codex it leaves out the turns that have only token_count events.
          offset[field] = fork || meta?.history_base ? -before : Math.max(0, legacy[field] - before);
        }
        if (offset.total_tokens > 0) for (const turn of legacyTurns) turns.add(turn);
      }
      modern = p.thread_token_usage;
      counters.add(modern.total_tokens);
      if (p.turn_id) turns.add(p.turn_id);
    }
    if (record.type === 'turn_context') model = p.model || model;
    if (record.type !== 'event_msg') continue;
    if (p.type === 'token_count' && validUsage(p.info?.total_token_usage)) {
      const next = p.info.total_token_usage;
      // When a request exceeds the context window, Codex puts the window size in the total and zero in the rest: not usage.
      if (next.input_tokens || next.output_tokens) for (const field in legacy) legacy[field] += next[field] - count[field];
      count = next;
      counters.add(count.total_tokens);
    }
    if (p.type === 'task_started' && p.turn_id) {
      legacyTurns.add(p.turn_id);
      if (p.turn_id === endingTurn) turns.add(endingTurn);
      [running, begun, idle, question] = [p.turn_id, last, 0];
    }
    // A turn interrupted before its first response has no usage record. Not counted: a review's, whose start is not in this
    // file, and a copied one, which began before this session or, cut off to start a subagent, has no duration.
    if (p.type === 'turn_aborted' && legacyTurns.has(p.turn_id) &&
      (!copied || (p.duration_ms >= 0 && p.started_at >= Math.floor(started / 1000)))) turns.add(p.turn_id);
    if ((p.type === 'task_complete' || p.type === 'turn_aborted') && p.duration_ms > 0)
      durations.set(p.turn_id, idle ? Math.min(p.duration_ms, worked()) : p.duration_ms);
    if (!title) title = eventTitle(p);
  }
  // Codex records a turn's duration only after its hooks return, so the ending turn is timed from its start.
  if (running && running === endingTurn) {
    pass(Date.now());
    durations.set(running, worked() || 0);
  }
  if (!meta?.cwd || !Number.isFinite(started)) return;
  // The token_count events of a fork, or of a file begun by going back, start with what another file holds.
  if (fork || meta.history_base) legacy.total_tokens = legacy.output_tokens = 0;
  const usage = modern || legacy;
  // Copied messages are another session's, and the message of an approval review ("guardian") is an instruction that Codex wrote.
  const ownTitle = !copied && !meta.source?.subagent?.other && title;
  // A file without any usage still holds the turns that were stopped before their first response.
  return { id, part, meta, started, model, title: ownTitle, turns: modern || !legacy.total_tokens ? turns : legacyTurns, durations,
    total: usage.total_tokens + offset.total_tokens, output: usage.output_tokens + offset.output_tokens,
    // Up to 0.3.4 no row came from a file begun by going back, and the counter of such a file can hold the session's true total.
    // Nor is the row of a fork corrected when its file does not tell what the fork itself used.
    counters: part || (fork && !modern) ? undefined : counters };
}

/** The ledger row of one session: its files added up, each once, from the fullest copy: most tokens, then turns, then ended turns. */
function sessionRow(rollouts, names) {
  const copies = new Map(rollouts.toSorted((a, b) => a.total - b.total || a.turns.size - b.turns.size || a.durations.size - b.durations.size).map(r => [r.part, r]));
  const files = [...copies.values()].sort((a, b) => a.started - b.started);
  const [{ id, meta, started, counters }] = files;
  // Codex begins the next file when the user goes back, before it holds a turn.
  const model = files.findLast(f => f.model)?.model;
  const sum = values => values.reduce((a, b) => a + b, 0);
  const turns = new Set(files.flatMap(f => [...f.turns]));
  const durations = new Map(files.flatMap(f => [...f.durations]));
  // Codex gives a fork the name its parent has at that moment, which would show the same title twice.
  const name = names.get(id)?.at(-1);
  const inherited = names.get(meta.forked_from_id)?.includes(name);
  const row = [`codex-${id}`, formatStamp(started), path.basename(meta.cwd) || 'codex',
    (!inherited && name) || files.find(f => f.title)?.title || `Codex · ${sessionName(meta)}`,
    // Ponytail 5.4.0's board drops a row whose turns or agent_minutes is empty, so none is ever left empty.
    '', turns.size, (sum([...turns].map(t => durations.get(t) || 0)) / 60000).toFixed(1),
    // The level "import" is Ponytail's mark for a row without test data; without it the board says that no tests were run.
    sum(files.map(f => f.total)), sum(files.map(f => f.output)), '', '', '', '', '', 'import',
    model ? 'Codex · ' + model.replaceAll('-', ' ') : 'Codex'];
  // Not ledger columns: sync() and the board's index use them. Like Codex, look in both places for the parent.
  const parent = meta.parent_thread_id || meta.source?.subagent?.thread_spawn?.parent_thread_id;
  return Object.assign(row, { counters, parent: parent && `codex-${parent}` });
}

/** Every rollout file whose name matches, from the active and the archived sessions. */
function rolloutFiles(pattern) {
  return ['sessions', 'archived_sessions'].flatMap(dir => {
    const cwd = path.join(codexHome, dir);
    return fs.existsSync(cwd) ? fs.globSync('**/' + pattern, { cwd }).map(file => path.join(cwd, file)) : [];
  });
}

function sync(rows) {
  const dir = defaultLedgerDir();
  const groups = Map.groupBy(rows, row => row[2].replace(/[^\w.-]/g, '_') + '.csv');
  return withLedgerLock(dir, () => {
    for (const [filename, updates] of groups) {
      const file = path.join(dir, filename);
      // Ponytail before 5.4.0 writes the same files without this lock: merge again if one changed meanwhile.
      for (let attempt = 1; ; attempt++) {
        const contents = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        const [header = CSV_HEADER.split(','), ...prior] = parseCsvLocal(contents);
        // Ponytail 5.4.0 appends columns (import_usage) to the shared header, and so can the user: keep it, and pad our rows to it
        // with what the replaced row held there, also beyond a header that Ponytail has written over the user's own.
        const columns = header.map(csvField).join(',');
        if (!(columns + ',').startsWith(CSV_HEADER + ',')) throw new Error('Unknown ledger schema in ' + file);
        const fit = (row, old) => Object.assign(header.map(() => ''), old, row);
        const pending = new Map(updates.map(row => [row[0], row]));
        const merged = prior.map(row => {
          const next = pending.get(row[0]);
          pending.delete(row[0]);
          // A smaller count never replaces a larger one, unless the row holds a total of the counter itself, as rows did up
          // to 0.3.4: with the tokens a fork inherited, or the size of the context window after a request that did not fit.
          return next && (next[7] >= Number(row[7]) || next.counters?.has(Number(row[7]))) ? fit(next, row) : row;
        });
        // A session without tokens gets no row of its own; its count only corrects one that is there.
        const added = [...pending.values()].filter(row => row[7]);
        if (!merged.length && !added.length) break;
        const csv = [columns, ...merged.concat(added.map(row => fit(row))).map(row => row.map(csvField).join(','))].join('\n') + '\n';
        if (csv === contents || writeAtomic(file, csv, contents)) break;
        if (attempt === 5) throw new Error('Ledger kept changing during the write: ' + file);
      }
    }
    return rebuildBoardHtml(dir, installedPonytail(), new Map(rows.map(row => [row[0], row.parent])));
  });
}

async function main(args) {
  if (args.length === 1 && args[0] === '--import') {
    const rollouts = [], gone = new Map();
    const read = async (file, last) => {
      try {
        const rollout = await readRollout(file);
        if (!rollout) throw new Error('no session header');
        rollouts.push(rollout);
      } catch (error) {
        const line = `skip ${file}: ${error.message}`;
        if (error.code === 'ENOENT' && !last) gone.set(path.basename(file), line);
        else console.error(line);
      }
    };
    // The archive first and the newest session last: what a hook records between our reading and our writing gets lost.
    for (const file of rolloutFiles('rollout-*.jsonl').sort()) await read(file);
    // Codex moves the file of a session that is archived or brought back, so look once more for those that are gone.
    if (gone.size) for (const file of rolloutFiles('rollout-*.jsonl').filter(f => gone.has(path.basename(f)))) {
      gone.delete(path.basename(file));
      await read(file, true);
    }
    for (const line of gone.values()) console.error(line);
    const names = givenNames();
    const rows = [...Map.groupBy(rollouts, rollout => rollout.id).values()].map(files => sessionRow(files, names));
    for (const row of rows) if (!row[7]) console.error(`skip ${row[0]}: no token usage recorded as its own`);
    console.log(JSON.stringify({ sessions: rows.filter(row => row[7]).length, ...sync(rows) }));
  } else if (!args.length && !process.stdin.isTTY) {
    const hook = await json(process.stdin);
    // SubagentStop names the parent in session_id and transcript_path, and the subagent in two fields of its own.
    const transcript = hook.agent_transcript_path || hook.transcript_path;
    const [, id, later] = transcript?.match(rolloutName) || [];
    if (!id || id !== (hook.agent_id || hook.session_id)) return;
    const rollouts = [];
    for (const file of new Set([transcript, ...(later ? rolloutFiles(`rollout-*-${id}*.jsonl`) : [])]))
      rollouts.push(await readRollout(file, hook.turn_id));
    if (rollouts.some(rollout => rollout?.total)) sync([sessionRow(rollouts.filter(Boolean), givenNames())]);
  } else if (args.length === 1 && args[0] === '--help') {
    console.log('node hooks/sync-band.js --import   Import local Codex history into Ponytail Band');
  } else throw new Error('Expected --import, --help or a hook event on stdin');
}

module.exports = { ponytailInstalls, sync };

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  // Of a hook that fails Codex shows only the exit code; of one that does not, it shows this message.
  if (process.argv.length === 2 && !process.stdin.isTTY) return console.log(JSON.stringify({ systemMessage: 'Ponytail Band: ' + error.message }));
  console.error(error.message);
  process.exitCode = 1;
});
