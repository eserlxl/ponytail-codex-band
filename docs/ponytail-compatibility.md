# Ponytail and Codex compatibility

This plugin reads and writes files that Ponytail also owns, renders the board with Ponytail's own template, and reads the session files and hook input of Codex. All of these change often, so check them after each update of Ponytail or Codex; `scripts/bump-version.sh --gate` also does it before a release:

```sh
npm run compat
```

## What the check runs

For every complete Ponytail install (see [How it works](how-it-works.md#paths-and-environment)) and for the newest one even if its board files are missing, or only for `PONYTAIL_PLUGIN_DIR` when it is set, it prints one `PASS` or `FAIL` line per check. If a file has moved or a Ponytail function throws, the line `FAIL ... checks stopped` gives the error, and the next install is still checked.

| Check | Passes when |
|--|--|
| board template loads | the loader compiles Ponytail's `hooks/band/board.ts` with its imports, and an import renders with renderer `ponytail` |
| ledger header and rows | Ponytail's `CSV_HEADER` (in `hooks/band/metrics.ts`) equals ours or extends it with more columns; in one ledger, a row from Ponytail's writer and a row from `--import` both stay, the header is kept, and Ponytail's own `tasksFrom` reads both back |
| board index | Ponytail's own `navigation` (in `hooks/band/navigation.mjs`) lists the imported session and a subagent of it under their project, through the entries the plugin adds to `board-threads.json`, and the session's entry is still there after Ponytail's own scan (`indexThreads` in `hooks/band/threads.js`), which has dropped an entry without a row: the sign that it still uses this file |
| lock interop | two processes using Ponytail's `upsertLedger` and two using this plugin's writer add 20 rows each to one ledger. They start while the check holds the lock: none writes before it is released, each holds it when it puts a new ledger in place, all 80 rows remain and no `*.tmp.*` file is left |

For a Ponytail before 5.4.0, whose header equals ours, the index check is skipped if there is no `hooks/band/threads.js`, and the lock check if there is no `hooks/band/ledger.js`. The temp-file condition catches a writer that leaks temp files; it does not exercise the sweep that removes temp files of a crashed writer, which the tests cover. The check reads the installs and writes only to temp directories it removes. It exits 1 on any `FAIL`, also when it finds no Ponytail at all, or if it ends before the last check. A missing Codex is no failure: the check then prints `no Codex found`. It is not part of `npm test`, which must not depend on what this host has installed.

Then it runs the installed Codex once in a temporary home, without your login: one prompt that starts a subagent, answered by a model server of the check itself, so it uses no quota. Codex makes its usual requests at startup. On a `FAIL`, everything Codex or the import wrote to its error output follows.

| Check | Passes when |
|--|--|
| hooks | Codex installs the plugin, and its `Stop` and `SubagentStop` hooks write the session and its subagent with the right titles, turns, tokens and model, and with agent minutes, for which the subagent's answer takes 3.5 seconds |
| import | `--import` writes the same two rows from the session files alone |

A `PASS` covers only this one plain turn: try interrupted turns, a question to the user, going back, forks, session names, session files of older Codex versions and the place of a subagent under its session by hand.

## What the plugin relies on

When a check fails, these are the places to look:

- **Board template:** `hooks/band/board.ts` and `hooks/band/logo.ts`, compiled with Node's `stripTypeScriptTypes` in a `vm` sandbox. The loader rewrites `import { ... } from './x'` and `'./x.mjs'` (an extensionless import is a `.ts` file in `hooks/band`), `export { ... }` lists, `export const` and `export function`. A new syntax form in those files (a default export, a namespace import, an import from another directory) needs a loader change. It calls `tasksFrom(text)` and `boardHtml(tasks, now, metadata)`.
- **Board index:** `board-threads.json` in the ledger directory, passed as `metadata`: one object with an entry per session, `{"kind":"chat"}` or `{"kind":"child","parent":"<entry>"}`, under the row's key without trailing digits. The board lists a row under its project only if its entry is a `chat`, or a `child` whose parents end in one (`hooks/band/navigation.mjs`). Ponytail creates and rebuilds the file and keeps entries of other writers as long as their row exists; the plugin adds the `codex-` entries to an existing file, under the shared lock.
- **Row rules:** Ponytail's board drops a row whose `turns`, `agent_minutes` or `tokens_total` is empty or not a number (`taskReader` in `hooks/band/rows.mjs`), so the plugin always writes numbers there. For a row with the level `import` and no test result it shows a dash instead of "not run".
- **Ledger header:** the first 16 columns of Ponytail's `CSV_HEADER` must stay equal to ours; columns it appends are kept and padded.
- **Lock:** the shared `.agy-band.lock` in the ledger directory, its `pid:ms:seq` token, its 15-second stale and 5-minute hold rules, and temp files named `<file>.tmp.<pid>.<ms>.<seq>`. Ponytail 5.4.0's `hooks/band/ledger.js` releases the lock by setting its mtime to 1980 instead of deleting it.
- **Codex hook input:** `transcript_path` and `session_id`, or `agent_transcript_path` and `agent_id` for a subagent, and `turn_id`.
- **Codex session files:** their names (`rollout-<time>-<session ID>.jsonl`, with `_<file ID>` after going back), and the records `session_meta`, `token_usage_record`, `turn_context`, `token_count`, `task_started`, `task_complete`, `turn_aborted`, `user_message`, `item_completed`, and `function_call` and `function_call_output` of the tool `request_user_input`.
- **Codex session names:** `session_index.jsonl` in `$CODEX_HOME`, one line per naming with the session's `id` and `thread_name`.
- **Install locations:** `plugins/cache/ponytail/ponytail/<version>` under `$CLAUDE_CONFIG_DIR`, `~/.claude`, `$CODEX_HOME` and `~/.codex`, then `~/.gemini/config/plugins/ponytail`, `~/.gemini/extensions/ponytail` and `plugins/ponytail` under both Codex folders, with the version read from `package.json`.

When the board check fails, `--import` also prints a `templateError` field next to `renderer` saying why the template was not used, and the header of the plain table says it too.
