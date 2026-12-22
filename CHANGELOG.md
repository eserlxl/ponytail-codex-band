# Changelog

All notable changes to `ponytail-codex-band` are documented in this file.

## [Unreleased]

## [0.4.2] - 2026-12-22

After the update, open a new Codex session and trust the plugin's three hooks again; until then nothing is recorded.

### Fixed
- What you write into a column of your own in the row of a Codex session also stays after Ponytail 5.4.0 has recorded a Claude Code task in the same ledger. Ponytail then removes the column's name from the first line, and in 0.4.1 the value went with the session's next turn or an import. Now the value stays in the row.

## [0.4.1] - 2026-12-22

After the update, open a new Codex session and trust the plugin's three hooks again; until then nothing is recorded. Then run an import once: it corrects the duration of old rows. The README has the steps under Quick start and Past sessions.

### Changed
- `hooks/board.js` carries Ponytail's MIT notice above the five small functions that come from its code. This plugin stays under GPL-3.0-or-later.
- The duration leaves out a pause of more than 30 minutes inside a turn, as Ponytail's import and ponytail-agy-band do, and the wait for your answer to a question. Before, an approval that waited overnight counted as hours of work. A single tool call that takes more than 30 minutes is left out as well, since the session file does not tell it from a pause. The session's next turn or an `--import` corrects a row whose session file still exists.

### Fixed
- While `board-threads.json` is missing or damaged, the board lists the sessions of every tool under their projects. Only Ponytail in Claude Code creates that file; until it did, a sync put those of Claude and Antigravity under "Unassigned".
- A column of your own in a ledger keeps a name with a comma or a quote. Before, the next sync wrote the name without quotes: the columns shifted, and after a quote no row of the file could be read.
- What you write into a column of your own stays in the row of a Codex session. Before, the session's next turn or an import emptied it. Ponytail 5.4.0 itself still removes the name of such a column when it records a Claude Code task in the same ledger.
- A folder whose name ends in `.csv` in the ledger folder no longer keeps the board from being rebuilt.
- A linked ledger that cannot be opened, for example because its folder may not be entered, stops the rebuild with the reason again, and the page keeps its rows. Since 0.4.0 they were left out in silence.
- The board finds a Ponytail that is installed only for Antigravity, or only in `~/.codex` while `CODEX_HOME` names another folder, as ponytail-agy-band does. Before, the page switched between Ponytail's board and the plain table with the tool that wrote last.
- A process that was stopped for more than 15 seconds just as it took the lock of the ledger folder notices when another one has it, and a damaged lock file no longer keeps every writer out.
- For maintainers: `npm run compat` can no longer write into the real ledgers when a change breaks the look at `PONYTAIL_BAND_DIR`, it fails when it finds no Ponytail and when Ponytail writes the ledger in a way the check cannot watch, the tests start the hooks by the registered commands, and the command that `bump-version.sh` prints for a missing tag names the repository.

## [0.4.0] - 2026-12-22

To update an install from a clone, run `git pull` in it, then `codex plugin add ponytail-codex-band@ponytail-codex-band`; one from GitHub can update by itself. In both cases, open a new Codex session and trust the plugin's three hooks; until then nothing is recorded. Then run an import once: it corrects old rows and puts earlier subagents under their sessions. The README has the steps under Quick start and Past sessions.

### Added
- Codex sessions appear under their projects on Ponytail 5.4.0's board, with each subagent under the session that started it. Before, all of them were under "Unassigned", so "All projects" and the project pages left them out. The plugin adds an entry for each Codex session to Ponytail's `board-threads.json`, if that file exists.
- Ponytail is also found when `CLAUDE_CONFIG_DIR` moves Claude Code's folder.
- `npm run compat` checks that the board lists a Codex session and its subagent under their project, and that Ponytail's own scan still uses `board-threads.json` and keeps the entry.
- `npm run compat` also checks the installed Codex: one prompt with a subagent, answered by the check itself in a temporary home without your login, must reach the ledger through the hooks and through `--import`.

