import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { HELP, main, parseArgs } from './main.js';
import { isRecord } from './types.js';
import { installIsolatedTmpDir, withProcessEnv } from '../test/helpers/gate-test.js';
import { commitAll, git, withTempRepo, writeRepoFile } from '../test/helpers/temp-repo.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OWN_PACKAGE_JSON = path.join(REPO_ROOT, 'package.json');
const README_PATH = path.join(REPO_ROOT, 'README.md');
const CHANGELOG_PATH = path.join(REPO_ROOT, 'CHANGELOG.md');
const TSC_BIN = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

function readOwnPackageVersion(): string {
  const parsed: unknown = JSON.parse(fs.readFileSync(OWN_PACKAGE_JSON, 'utf8'));
  if (!isRecord(parsed) || typeof parsed.version !== 'string' || parsed.version.trim() === '') {
    throw new Error(`missing version in ${OWN_PACKAGE_JSON}`);
  }
  return parsed.version.trim();
}

async function runCli(argv: readonly string[], cwd = '/tmp') {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await main(argv, cwd, {
    stdout: { write(text) { stdout.push(text); } },
    stderr: { write(text) { stderr.push(text); } },
  });
  return { code, stdout: stdout.join(''), stderr: stderr.join('') };
}

function compileDistInto(distDir: string): void {
  const compiled = spawnSync(
    process.execPath,
    [TSC_BIN, '-p', path.join(REPO_ROOT, 'tsconfig.build.json'), '--outDir', distDir],
    { encoding: 'utf8' },
  );
  if (compiled.status !== 0) {
    throw new Error(`tsc failed (${String(compiled.status)}): ${compiled.stdout}${compiled.stderr}`);
  }
}

