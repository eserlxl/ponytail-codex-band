# ponytail-codex-band

[![License: GPL-3.0-or-later](https://img.shields.io/badge/license-GPL--3.0--or--later-blue.svg)](LICENSE)
[![Node.js >= 22.13](https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg)](package.json)

A local plugin that shows the tokens used in Codex sessions on the Ponytail Band board, per project. Requires Node.js 22.13 or later.

## Contents

- [Quick start](#quick-start)
- [Past sessions](#past-sessions)
- [Privacy](#privacy)
- [Documentation](#documentation)
- [Development](#development)
- [License](#license)

## Quick start

Run in the project directory.

```sh
codex plugin marketplace add "$PWD"
codex plugin add ponytail-codex-band@ponytail-codex-band
```

Open a new Codex session, then review and enable the plugin's three hooks on the `/hooks` screen: `Stop`, `SubagentStop` and `Interrupt`. They update the session's row whenever a turn ends, a subagent's turn or an interrupted one included. [Codex hook documentation](https://developers.openai.com/codex/hooks)

## Past sessions

Invoke the `$ponytail-codex-import` skill inside Codex, or run in the project directory:

```sh
node --no-warnings hooks/sync-band.js --import
```

The board is written to `~/.config/ponytail/band/board.html`; [How it works](docs/how-it-works.md) covers the paths, environment variables and counting rules.

## Privacy

The CSV and HTML stay local. If the record has one, up to the first 100 characters of the first user message are written to the board as the task title. A subagent is titled by its task name (`Codex · spec_review`), and any other session without a message of its own by the last 8 characters of its ID (`Codex · 1a2b3c4d`). Existing Claude and Antigravity records are kept.

## Documentation

User guides:

| Guide | Covers |
|--|--|
| [How it works](docs/how-it-works.md) | Paths, environment variables, how tokens are counted |

Maintainer docs:

| Guide | Covers |
|--|--|
| [Ponytail compatibility](docs/ponytail-compatibility.md) | `npm run compat`, and what the plugin relies on in Ponytail |

## Development

```sh
npm test
npm run compat   # against the installed Ponytail; after each Ponytail update
```

Before a release, run `npm run compat`. To release, run `scripts/bump-version.sh <major|minor|patch|X.Y.Z> --gate`: it runs the tests, then moves the `[Unreleased]` notes in [CHANGELOG.md](CHANGELOG.md) under the new version and updates `.codex-plugin/plugin.json` and `package.json`. With `--tag` it also commits those three files as `Release X.Y.Z` and creates the annotated tag `vX.Y.Z` (signed when the repository signs commits); it never pushes. `--dry-run` previews the change.

## License

GPL-3.0-or-later: this project is licensed under the GNU General Public License, version 3 or (at your option) any later version. The license text is in the [LICENSE](LICENSE) file.

The board and CSV helpers are adapted from the GPL-3.0-or-later licensed ponytail-agy-band project.