### Changed
- The README installs the plugin from GitHub, with the clone as the alternative, and says that Codex stops running the hooks after every plugin update until you trust them again. The import skill asks to run outside Codex's sandbox, where it could not write the ledger.
- When Ponytail's template cannot be used, the plugin always writes its own plain table. Before, it put the new rows into the page Ponytail had rendered; a Ponytail 5.4.0 page then lost all projects and threads, Claude's included.
- A session with a name in Codex is titled by it; before, by its first prompt. A new name shows after the session's next turn or the next `--import`.
- A subagent with a task name is titled by it, such as `Codex · spec_review`; before, it showed only its ID. An approval review that Codex runs on its own is titled by its kind and ID, such as `Codex · guardian 1a2b3c4d`; before, it showed the instructions Codex wrote for it. A fork whose file holds only its own messages is titled by its first prompt. A prompt sent from the IDE extension is titled by the request itself instead of the context block in front of it.
- `npm run compat` also fails if a Ponytail no longer waits for the shared lock. Before, it noticed that only when a row happened to get lost.
- `bump-version.sh --gate` runs `npm run compat` after the tests.
- `--import` names each session or file it leaves out and says why, such as a session without token usage. Started in a terminal without an option, the command says what it expects; before, it waited for input without a word.
- When a hook cannot write the board, Codex (but not `codex exec`) shows the reason, such as a ledger that cannot be read. Before, it showed only "hook exited with code 1".
- The plain table says in its header why Ponytail's template was not used, if a Ponytail is installed.
- Ponytail's board shows a dash under Tests for a Codex session, whose test results the plugin does not know; before, it said "not run". Existing rows change at the session's next turn or the next `--import`, if its session file still exists.

### Fixed
- Subagents and interrupted turns are recorded when they end, through Codex's `SubagentStop` and `Interrupt` hooks; before, they were missing until the next `--import`.
- The duration includes the turn that just ended and interrupted turns. Before, the hook left out the last turn, so a session with one turn stayed at 0.0 minutes until the next `--import`, and an interrupted turn was never counted.
- A forked session's row holds only what the fork itself used. Before, it also included every token of the session it was forked from: a session, a fork of it and a fork of that fork that used 700 tokens together were recorded as 400, 500 and 600. The session's next turn or `--import` corrects such a row, if its session file still exists.
- A session keeps counting after you go back to an earlier prompt. Codex continues it in a second file, which was skipped, so all later turns were missing.
- A session that began under a Codex version without per-response usage records and went on under a newer one counts all of its turns; before, only the newer ones.
- A request that exceeds the context window no longer counts as usage. Codex puts the size of the window into its counter then, and the plugin recorded that number for a session begun by an older Codex, 258,600 tokens for one that used 300, and for one whose first prompt did not fit. The session's next turn or `--import` corrects such a row if its session file still exists.
- A prompt or an answer that holds a Unicode line or paragraph separator (U+2028, U+2029), as text copied from a web page can, is read like any other. Before, that record was skipped, so the session could lose its title or a turn's tokens.
- Hooks that start at the same moment, such as those of several subagents, no longer hold the ledger lock together after Ponytail 5.4.0 has written; a row could get lost.
- A sync keeps a row whose title holds a bare carriage return, as old Ponytail versions wrote them. Before, it cut that row in two for good, and the task was missing from the board.
- The board is also rebuilt while Emacs holds unsaved changes to a ledger. Its marker file made every sync and import stop after the ledgers were written.
- The lock of a killed process is taken over also when the clock was set back in the meantime. Before, every hook and import failed until the clock reached the lock's date.
- In a folder it cannot write, such as in Codex's sandbox, an import fails at once with the real error. Before, it could wait 5 seconds and blame the ledger lock. After a full disk, the next sync works as soon as there is space again; a board that does not fit leaves the old one in place.
- The plain table no longer shows a cost total. It read $0.00 for Codex sessions, which have no price, and added saved copies of a Claude session twice. Token counts look the same in every browser: 1,234 no longer reads as 1.234 beside minutes with a decimal point.
- `bump-version.sh --tag` restores the version files when the commit fails or is stopped, for example with Ctrl-C at the signing prompt or by closing the terminal; before, they stayed changed and the next run skipped a version. Ctrl-C while the files are written no longer leaves them half changed, with or without `--tag`. If only the tag fails, it prints the command that finishes the release. `--dry-run --tag` reports a tag that already exists, and the printed push uses `--atomic`, so a rejected branch no longer leaves its tag on the remote.
- `bump-version.sh --gate` works with uncommitted edits (`ALLOW_DIRTY=1`); before, its own test failed then.
- `npm run compat` reports a Ponytail that moved a file or throws as a `FAIL` line and goes on with the next install; before, it stopped with a stack trace.
- `npm run compat` also removes its temporary folders when Ctrl-C stops it.