function findNewestChangelogAddedSection(changelog: string): string {
  const normalized = changelog.replace(/\r\n/g, '\n');
  const headers = [...normalized.matchAll(/^## \[[^\]]+\].*$/gm)];

  for (let i = 0; i < headers.length; i += 1) {
    const header = headers[i];
    if (header?.index === undefined) {
      continue;
    }
    const bodyStart = header.index + header[0].length;
    const nextHeader = headers[i + 1];
    const bodyEnd = nextHeader?.index ?? normalized.length;
    const body = normalized.slice(bodyStart, bodyEnd);

    const hasEntries = body.split('\n').some((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !trimmed.startsWith('### ');
    });
    if (!hasEntries) {
      continue;
    }

    const addedHeader = /^### Added[ \t]*$/m.exec(body);
    if (addedHeader === null) {
      return '';
    }
    const afterAdded = body.slice(addedHeader.index + addedHeader[0].length);
    const nextSubheading = /^### /m.exec(afterAdded);
    return nextSubheading === null ? afterAdded : afterAdded.slice(0, nextSubheading.index);
  }

  return '';
}

describe('parseArgs', () => {
  it('returns run with no args', () => {
    expect(parseArgs([])).toEqual({ kind: 'run' });
  });

  it('parses --config and --cwd', () => {
    expect(parseArgs(['--cwd', '/tmp/repo', '--config', 'heimdall.config.json'])).toEqual({
      kind: 'run',
      cwd: '/tmp/repo',
      configPath: 'heimdall.config.json',
    });
    expect(parseArgs(['--cwd=/tmp/repo', '--config=heimdall.config.json'])).toEqual({
      kind: 'run',
      cwd: '/tmp/repo',
      configPath: 'heimdall.config.json',
    });
  });

  it('parses --allow-wide', () => {
    expect(parseArgs(['--allow-wide'])).toEqual({ kind: 'run', allowWide: true });
    expect(parseArgs(['--cwd', '/tmp/repo', '--allow-wide'])).toEqual({
      kind: 'run',
      cwd: '/tmp/repo',
      allowWide: true,
    });
  });

  it('parses --base and --base=', () => {
    expect(parseArgs(['--base', 'feat/x'])).toEqual({ kind: 'run', baseRef: 'feat/x' });
    expect(parseArgs(['--base=origin/main'])).toEqual({ kind: 'run', baseRef: 'origin/main' });
  });

  it('requires a value for --base', () => {
    expect(parseArgs(['--base'])).toEqual({ kind: 'error', reason: '--base requires a ref' });
    expect(parseArgs(['--base='])).toEqual({ kind: 'error', reason: '--base requires a ref' });
    expect(parseArgs(['--base', '--allow-wide'])).toEqual({
      kind: 'error',
      reason: '--base requires a ref',
    });
  });

  it('returns help', () => {
    expect(parseArgs(['--help']).kind).toBe('help');
  });

  it('unknown arguments are a GATE ERROR payload', () => {
    const parsed = parseArgs(['--banana']);
    expect(parsed).toEqual({ kind: 'error', reason: 'unknown argument: --banana' });
  });

  it('requires a value for --config', () => {
    const parsed = parseArgs(['--config']);
    expect(parsed.kind).toBe('error');
  });

  it('requires a value for --cwd', () => {
    expect(parseArgs(['--cwd']).kind).toBe('error');
  });

  it('rejects an empty --cwd=', () => {
    const parsed = parseArgs(['--cwd=']);
    expect(parsed).toEqual({ kind: 'error', reason: '--cwd requires a path' });
  });

  it('rejects --cwd when the next token is another flag', () => {
    const parsed = parseArgs(['--cwd', '--config', 'x.json']);
    expect(parsed).toEqual({ kind: 'error', reason: '--cwd requires a path' });
  });

  it('parses --node-heap in space and = forms', () => {
    expect(parseArgs(['--node-heap', '8192'])).toEqual({ kind: 'run', nodeHeapMb: 8192 });
    expect(parseArgs(['--node-heap=8192'])).toEqual({ kind: 'run', nodeHeapMb: 8192 });
  });

  it('rejects missing, empty, non-integer, or non-positive --node-heap values', () => {
    for (const argv of [
      ['--node-heap'],
      ['--node-heap='],
      ['--node-heap', ''],
      ['--node-heap', '   '],
      ['--node-heap', '--allow-wide'],
      ['--node-heap', '0'],
      ['--node-heap=0'],
      ['--node-heap', '-1'],
      ['--node-heap=-1'],
      ['--node-heap', '4.5'],
      ['--node-heap=4.5'],
      ['--node-heap', 'abc'],
      ['--node-heap=8192mb'],
      ['--node-heap=1e4'],
    ]) {
      expect(parseArgs(argv).kind).toBe('error');
    }
  });

  it('documents --node-heap in HELP', () => {
    expect(HELP).toContain('--node-heap <mb>');
    expect(HELP).toContain('HEIMDALL_NODE_HEAP_MB');
  });
});

describe('main', () => {
  it('prints help and exits 0', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await main(['--help'], '/tmp', {
      stdout: { write(text) { stdout.push(text); } },
      stderr: { write(text) { stderr.push(text); } },
    });
    expect(code).toBe(0);
    expect(stdout.join('')).toBe(HELP);
    expect(stderr).toEqual([]);
  });

  it('runs the gate in a temp repo and prints GREEN', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      writeRepoFile(
        repo,
        'heimdall.config.json',
        JSON.stringify({
          steps: { tests: { command: `${process.execPath} -e "process.exit(0)"` } },
        }),
      );
      commitAll(repo, 'init');
      const stdout: string[] = [];
      const code = await main(['--base', 'main'], repo, {
        stdout: { write(text) { stdout.push(text); } },
        stderr: { write() {} },
      });
      expect(code).toBe(0);
      const text = stdout.join('');
      expect(text.indexOf('base:')).toBeGreaterThan(-1);
      expect(text.indexOf('base:')).toBeLessThan(text.indexOf('HEIMDALL SUMMARY'));
      expect(text.indexOf('merge-base:')).toBeLessThan(text.indexOf('HEIMDALL SUMMARY'));
      expect(text.indexOf('changed files:')).toBeLessThan(text.indexOf('HEIMDALL SUMMARY'));
      expect(text).toMatch(/base:\s+main \(from --base\)/);
      expect(text).toContain(`head:     ${git(repo, ['rev-parse', 'HEAD']).trim()}`);
      expect(text).toMatch(/GREEN/);
    });
  });

  it('unknown flags exit 2 as GATE ERROR', async () => {
    const ran = await runCli(['--nope']);
    expect(ran.code).toBe(2);
    expect(ran.stderr).toMatch(/^GATE ERROR:/);
  });

  it('invalid --node-heap exits 2 as GATE ERROR', async () => {
    const ran = await runCli(['--node-heap', '0']);
    expect(ran.code).toBe(2);
    expect(ran.stderr).toMatch(/^GATE ERROR:.*--node-heap/);
  });

  it('passes --node-heap to child commands and reports the active limit in the summary', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      writeRepoFile(
        repo,
        'heimdall.config.json',
        JSON.stringify({
          steps: {
            tests: {
              command: `${process.execPath} -e "if ((process.env.NODE_OPTIONS || '').includes('--max-old-space-size=8192')) process.exit(0); process.exit(1);"`,
            },
          },
        }),
      );
      commitAll(repo, 'init');
      await withProcessEnv({}, async () => {
        const stdout: string[] = [];
        const code = await main(['--base', 'main', '--node-heap=8192'], repo, {
          stdout: { write(text) { stdout.push(text); } },
          stderr: { write() {} },
        });
        expect(code).toBe(0);
        expect(stdout.join('')).toContain('node-heap: 8192 MB (from --node-heap)');
      }, ['NODE_OPTIONS', 'HEIMDALL_NODE_HEAP_MB']);
    });
  });
});

