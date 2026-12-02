# ponytail-codex-band

A local plugin that shows the tokens used in Codex sessions on the Ponytail Band board, per project. Requires Node.js 22.13 or later.

## Installation

Run in the project directory.

```sh
codex plugin marketplace add "$PWD"
codex plugin add ponytail-codex-band@ponytail-codex-band
```

Open a new Codex session, then review and enable the Stop hook on the `/hooks` screen. The hook updates the session row at the end of every turn. [Codex hook documentation](https://developers.openai.com/codex/hooks)

## Past sessions

Invoke the `$ponytail-codex-import` skill inside Codex, or run in the project directory:

```sh
node --no-warnings hooks/sync-band.js --import
```

The command scans the rollout records in `$CODEX_HOME/sessions` and `$CODEX_HOME/archived_sessions`. The default Codex directory is `~/.codex`, and the board lives at `~/.config/ponytail/band/board.html`. You can change the target with `PONYTAIL_BAND_DIR`. The plugin uses the installed Ponytail board template; for a different installation, set `PONYTAIL_PLUGIN_DIR`. If no template is found, it generates standalone HTML.

Each session is written once, under its full ID. Subagents appear on separate rows. Total and output tokens come from Codex's cumulative counters. Cache and reasoning tokens are not added to the total a second time. For older records, the last valid usage summary is read. Forked sessions that carry no counter separating their own usage are skipped. The model column shows the last model seen, and the duration field shows the measured time of the turns completed in the record. Because usage data gives no dollar cost, Ponytail level or test result, those fields stay empty.

The CSV and HTML stay local. If the record has one, up to the first 100 characters of the first user message are written to the board as the task title. Existing Claude and Antigravity records are kept.

## Test

```sh
npm test
```

The board and CSV helpers are adapted from the GPL-3.0-or-later licensed ponytail-agy-band project. The license text is in the LICENSE file.
