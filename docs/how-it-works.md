# How it works

Where the plugin reads and writes, and how it turns Codex rollout records into board rows.

## Paths and environment

The command scans the rollout records in `$CODEX_HOME/sessions` and `$CODEX_HOME/archived_sessions`. A session found in both is counted once, from the copy with the higher token total. The default Codex directory is `~/.codex`, and the board lives at `~/.config/ponytail/band/board.html` (`$XDG_CONFIG_HOME/ponytail/band` when `XDG_CONFIG_HOME` is set). You can change the target with `PONYTAIL_BAND_DIR`. Writers share a lock file in that directory. `PONYTAIL_LOCK_TIMEOUT_MS` sets how long to wait for it, in milliseconds (default 5000). A lock older than 15 seconds is removed as stale, but one whose writer is still running is kept for up to 5 minutes. Ponytail 5.4.0 and later take the same lock. Earlier Ponytail versions write these files without it, so before replacing a ledger the plugin checks that it has not changed since it was read, and merges again if it has. This keeps rows such a Ponytail added in the meantime; a row this plugin writes can still be lost if an older Ponytail rewrites the file from an older read, and comes back at that session's next turn or the next `--import`. Ponytail 5.4.0 also appends columns (`import_usage`) to a ledger's header: the plugin keeps a header that extends its own and pads its rows to it, and refuses any other header.

`PONYTAIL_PLUGIN_DIR` takes precedence when set. Otherwise, the plugin looks at every install in `~/.claude/plugins/cache/ponytail/ponytail` and `$CODEX_HOME/plugins/cache/ponytail/ponytail` that contains both `hooks/band/board.ts` and `hooks/band/logo.ts`, and uses the newest by the `version` in its `package.json` (or its directory name). On equal versions the Claude Code copy wins: Claude Code renders the same board with it, so the board keeps one layout whichever tool wrote last. With Ponytail 5.4.0 the board also reads `board-threads.json` from the ledger directory, as Ponytail does, to place Claude chats under their projects; that index has no Codex sessions, so Codex rows appear under Unassigned on that board. If no template is found, only an existing Ponytail-rendered board with a data block keeps its page while its data is refreshed. Without a template or a reusable Ponytail page, each sync writes a fresh standalone board.

## How tokens are counted

Each session is written once, under its full ID. Subagents appear on separate rows. Total and output tokens come from Codex's cumulative counters. Cache and reasoning tokens are not added to the total a second time. For older records, the last valid usage summary is read. Forked sessions that carry no counter separating their own usage are skipped. The model column shows the last model seen, and the duration field shows the measured time of the turns completed in the record. Because usage data gives no dollar cost, Ponytail level or test result, those fields stay empty.

## What is written

The CSV and HTML stay local. If the record has one, up to the first 100 characters of the first user message are written to the board as the task title; forked sessions use `Codex · <last 8 characters of the ID>` instead. Existing Claude and Antigravity records are kept.