## [0.3.4] - 2026-12-15

### Added
- `npm test` now checks the verdicts of `npm run compat` against fake Ponytail installs: a template the loader cannot compile, one that fails to render or reads no rows, and a header that does not extend ours.

## [0.3.3] - 2026-12-15

### Added
- `npm run compat` checks the plugin against every installed Ponytail: the board template loads, the ledger header and rows work with Ponytail's own writer and board, and the shared lock keeps all rows when both write at once. See docs/ponytail-compatibility.md.
- `--import` prints `templateError` when the board falls back from Ponytail's template, so a broken template no longer goes unnoticed.

### Fixed
- A session without turn records is written with 0 turns and 0.0 minutes instead of empty fields, which Ponytail 5.4.0's board drops.

### Changed
- The board uses the newest complete Ponytail install from the Claude Code and Codex caches (by its `package.json` version), and Claude Code's copy on equal versions. Before, a Codex copy was used even when it was older, so the shared board switched layouts between Claude Code and Codex syncs.

## [0.3.2] - 2026-12-15

### Fixed
- The board renders with Ponytail 5.4.0's template again: its `board.ts` imports `./rows.mjs` and `./navigation.mjs`, which the loader could not compile, so every sync wrote the standalone board instead. The board also gets Ponytail's `board-threads.json`, so Claude chats stay under their projects.

## [0.3.1] - 2026-12-15

### Fixed
- Works with Ponytail 5.4.0, which appends an `import_usage` column to a ledger's header: a header that extends this plugin's own is kept and the plugin's rows are padded to it. Before, the first Claude turn under 5.4.0 made every Codex write to that project fail with "Unknown ledger schema", and `--import` stopped at that file.

## [0.3.0] - 2026-12-03

### Added
- `bump-version.sh --tag` commits the bumped files as `Release X.Y.Z` and creates the annotated tag `vX.Y.Z`, signed when the repository signs commits; it refuses a tag that already exists and never pushes.

### Fixed
- A ledger changed by a writer outside the lock (Claude's Ponytail) while this plugin merged it is merged again instead of overwritten; before, a row Ponytail added in that window was lost, and reading a file Ponytail was rewriting could empty the ledger.
- A session present in both `sessions` and `archived_sessions` is imported once, with the higher token total; before, the first import could write the older archived count and report the session twice.

## [0.2.0] - 2026-12-03

### Added
- Release helper `scripts/bump-version.sh` (`major|minor|patch|X.Y.Z`, `-m`/`--message`, `--dry-run`, `--gate`) bumps `.codex-plugin/plugin.json`, `package.json` and this changelog in lockstep, adapted from ponytail-agy-band.
- The Ponytail board template is also found in the Claude Code plugin cache; versions without `hooks/band/board.ts` or `hooks/band/logo.ts` are skipped.

### Fixed
- `bump-version.sh -m` refuses an option such as `--dry-run` or `--gate` as the note; before, it took the option as the note and ignored it (a real bump for `--dry-run`, no tests for `--gate`).
- A ledger lock whose writer is still running is no longer removed after 15 seconds; it is kept for up to 5 minutes, as ponytail-agy-band does with the same shared lock.
- Rewriting a ledger keeps its file permissions; a 0600 ledger no longer becomes 0644.
- Task titles come from the `item_completed` / `UserMessage` records current Codex rollouts write; before, every session got the generated `Codex · <id>` title.
- Titles are cut at a character boundary, so an emoji at the 100-character limit is no longer split.
- A standalone board is regenerated on every sync instead of keeping its first template forever.
- The standalone board title no longer says "Antigravity".
- The temp-file sweep no longer deletes ledgers whose names contain `.tmp.<n>`, such as `foo.tmp.1.csv`.
- One unreadable rollout file no longer aborts `--import`; it is skipped with a warning.

### Changed
- `npm test` runs only `tests/**/*.test.js`, so a nested checkout or worktree no longer adds its copy of the suite.
- README trimmed to a landing page in English; paths, environment variables and counting rules moved to `docs/how-it-works.md`, which now also covers `XDG_CONFIG_HOME`, `PONYTAIL_LOCK_TIMEOUT_MS`, fork titles and board reuse.

## [0.1.0] - 2026-12-02

### Added
- Stop hook and `--import` that write Codex session token usage to the Ponytail Band ledgers and rebuild the board.
