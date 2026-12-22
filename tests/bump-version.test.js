// SPDX-FileCopyrightText: 2026 Eser KUBALI
// SPDX-License-Identifier: GPL-3.0-or-later

// Adapted from ponytail-agy-band's bump-version.sh test.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
// In a git hook the GIT_ variables name the real repository; the test's own repositories must not write to it. The release
// gate hands on ALLOW_DIRTY.
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_') || key === 'ALLOW_DIRTY') delete process.env[key];

test('manifest versions stay in lockstep and scripts/bump-version.sh handles bumps, dry-run, guards, --gate, rollback, and --tag', () => {
  const BUMP_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'bump-version.sh');
  const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

  // 1. Repository manifest lockstep check.
  const repoPkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  const repoPlugin = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, '.codex-plugin', 'plugin.json'), 'utf8'));
  assert.match(repoPkg.version, SEMVER_RE);
  assert.match(repoPlugin.version, SEMVER_RE);
  assert.equal(repoPlugin.version, repoPkg.version, '.codex-plugin/plugin.json and package.json must stay at the same version');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-band-bump-'));
  let seq = 0;

  function makeFixture({
    pluginVersion = '0.1.0',
    pkgVersion = '0.1.0',
    testScript = 'node -e "process.exit(0)"',
    compatScript = 'node -e "process.exit(0)"',
    changelog = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '### Added',
      '- Draft feature',
      '',
      '## [0.1.0] - 2026-11-15',
      '',
      '### Added',
      '- Initial release',
      '',
    ].join('\n'),
  } = {}) {
    const dir = path.join(tmp, `fx-${++seq}`);
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.codex-plugin'), { recursive: true });
    const scriptPath = path.join(dir, 'scripts', 'bump-version.sh');
    fs.copyFileSync(BUMP_SCRIPT, scriptPath);
    fs.chmodSync(scriptPath, 0o755);
    fs.writeFileSync(
      path.join(dir, '.codex-plugin', 'plugin.json'),
      JSON.stringify({ name: 'demo', version: pluginVersion }, null, 2) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'demo', version: pkgVersion, scripts: { test: testScript, compat: compatScript } }, null, 2) + '\n',
      'utf8',
    );
    if (Buffer.isBuffer(changelog)) {
      fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), changelog);
    } else {
      fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), changelog, 'utf8');
    }
    return {
      dir,
      scriptPath,
      run: (args, extraEnv = {}) =>
        spawnSync(path.relative(tmp, scriptPath), args, {
          cwd: tmp, // Not the plugin's folder: the script finds that itself, whatever CDPATH says.
          encoding: 'utf8',
          detached: true, // Its own process group, so that a test can send it a Ctrl-C.
          env: { ...process.env, CDPATH: '.', GIT_CEILING_DIRECTORIES: tmp, ...extraEnv }, // No repository above the temp folder counts.
          timeout: 15000,
        }),
      readState: () => ({
        pluginRaw: fs.readFileSync(path.join(dir, '.codex-plugin', 'plugin.json'), 'utf8'),
        pkgRaw: fs.readFileSync(path.join(dir, 'package.json'), 'utf8'),
        changelogRaw: fs.readFileSync(path.join(dir, 'CHANGELOG.md')),
      }),
    };
  }

  try {
    // 2. Help & CLI/validation rejections.
    for (const flag of ['--help', '-h']) {
      const fx = makeFixture();
      const res = fx.run([flag]);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /Usage:/);
    }

    const rejectCases = [
      { args: [], setup: {} },
      { args: ['--unknown'], setup: {} },
      { args: ['patch', '-m'], setup: {} },
      { args: ['patch', '-m', ''], setup: {} },
      { args: ['patch', '-m', '--dry-run'], setup: {}, error: 'option -m requires a note, got option --dry-run' },
      { args: ['patch', '-m', '--gate'], setup: {}, error: 'option -m requires a note, got option --gate' },
      { args: ['patch', '--tag'], setup: {}, error: 'bump-version: --tag needs a git work tree' },
      { args: ['patch', 'minor'], setup: {} },
      { args: ['1.2'], setup: {} },
      { args: ['0.1.0'], setup: {} },
      { args: ['0.0.9'], setup: {} },
      { args: ['0.1.0-rc.1'], setup: {} },
      { args: ['0.2.01'], setup: { pluginVersion: '0.2.0', pkgVersion: '0.2.0' } },
      { args: ['1.0.0-rc.01'], setup: {} },
      {
        args: ['0.2.0'],
        setup: {
          changelog: '# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2026-11-16\n\n## [0.1.0] - 2026-11-15\n',
        },
      },
      { args: ['patch'], setup: { changelog: Buffer.from([0xff, 0xfe, 0x0a]) } },
      { args: ['patch'], setup: { pluginVersion: '0.1.0', pkgVersion: '0.1.1' } },
      // An older pre-release, in SemVer's order, or a version older than one of the two manifests.
      ...[['1.0.0-rc.10', '1.0.0-rc.9'], ['1.0.0-beta', '1.0.0-alpha'], ['1.0.0-rc.1', '1.0.0-rc'], ['1.0.0-rc', '1.0.0-1']].map(([current, target]) => ({
        args: [target],
        setup: { pluginVersion: current, pkgVersion: current },
        error: `bump-version: target '${target}' must be newer than current version '${current}'`,
      })),
      ...[['0.1.0', '0.3.0'], ['0.3.0', '0.1.0']].map(([pluginVersion, pkgVersion]) => ({
        args: ['0.2.0'],
        setup: { pluginVersion, pkgVersion },
        error: `bump-version: target '0.2.0' must be newer than current versions (${pluginVersion}, ${pkgVersion})`,
      })),
    ];
    for (const tc of rejectCases) {
      const fx = makeFixture(tc.setup);
      const before = fx.readState();
      const res = fx.run(tc.args);
      assert.equal(res.status, 1, `expected exit 1 for ${JSON.stringify(tc.args)}, got ${res.status}: ${res.stdout}`);
      const after = fx.readState();
      assert.equal(after.pluginRaw, before.pluginRaw);
      assert.equal(after.pkgRaw, before.pkgRaw);
      assert.equal(Buffer.compare(after.changelogRaw, before.changelogRaw), 0);
      if (tc.error) assert.equal(res.stderr.split('\n')[0], tc.error);
    }

    const semverFx = makeFixture();
    for (const version of ['1.0.0-rc.1', '1.0.0+build.01']) {
      const res = semverFx.run([version]);
      assert.equal(res.status, 0, res.stderr);
      const { pluginRaw, pkgRaw } = semverFx.readState();
      assert.equal(JSON.parse(pluginRaw).version, version);
      assert.equal(JSON.parse(pkgRaw).version, version);
    }

    // Newer pre-releases, and explicit targets that bring mismatched versions back into lockstep.
    for (const [pluginVersion, pkgVersion, target] of [
      ['1.0.0-rc.9', '1.0.0-rc.9', '1.0.0-rc.10'], ['1.0.0-1', '1.0.0-1', '1.0.0-rc'], ['1.0.0-rc', '1.0.0-rc', '1.0.0-rc.1'],
      ['0.1.0', '0.1.1', '0.2.0'], ['0.1.0', '0.3.0', '0.3.0'], ['0.3.0', '0.1.0', '0.3.0'],
    ]) {
      const fx = makeFixture({ pluginVersion, pkgVersion });
      const res = fx.run([target]);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(JSON.parse(fx.readState().pluginRaw).version, target);
      assert.equal(JSON.parse(fx.readState().pkgRaw).version, target);
    }

    // The whole changelog before and after a minor bump with a note: nothing is lost, and the entry is in its place.
    const old = '## [0.1.4] - 2026-11-15\n\n### Added\n- Old\n';
    const entry = '## [0.2.0] - DATE\n\n### Changed\n- A note\n';
    for (const [changelog, expected] of [
      // Drafted notes without a Changed heading.
      [`# C\n\n## [Unreleased]\n\n### Added\n- New\n\n${old}`, `# C\n\n## [Unreleased]\n\n${entry}\n### Added\n- New\n\n${old}`],
      // No Unreleased section; no version section at all; an empty file.
      [`# C\n\n${old}`, `# C\n\n${entry}\n${old}`],
      ['# C\nintro\n', `# C\nintro\n\n${entry}`],
      ['# C\nintro', `# C\nintro\n\n${entry}`],
      ['', entry],
      // A commented section is not a section, and a comment under Unreleased stays there.
      [`# C\n<!--\n## [Unreleased]\n- Example\n-->\n\n## [Unreleased]\n<!-- Notes go here. -->\n\n${old}`,
        `# C\n<!--\n## [Unreleased]\n- Example\n-->\n\n## [Unreleased]\n\n<!-- Notes go here. -->\n\n${entry}\n${old}`],
      // A Changed heading with no list of its own, before another heading.
      [`# C\n\n## [Unreleased]\n\n### Changed\n\n### Fixed\n- Bug\n\n${old}`,
        `# C\n\n## [Unreleased]\n\n## [0.2.0] - DATE\n\n### Changed\n- A note\n\n### Fixed\n- Bug\n\n${old}`],
      // A Changed heading that ends the file, and one with blank lines before its list.
      ['# C\n\n## [Unreleased]\n\n### Changed\n', `# C\n\n## [Unreleased]\n\n${entry}`],
      ...['-', '*'].map(mark => [`# C\n\n## [Unreleased]\n\n### Changed\n\n\n${mark} Old\n\n${old}`,
        `# C\n\n## [Unreleased]\n\n${entry.replace('- A', '\n\n- A')}${mark} Old\n\n${old}`]),
    ]) {
      const fx = makeFixture({ pluginVersion: '0.1.4', pkgVersion: '0.1.4', changelog });
      const res = fx.run(['minor', '-m', 'A note']);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(JSON.parse(fx.readState().pkgRaw).version, '0.2.0');
      assert.equal(fx.readState().changelogRaw.toString('utf8').replace(/(?<=\[0\.2\.0\] - )\d{4}-\d{2}-\d{2}/, 'DATE'), expected);
    }

    // 3. --dry-run and Keep-a-Changelog splice modes.
    const spliceFx = makeFixture();
    const beforeDry = spliceFx.readState();
    const dryRes = spliceFx.run(['--dry-run', 'minor']);
    assert.equal(dryRes.status, 0, dryRes.stderr);
    assert.match(dryRes.stdout, /dry-run: 0\.1\.0 -> 0\.2\.0/);
    assert.match(dryRes.stdout, /Would add to CHANGELOG\.md:/);
    assert.equal(spliceFx.readState().pluginRaw, beforeDry.pluginRaw);
    assert.equal(spliceFx.readState().pkgRaw, beforeDry.pkgRaw);
    assert.equal(Buffer.compare(spliceFx.readState().changelogRaw, beforeDry.changelogRaw), 0);

    // minor rolls drafted [Unreleased] notes into 0.2.0 while leaving ## [Unreleased] on top.
    const minorRes = spliceFx.run(['minor']);
    assert.equal(minorRes.status, 0, minorRes.stderr);
    assert.equal(JSON.parse(spliceFx.readState().pluginRaw).version, '0.2.0');
    assert.equal(JSON.parse(spliceFx.readState().pkgRaw).version, '0.2.0');
    const clAfterMinor = spliceFx.readState().changelogRaw.toString('utf8');
    assert.match(
      clAfterMinor,
      /## \[Unreleased\]\n\n## \[0\.2\.0\] - \d{4}-\d{2}-\d{2}\n\n### Added\n- Draft feature\n\n## \[0\.1\.0\]/,
    );

    // patch -m joins an existing drafted ### Changed section.
    fs.writeFileSync(
      path.join(spliceFx.dir, 'CHANGELOG.md'),
      clAfterMinor.replace(
        '## [Unreleased]\n',
        '## [Unreleased]\n\n### Changed\n- Existing change\n',
      ),
      'utf8',
    );
    const patchRes = spliceFx.run(['patch', '-m', 'Tighten lock handling']);
    assert.equal(patchRes.status, 0, patchRes.stderr);
    assert.equal(JSON.parse(spliceFx.readState().pluginRaw).version, '0.2.1');
    const clAfterPatch = spliceFx.readState().changelogRaw.toString('utf8');
    assert.match(
      clAfterPatch,
      /## \[Unreleased\]\n\n## \[0\.2\.1\] - \d{4}-\d{2}-\d{2}\n\n### Changed\n- Tighten lock handling\n- Existing change/,
    );

    // major on empty [Unreleased] falls back to Version bump. with warning.
    const majorRes = spliceFx.run(['major']);
    assert.equal(majorRes.status, 0, majorRes.stderr);
    assert.match(majorRes.stderr, /Version bump\./);
    assert.equal(JSON.parse(spliceFx.readState().pluginRaw).version, '1.0.0');
    assert.equal(JSON.parse(spliceFx.readState().pkgRaw).version, '1.0.0');
    assert.match(
      spliceFx.readState().changelogRaw.toString('utf8'),
      /## \[1\.0\.0\] - \d{4}-\d{2}-\d{2}\n\n### Changed\n- Version bump\./,
    );

    // Pre-release progression: 1.0.1-rc.1 -> 1.0.1-rc.2 -> 1.0.1.
    const preFx = makeFixture({ pluginVersion: '1.0.0', pkgVersion: '1.0.0' });
    assert.equal(preFx.run(['1.0.1-rc.1', '-m', 'RC 1']).status, 0);
    assert.equal(preFx.run(['1.0.1-rc.2', '-m', 'RC 2']).status, 0);
    assert.equal(preFx.run(['1.0.1', '-m', 'Final 1.0.1']).status, 0);
    assert.equal(JSON.parse(preFx.readState().pluginRaw).version, '1.0.1');
    assert.equal(JSON.parse(preFx.readState().pkgRaw).version, '1.0.1');

    // 4. Dirty git worktree guard & ALLOW_DIRTY=1.
    const gitFx = makeFixture();
    // A fresh repository with untracked files is dirty; no commit is needed.
    const gr = spawnSync('git', ['init', '-q'], { cwd: gitFx.dir, encoding: 'utf8' });
    assert.equal(gr.status, 0, gr.stderr);
    const beforeDirty = gitFx.readState();
    const dirtyFail = gitFx.run(['patch']);
    assert.equal(dirtyFail.status, 1);
    assert.match(dirtyFail.stderr, /Working tree not clean/);
    assert.equal(gitFx.readState().pluginRaw, beforeDirty.pluginRaw);

    const dirtyOk = gitFx.run(['patch', '-m', 'Allow dirty'], { ALLOW_DIRTY: '1' });
    assert.equal(dirtyOk.status, 0, dirtyOk.stderr);
    assert.equal(JSON.parse(gitFx.readState().pluginRaw).version, '0.1.1');
    assert.equal(JSON.parse(gitFx.readState().pkgRaw).version, '0.1.1');

    // 5. --gate stops the bump when the tests or the compatibility check fail, and allows it when both pass.
    for (const failing of ['testScript', 'compatScript']) {
      const failGateFx = makeFixture({ [failing]: 'node -e "process.exit(1)"' });
      const beforeFailGate = failGateFx.readState();
      const failGateRes = failGateFx.run(['patch', '--gate']);
      assert.equal(failGateRes.status, 1);
      assert.match(failGateRes.stderr, /gate failed/);
      assert.equal(failGateFx.readState().pluginRaw, beforeFailGate.pluginRaw);
    }

    const passGateFx = makeFixture({ testScript: 'node -e "process.exit(0)"' });
    const passGateRes = passGateFx.run(['patch', '--gate', '-m', 'Gated bump']);
    assert.equal(passGateRes.status, 0, passGateRes.stderr);
    assert.equal(JSON.parse(passGateFx.readState().pluginRaw).version, '0.1.1');
    assert.equal(JSON.parse(passGateFx.readState().pkgRaw).version, '0.1.1');

    // 6. A failed changelog rename rolls back both manifest writes.
    const rollbackFx = makeFixture();
    const files = [path.join('.codex-plugin', 'plugin.json'), 'package.json', 'CHANGELOG.md'];
    const originalFiles = new Map(files.map(file => [file, fs.readFileSync(path.join(rollbackFx.dir, file))]));
    const shimName = 'fail-changelog-rename.cjs';
    fs.writeFileSync(path.join(rollbackFx.dir, shimName), `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const renameSync = fs.renameSync;
fs.renameSync = (source, destination) => {
  if (destination.endsWith('CHANGELOG.md')) {
    for (const file of [path.join('.codex-plugin', 'plugin.json'), 'package.json']) {
      const manifestPath = path.join(path.dirname(destination), file);
      assert.equal(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).version, '0.1.1', file);
    }
    throw new Error('injected CHANGELOG.md rename failure');
  }
  return renameSync(source, destination);
};
`, 'utf8');

    const rollbackRes = rollbackFx.run(['patch'], { NODE_OPTIONS: `--require "${path.join(rollbackFx.dir, shimName)}"` });
    assert.equal(rollbackRes.status, 1, rollbackRes.stderr);
    assert.match(rollbackRes.stderr, /injected CHANGELOG\.md rename failure/);
    assert.match(rollbackRes.stderr, /restored all modified files/);
    for (const [file, original] of originalFiles) {
      assert.deepEqual(fs.readFileSync(path.join(rollbackFx.dir, file)), original, `${file} bytes changed`);
    }

    // 7. --tag commits the three files and creates an annotated tag; it refuses an existing tag.
    // The fixture repository ignores the user's git config, so no signing key or identity is needed.
    const gitEnv = {
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    };
    const tagFx = makeFixture();
    const git = (...args) => {
      const res = spawnSync('git', args, { cwd: tagFx.dir, encoding: 'utf8', env: { ...process.env, ...gitEnv } });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout.trim();
    };
    git('init', '-q');
    fs.writeFileSync(path.join(tagFx.dir, 'other.txt'), 'Tracked\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');

    const tagDry = tagFx.run(['patch', '--tag', '--dry-run'], gitEnv);
    assert.equal(tagDry.status, 0, tagDry.stderr);
    assert.match(tagDry.stdout, /would commit "Release 0\.1\.1" and tag v0\.1\.1/);
    assert.equal(git('tag', '-l'), '');

    // With ALLOW_DIRTY=1, the user's other edits stay out of the release commit.
    const other = path.join(tagFx.dir, 'other.txt');
    fs.appendFileSync(other, 'Not part of the release\n');
    const tagRes = tagFx.run(['patch', '--tag'], { ...gitEnv, ALLOW_DIRTY: '1' });
    assert.equal(tagRes.status, 0, tagRes.stderr);
    assert.equal(git('status', '--porcelain'), 'M other.txt');
    git('checkout', '-q', '--', 'other.txt');
    assert.equal(JSON.parse(tagFx.readState().pluginRaw).version, '0.1.1');
    assert.equal(git('log', '-1', '--format=%s'), 'Release 0.1.1');
    assert.deepEqual(git('show', '--name-only', '--format=', 'HEAD').split('\n').sort(),
      ['.codex-plugin/plugin.json', 'CHANGELOG.md', 'package.json']);
    assert.match(tagRes.stdout, /git push --atomic origin HEAD v0\.1\.1/);
    assert.equal(git('cat-file', '-t', 'v0.1.1'), 'tag');
    assert.equal(git('rev-parse', 'v0.1.1^{commit}'), git('rev-parse', 'HEAD'));
    assert.equal(git('status', '--porcelain'), '');

    // A commit that fails, a Ctrl-C while git waits or a closed terminal leaves everything as it was, the user's own edits included.
    fs.appendFileSync(path.join(tagFx.dir, 'CHANGELOG.md'), 'An edit of the user\n');
    const state = () => ({ files: tagFx.readState(), status: git('status', '--porcelain'), head: git('rev-parse', 'HEAD'), tags: git('tag', '-l') });
    const before = state();
    const hook = path.join(tagFx.dir, '.git', 'hooks', 'pre-commit');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    for (const command of ['exit 1', 'kill -INT 0', 'kill -HUP 0']) {
      fs.writeFileSync(hook, `#!/bin/sh\necho the reason >&2\n${command}\n`, { mode: 0o755 });
      const failed = tagFx.run(['patch', '--tag'], { ...gitEnv, ALLOW_DIRTY: '1' });
      assert.equal(failed.status, 1, command);
      assert.match(failed.stderr, /^the reason$[^]*git commit failed\); restored all modified files/m);
      assert.deepEqual(state(), before, command);
    }
    fs.rmSync(hook);

    git('tag', '-a', '-m', 'taken', 'v0.1.2');
    for (const args of [['patch', '--tag'], ['patch', '--tag', '--dry-run']]) {
      const taken = tagFx.run(args, { ...gitEnv, ALLOW_DIRTY: '1' });
      assert.equal(taken.status, 1, args.join(' '));
      assert.match(taken.stderr, /tag v0\.1\.2 already exists/);
    }
    assert.deepEqual(state().files, before.files);
    git('tag', '-d', 'v0.1.2');

    // The release is committed but the tag cannot be signed, or Ctrl-C ends the signing: say how to finish it.
    git('config', 'tag.gpgSign', 'true');
    const gpg = path.join(tagFx.dir, '.git', 'gpg.sh');
    fs.writeFileSync(gpg, '#!/bin/sh\nkill -INT 0\n', { mode: 0o755 });
    for (const [version, program] of [['0.1.2', 'false'], ['0.1.3', gpg]]) {
      git('config', 'gpg.program', program);
      const untagged = tagFx.run(['patch', '--tag'], { ...gitEnv, ALLOW_DIRTY: '1' });
      assert.equal(untagged.status, 1, untagged.stderr);
      assert.ok(untagged.stderr.endsWith(`"Release ${version}" is committed but not tagged. Finish with: git -C "${tagFx.dir}" tag -s -m "Release ${version}" v${version}\n`), untagged.stderr);
      assert.doesNotMatch(untagged.stdout, /git push/);
      assert.equal(git('log', '-1', '--format=%s'), `Release ${version}`);
    }

    // A signal after git has made the commit undoes nothing, and the tag follows.
    git('config', 'tag.gpgSign', 'false');
    const postCommit = path.join(path.dirname(hook), 'post-commit');
    fs.appendFileSync(other, 'Not part of the release\n');
    for (const [signal, version] of [['INT', '0.1.4'], ['TERM', '0.1.5'], ['HUP', '0.1.6']]) {
      fs.writeFileSync(postCommit, `#!/bin/sh\nkill -${signal} 0\n`, { mode: 0o755 });
      const late = tagFx.run(['patch', '--tag'], { ...gitEnv, ALLOW_DIRTY: '1' });
      assert.equal(late.status, 0, late.stderr);
      assert.equal(JSON.parse(tagFx.readState().pkgRaw).version, version);
      assert.equal(git('describe', '--exact-match'), 'v' + version);
      assert.equal(git('status', '--porcelain'), 'M other.txt');
    }
    git('checkout', '-q', '--', 'other.txt');
    fs.rmSync(postCommit);

    // Where commits are signed, so is the tag. A stand-in signs here, so no key is needed.
    git('config', 'commit.gpgSign', 'yes');
    fs.writeFileSync(gpg, '#!/bin/sh\ncat > /dev/null\nprintf "\\n[GNUPG:] SIG_CREATED \\n" >&2\necho stand-in signature\n');
    // A Ctrl-C between two writes does not leave the version files half changed: the release goes on.
    const shim = path.join(tagFx.dir, '.git', 'interrupt.js');
    fs.writeFileSync(shim, `const fs = require('fs'), rename = fs.renameSync;
fs.renameSync = (...args) => { rename(...args); fs.renameSync = rename; process.kill(process.pid, 'SIGINT'); };\n`);
    const signed = tagFx.run(['patch', '--tag'], { ...gitEnv, NODE_OPTIONS: `--require "${shim}"` });
    assert.equal(signed.status, 0, signed.stderr);
    assert.match(git('cat-file', 'tag', 'v0.1.7'), /^stand-in signature$/m);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