describe('--version and -v', () => {
  installIsolatedTmpDir();

  it('CONTRACT: parses --version and -v like --help', () => {
    expect(parseArgs(['--version'])).toEqual({ kind: 'version' });
    expect(parseArgs(['-v'])).toEqual({ kind: 'version' });
    expect(parseArgs(['--cwd', '/tmp/repo', '--version'])).toEqual({ kind: 'version' });
    expect(parseArgs(['--version', '--banana'])).toEqual({ kind: 'version' });
    expect(parseArgs(['-v', '--banana'])).toEqual({ kind: 'version' });
    expect(parseArgs(['--help', '--version'])).toEqual({ kind: 'help' });
    expect(parseArgs(['--version', '--help'])).toEqual({ kind: 'version' });
    expect(parseArgs(['--cwd', '-v'])).toEqual({ kind: 'error', reason: '--cwd requires a path' });
    expect(parseArgs(['--version=1'])).toEqual({
      kind: 'error',
      reason: 'unknown argument: --version=1',
    });
    expect(parseArgs(['-V'])).toEqual({ kind: 'error', reason: 'unknown argument: -V' });
  });

  async function expectVersionFlags(cwd: string, expectedVersion: string): Promise<void> {
    for (const flag of ['--version', '-v'] as const) {
      const ran = await runCli([flag], cwd);
      expect(ran.code).toBe(0);
      expect(ran.stdout).toBe(`${expectedVersion}\n`);
      expect(ran.stderr).toBe('');
    }
  }

  it('CONTRACT: prints <version>\\n and exits 0 for --version and -v without loading config, touching git, reserving ports, or running setup/steps/teardown', async () => {
    const expectedVersion = readOwnPackageVersion();
    const isolatedTmp = os.tmpdir();

    // Nonexistent cwd: proves neither git nor config loading runs.
    await expectVersionFlags(path.join(isolatedTmp, 'does-not-exist'), expectedVersion);
    expect(fs.readdirSync(isolatedTmp)).toEqual([]);

    // Repo with sentinel setup/steps/teardown commands and a corrupt config: neither runs nor loads.
    await withTempRepo(async (repo) => {
      const sentinel = path.join(repo, 'should-not-run.txt');
      const touchCmd = `${process.execPath} -e ${JSON.stringify(
        `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'ran');`,
      )}`;
      writeRepoFile(
        repo,
        'heimdall.config.json',
        JSON.stringify({
          setup: [touchCmd],
          steps: { tests: { command: touchCmd } },
          teardown: [touchCmd],
        }),
      );
      commitAll(repo, 'init');

      await expectVersionFlags(repo, expectedVersion);
      expect(fs.existsSync(sentinel)).toBe(false);

      writeRepoFile(repo, 'heimdall.config.json', '{corrupt-config');
      await expectVersionFlags(repo, expectedVersion);
    });

    const entries = fs.readdirSync(isolatedTmp);
    expect(entries.some((name) => name === 'heimdall-ports' || name.startsWith('heimdall-run-'))).toBe(false);
  });

  it('CONTRACT: reads Heimdall package.json rather than a cwd package.json with a different version', async () => {
    const expectedVersion = readOwnPackageVersion();
    const otherCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-other-pkg-'));
    fs.writeFileSync(
      path.join(otherCwd, 'package.json'),
      JSON.stringify({ name: 'other-repo', version: '99.88.77' }),
    );
    expect(expectedVersion).not.toBe('99.88.77');
    await expectVersionFlags(otherCwd, expectedVersion);
  });

  it('CONTRACT: missing, unreadable, or invalid package.json exits 2 as GATE ERROR, not a crash', async () => {
    const cases: ReadonlyArray<{ readonly label: string; readonly mock: () => string }> = [
      {
        label: 'ENOENT',
        mock: () => {
          throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
        },
      },
      {
        label: 'EACCES',
        mock: () => {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        },
      },
      { label: 'invalid JSON', mock: () => '{not-json' },
      { label: 'missing version', mock: () => '{"name":"@kahlstrom/heimdall"}' },
      { label: 'blank version', mock: () => '{"version":"   "}' },
    ];

    for (const entry of cases) {
      const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(() => entry.mock());
      try {
        const ran = await runCli(['--version'], os.tmpdir());
        expect(ran.code, entry.label).toBe(2);
        expect(ran.stdout, entry.label).toBe('');
        expect(ran.stderr, entry.label).toMatch(/^GATE ERROR:.*package\.json/);
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('CONTRACT: compiled dist/cli.js reads package.json relative to dist/ (not cwd or hardcoded) and exits 2 when missing or invalid', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-dist-version-'));
    const pkgDir = path.join(tmpRoot, 'pkg');
    const distDir = path.join(pkgDir, 'dist');
    const otherCwd = path.join(tmpRoot, 'target-repo');
    const childTmp = path.join(tmpRoot, 'child-tmp');
    fs.mkdirSync(otherCwd, { recursive: true });
    fs.mkdirSync(childTmp, { recursive: true });
    fs.writeFileSync(
      path.join(otherCwd, 'package.json'),
      JSON.stringify({ name: 'target-repo', version: '99.88.77' }),
    );
    compileDistInto(distDir);
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(pkgDir, 'node_modules'));

    const cliJs = path.join(distDir, 'cli.js');
    const pkgJson = path.join(pkgDir, 'package.json');
    const runDist = (argv: readonly string[]) =>
      spawnSync(process.execPath, [cliJs, ...argv], {
        cwd: otherCwd,
        encoding: 'utf8',
        env: { ...process.env, TMPDIR: childTmp },
      });

    // Installed package version is read from pkgDir/package.json, not hardcoded and not otherCwd/package.json.
    fs.writeFileSync(
      pkgJson,
      JSON.stringify({ name: '@kahlstrom/heimdall', type: 'module', version: '7.6.5-test' }),
    );
    for (const flag of ['--version', '-v'] as const) {
      const ran = runDist([flag]);
      expect(ran.stderr).toBe('');
      expect(ran.status).toBe(0);
      expect(ran.stdout).toBe('7.6.5-test\n');
    }
    expect(fs.readdirSync(childTmp)).toEqual([]);

    // Valid package.json with missing version is a GATE ERROR (exit 2).
    fs.writeFileSync(
      pkgJson,
      JSON.stringify({ name: '@kahlstrom/heimdall', type: 'module' }),
    );
    const noVersionRan = runDist(['--version']);
    expect(noVersionRan.status).toBe(2);
    expect(noVersionRan.stdout).toBe('');
    expect(noVersionRan.stderr).toMatch(/^GATE ERROR:.*package\.json/);

    // Keep ESM resolution inside dist/ so Node boots dist/cli.js even when pkgDir/package.json is corrupt or absent.
    fs.writeFileSync(path.join(distDir, 'package.json'), '{"type":"module"}');

    // Invalid JSON in pkgDir/package.json is a GATE ERROR (exit 2), not a crash.
    fs.writeFileSync(pkgJson, '{corrupt');
    const invalidRan = runDist(['--version']);
    expect(invalidRan.status).toBe(2);
    expect(invalidRan.stdout).toBe('');
    expect(invalidRan.stderr).toMatch(/^GATE ERROR:.*package\.json/);

    // Missing pkgDir/package.json is a GATE ERROR (exit 2), not a crash.
    fs.rmSync(pkgJson);
    const missingRan = runDist(['--version']);
    expect(missingRan.status).toBe(2);
    expect(missingRan.stdout).toBe('');
    expect(missingRan.stderr).toMatch(/^GATE ERROR:.*package\.json/);
  });

  it('CONTRACT: documents -v and --version in HELP, README CLI flags (usage line and flag table), and CHANGELOG', () => {
    const helpUsageLine = HELP.split('\n')[0] ?? '';
    expect(helpUsageLine).toContain('-v');
    expect(helpUsageLine).toContain('--version');
    expect(HELP).toContain('-v, --version');

    const readme = fs.readFileSync(README_PATH, 'utf8');
    const cliFlagsSection = readme.split('## CLI flags')[1]?.split('\n## ')[0] ?? '';
    const usageBlock = cliFlagsSection.match(/```text\n([\s\S]*?)```/)?.[1] ?? '';
    expect(usageBlock).toContain('-v');
    expect(usageBlock).toContain('--version');
    expect(cliFlagsSection).toMatch(/\|\s*`-v`,\s*`--version`\s*\|/);
    expect(cliFlagsSection).toContain('Unknown flags are a GATE ERROR.');

    const changelog = fs.readFileSync(CHANGELOG_PATH, 'utf8');
    const addedSection = findNewestChangelogAddedSection(changelog);
    expect(addedSection).toContain('-v');
    expect(addedSection).toContain('--version');
  });

  it('GUARD: finds the newest non-empty CHANGELOG Added section whether in [Unreleased] or a released version', () => {
    const releaseEntry = '- `-v` / `--version` CLI flag.\n';
    const otherEntry = '- Export `HEIMDALL_BASE_REF`.\n';
    const olderRelease = '## [0.6.0] - 2026-11-30\n\n### Added\n\n- Older feature.\n';

    // Empty [Unreleased] above a released section finds the newest release's Added list.
    const released = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '## [0.7.0] - 2026-12-01',
      '',
      '### Added',
      '',
      releaseEntry + otherEntry,
      '### Changed',
      '',
      '- Unrelated change.',
      '',
      olderRelease,
    ].join('\n');
    const releasedAdded = findNewestChangelogAddedSection(released);
    expect(releasedAdded).toContain('-v');
    expect(releasedAdded).toContain('--version');
    expect(releasedAdded).not.toContain('Unrelated change.');
    expect(releasedAdded).not.toContain('Older feature.');

    // [Unreleased] with only empty subheadings is treated as absent of entries.
    const emptySubheading = `# Changelog\n\n## [Unreleased]\n\n### Added\n\n## [0.7.0] - 2026-12-01\n\n### Added\n\n${releaseEntry}`;
    const emptySubheadingAdded = findNewestChangelogAddedSection(emptySubheading);
    expect(emptySubheadingAdded).toContain('-v');
    expect(emptySubheadingAdded).toContain('--version');

    // Absent [Unreleased] starts directly at the newest release section.
    const noUnreleased = `# Changelog\n\n## [0.7.0] - 2026-12-01\n\n### Added\n\n${releaseEntry}`;
    const noUnreleasedAdded = findNewestChangelogAddedSection(noUnreleased);
    expect(noUnreleasedAdded).toContain('-v');
    expect(noUnreleasedAdded).toContain('--version');

    // Removing the entry from the newest section makes the check fail.
    const withoutFlag = released.replace(releaseEntry, '');
    const withoutFlagAdded = findNewestChangelogAddedSection(withoutFlag);
    expect(withoutFlagAdded).not.toContain('-v');
    expect(withoutFlagAdded).not.toContain('--version');

    // A non-empty newest section without Added does not fall through to an older release.
    const newerChangedOnly = `# Changelog\n\n## [Unreleased]\n\n### Changed\n\n- Newer change.\n\n## [0.7.0] - 2026-12-01\n\n### Added\n\n${releaseEntry}`;
    expect(findNewestChangelogAddedSection(newerChangedOnly)).toBe('');
  });

  it('GUARD: keeps existing flag behavior and unknown flags as GATE ERROR intact', async () => {
    for (const flag of ['-h', '--help'] as const) {
      expect(parseArgs([flag])).toEqual({ kind: 'help' });
      const ran = await runCli([flag], os.tmpdir());
      expect(ran.code).toBe(0);
      expect(ran.stdout).toBe(HELP);
      expect(ran.stderr).toBe('');
    }

    expect(
      parseArgs([
        '--cwd',
        '/tmp/repo',
        '--config',
        'heimdall.config.json',
        '--base',
        'main',
        '--allow-wide',
        '--node-heap',
        '4096',
      ]),
    ).toEqual({
      kind: 'run',
      cwd: '/tmp/repo',
      configPath: 'heimdall.config.json',
      baseRef: 'main',
      allowWide: true,
      nodeHeapMb: 4096,
    });

    for (const badFlag of ['--unknown-flag', '-x'] as const) {
      expect(parseArgs([badFlag])).toEqual({ kind: 'error', reason: `unknown argument: ${badFlag}` });
      const ran = await runCli([badFlag], os.tmpdir());
      expect(ran.code).toBe(2);
      expect(ran.stdout).toBe('');
      expect(ran.stderr).toBe(`GATE ERROR: unknown argument: ${badFlag}\n`);
    }

    const readme = fs.readFileSync(README_PATH, 'utf8');
    const cliFlagsSection = readme.split('## CLI flags')[1]?.split('\n## ')[0] ?? '';
    expect(cliFlagsSection).toMatch(/\|\s*`-h`,\s*`--help`\s*\|/);
    expect(cliFlagsSection).toContain('Unknown flags are a GATE ERROR.');
  });
});
