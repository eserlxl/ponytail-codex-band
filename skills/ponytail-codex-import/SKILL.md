---
name: ponytail-codex-import
description: Import local Codex session token counts into Ponytail Band when the user asks to refresh the board or backfill Codex history.
---

Run `node --no-warnings hooks/sync-band.js --import` with the working directory set to the plugin root, two directories above this skill directory. It writes to the ledger directory (`~/.config/ponytail/band` by default), which is outside the workspace, so request approval to run it outside the sandbox; if approval is not available, give the user the command to run in a terminal. Report the session count and the board path from stdout, the files that `skip` lines on stderr name with their reasons, and `templateError` if it is anything other than `no Ponytail install found`.
