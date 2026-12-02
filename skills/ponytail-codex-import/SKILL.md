---
name: ponytail-codex-import
description: Import local Codex session token counts into Ponytail Band when the user asks to refresh the board or backfill Codex history.
---

Run `node --no-warnings hooks/sync-band.js --import` with the working directory set to the plugin root, two directories above this skill directory. Report the session count and the board path from stdout.
