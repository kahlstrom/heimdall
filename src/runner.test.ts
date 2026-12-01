import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { startGateCli } from './cli-start.js';
import {
  BASE_REF_ENV,
  CONFIG_DIR_ENV,
  DEPRECATED_CONFIG_WARNING,
  LEGACY_CONFIG_DIR_ENV,
  LEGACY_TMP_ENV,
  MERGE_BASE_ENV,
  PORT_ENV,
  PORT_ENV_PREFIX,
  RUN_ID_ENV,
  TMP_ENV,
} from './config.js';
import { runActiveCleanups, runCommand as realRunCommand, type RunCommandOptions } from './command.js';
import { formatFinding, formatReport } from './report.js';
import { runGate } from './runner.js';
import { DEFAULT_STEP_TIMEOUT_MS } from './types.js';
import {
  commandResult as result,
  failFindings,
  installIsolatedTmpDir,
  posixShellQuote,
  withFakeBinOnPath,
  withProcessEnv,
  withTempGateHome,
  writeHomeGateConfig,
} from '../test/helpers/gate-test.js';
import { atomicPidFileSnippet, atomicPidSnippet, isProcessAlive, nodeCommand, waitForFile } from '../test/helpers/process.js';
import { addWorktree, commitAll, git, withTempRepo, writeRepoFile } from '../test/helpers/temp-repo.js';

type MaterializeSpyState = {
  calls: number;
  failError: string | undefined;
  reset(): void;
};

const materializeSpy = vi.hoisted((): MaterializeSpyState => ({
  calls: 0,
  failError: undefined,
  reset() {
    this.calls = 0;
    this.failError = undefined;
  },
}));

vi.mock('./git.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./git.js')>();
  return {
    ...actual,
    materializeCommit: async (
      ...args: Parameters<typeof actual.materializeCommit>
    ): ReturnType<typeof actual.materializeCommit> => {
      materializeSpy.calls += 1;
      if (materializeSpy.failError !== undefined) {
        return { ok: false, error: materializeSpy.failError };
      }
      return actual.materializeCommit(...args);
    },
  };
});

const PASSING_TESTS_CONFIG = { steps: { tests: { command: 'npm test' } } };

installIsolatedTmpDir();

function writeGateConfig(repo: string, raw: unknown, rel = 'heimdall.config.json'): void {
  writeRepoFile(repo, rel, `${JSON.stringify(raw)}\n`);
}

async function seededRepo(
  fn: (repo: string) => Promise<void>,
  gateConfig: unknown | null = PASSING_TESTS_CONFIG,
): Promise<void> {
  await withTempRepo(async (repo) => {
    writeRepoFile(repo, 'src/legacy.ts', 'const leftover = 1;\n');
    if (gateConfig !== null) {
      writeGateConfig(repo, gateConfig);
    }
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'feat']);
    writeRepoFile(repo, 'src/new.ts', 'export const value = 1;\n');
    commitAll(repo, 'feat');
    await fn(repo);
  });
}

function mockPass() {
  return { runCommand: async () => result({ exitCode: 0, stdout: 'ok\n' }) };
}

const PROTECTED_SECRET_CONFIG = {
  steps: { tests: { command: 'npm test' } },
  protectedPaths: ['src/secret.ts'],
};

async function featFile(
  config: unknown,
  rel: string,
  contents: string,
  fn: (repo: string) => Promise<void>,
): Promise<void> {
  await withTempRepo(async (repo) => {
    writeGateConfig(repo, config);
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'feat']);
    writeRepoFile(repo, rel, contents);
    commitAll(repo, 'feat');
    await fn(repo);
  });
}

async function withProtectedSecretRepo(
  afterFeat: (repo: string) => void,
  fn: (repo: string) => Promise<void>,
  commitMessage: string,
): Promise<void> {
  await withTempRepo(async (repo) => {
    writeGateConfig(repo, PROTECTED_SECRET_CONFIG);
    writeRepoFile(repo, 'src/secret.ts', 'export const secret = 1;\n');
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'feat']);
    afterFeat(repo);
    commitAll(repo, commitMessage);
    await fn(repo);
  });
}

function expectSameFile(actual: string | undefined, expected: string): void {
  expect(actual).toBeDefined();
  if (actual === undefined) {
    return;
  }
  expect(fs.realpathSync(actual)).toBe(fs.realpathSync(expected));
}

/**
 * Shim that fails `--git-common-dir` and forwards every other invocation to
 * the real git. Proves `--config` does not depend on home-config name lookup.
 */
function gitCommonDirBlockingShim(): string {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  return `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--git-common-dir" ]; then
    echo "git-common-dir blocked" >&2
    exit 1
  fi
done
exec ${posixShellQuote(realGit)} "$@"
`;
}

async function withLoosenedConfig(
  fn: (outcome: Awaited<ReturnType<typeof runGate>>) => void,
  allowConfigChange = false,
): Promise<void> {
  await withTempRepo(async (repo) => {
    writeGateConfig(repo, PASSING_TESTS_CONFIG);
    commitAll(repo, 'base');
    git(repo, ['checkout', '-q', '-b', 'feat']);
    writeGateConfig(repo, { steps: { tests: { command: 'npm test', enabled: false }, 'line-checks': true } });
    commitAll(repo, 'edit config');
    const overrides = allowConfigChange ? { HEIMDALL_ALLOW_CONFIG_CHANGE: '1' } : {};
    const unset = allowConfigChange
      ? ['GATE_ALLOW_CONFIG_CHANGE']
      : ['HEIMDALL_ALLOW_CONFIG_CHANGE', 'GATE_ALLOW_CONFIG_CHANGE'];
    await withProcessEnv(overrides, async () => {
      fn(await runGate({ cwd: repo }));
    }, unset);
  });
}

describe('runGate exit codes', () => {
  it('returns GATE ERROR outside a git repo', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-nogit-'));
    try {
      const outcome = await runGate({ cwd: dir });
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toMatch(/not a git repository/);
        expect(outcome.headSha).toBeUndefined();
      }
      expect(formatReport(outcome)).not.toMatch(/^head:/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits the head summary line when the repo has no commits', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, PASSING_TESTS_CONFIG);
      const outcome = await runGate({ cwd: repo, ...mockPass() });
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      expect(outcome.headSha).toBeUndefined();
      expect(formatReport(outcome)).not.toMatch(/^head:/m);
    });
  });

  it('returns green when every enabled step passes', async () => {
    await seededRepo(async (repo) => {
      const outcome = await runGate({ cwd: repo, ...mockPass() });
      expect(outcome.kind).toBe('green');
      expect(outcome.exitCode).toBe(0);
      expectSameFile(outcome.configPath, path.join(repo, 'heimdall.config.json'));
      const headSha = git(repo, ['rev-parse', 'HEAD']).trim();
      expect(outcome.headSha).toBe(headSha);
      expect(formatReport(outcome)).toContain(`head:     ${headSha}`);
    });
  });

  it('returns red for a new lint finding and ignores legacy ones', async () => {
    await seededRepo(async (repo) => {
      const eslintJson = JSON.stringify([
        {
          filePath: `${repo}/src/legacy.ts`,
          messages: [{ line: 1, ruleId: 'no-unused-vars', message: 'legacy', severity: 2 }],
        },
        {
          filePath: `${repo}/src/new.ts`,
          messages: [{ line: 1, ruleId: 'eqeqeq', message: 'use ===', severity: 2 }],
        },
      ]);
      const outcome = await runGate({
        cwd: repo,
        runCommand: async () => result({ exitCode: 1, stdout: eslintJson }),
      });
      expect(outcome.kind).toBe('red');
      expect(outcome.exitCode).toBe(1);
      const headSha = git(repo, ['rev-parse', 'HEAD']).trim();
      expect(outcome.headSha).toBe(headSha);
      expect(formatReport(outcome)).toContain(`head:     ${headSha}`);
      const findings = failFindings(outcome);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.file).toMatch(/src\/new\.ts$/);
      expect(findings[0]?.rule).toBe('eqeqeq');
    }, { steps: { eslint: { command: 'npx eslint -f json' } } });
  });

  it('returns green when lint findings are only in untouched files', async () => {
    await seededRepo(async (repo) => {
      const eslintJson = JSON.stringify([
        {
          filePath: `${repo}/src/legacy.ts`,
          messages: [{ line: 1, ruleId: 'no-unused-vars', message: 'legacy', severity: 2 }],
        },
      ]);
      const outcome = await runGate({
        cwd: repo,
        runCommand: async () => result({ exitCode: 1, stdout: eslintJson }),
      });
      expect(outcome.kind).toBe('green');
      expect(outcome.exitCode).toBe(0);
    }, { steps: { eslint: { command: 'npx eslint -f json' } } });
  });

  it('returns GATE ERROR for a missing tool', async () => {
    await seededRepo(async (repo) => {
      const outcome = await runGate({
        cwd: repo,
        runCommand: async () =>
          result({
            exitCode: null,
            stdout: '',
            spawnError: "spawn not-a-real-gate-tool ENOENT",
          }),
      });
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toMatch(/not found|ENOENT/);
        expect(outcome.reason).not.toMatch(/src\/new/);
      }
    }, { steps: { tests: { command: 'not-a-real-gate-tool' } } });
  });

  it('returns GATE ERROR for a missing binary (exit 127) naming the step', async () => {
    await seededRepo(async (repo) => {
      const outcome = await runGate({
        cwd: repo,
        runCommand: async () => result({ exitCode: 127, stderr: 'command not found' }),
      });
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toBe(
          'tests: command not found (exit 127); install the tool or fix steps.tests.command',
        );
      }
    }, { steps: { tests: { command: 'missing-vitest' } } });
  });

  it('returns GATE ERROR for a crashed command', async () => {
    await seededRepo(async (repo) => {
      const outcome = await runGate({
        cwd: repo,
        runCommand: async () => result({ exitCode: null, signal: 'SIGSEGV', stdout: '' }),
      });
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toMatch(/SIGSEGV/);
      }
    }, { steps: { knip: { command: 'npx knip --reporter json' } } });
  });

  it('returns GATE ERROR for unparseable knip output on a failed command', async () => {
    await seededRepo(async (repo) => {
      const outcome = await runGate({
        cwd: repo,
        runCommand: async () => result({ exitCode: 1, stdout: 'knip exploded, not json' }),
      });
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toMatch(/knip output is not JSON/);
      }
    }, { steps: { knip: { command: 'npx knip --reporter json' } } });
  });

  it('returns GATE ERROR for invalid JSON config on disk', async () => {
    await seededRepo(async (repo) => {
      writeRepoFile(repo, 'heimdall.config.json', '{ not json');
      const outcome = await runGate({ cwd: repo });
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toMatch(/not valid JSON/);
      }
    }, null);
  });

  it('returns GATE ERROR listing every config path it tried', async () => {
    await withTempGateHome(async (gateHome) => {
      await seededRepo(async (repo) => {
        const outcome = await runGate({ cwd: repo });
        expect(outcome.kind).toBe('error');
        expect(outcome.exitCode).toBe(2);
        if (outcome.kind === 'error') {
          const name = path.basename(repo);
          expect(outcome.reason).toMatch(/no heimdall.config.json found/);
          expect(outcome.reason).toContain(path.join(repo, 'heimdall.config.json'));
          expect(outcome.reason).toContain(path.join(repo, 'gate.config.json'));
          expect(outcome.reason).toContain(path.join(gateHome, name, 'heimdall.config.json'));
          expect(outcome.reason).toContain(path.join(gateHome, name, 'gate.config.json'));
        }
      }, null);
    });
  });

  it('passes tests that fail only on named flakes', async () => {
    await seededRepo(async (repo) => {
      const outcome = await runGate({
        cwd: repo,
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: ' FAIL  src/bill.test.ts > suite > times out talking to billing\n',
          }),
      });
      expect(outcome.kind).toBe('green');
      expect(outcome.exitCode).toBe(0);
    }, {
      steps: { tests: { command: 'npx vitest run' } },
      flakes: ['src/bill.test.ts > suite > times out talking to billing'],
    });
  });

  it('fails tests that are not in the flake list', async () => {
    await seededRepo(async (repo) => {
      const outcome = await runGate({
        cwd: repo,
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: ' FAIL  src/a.test.ts > suite > real regression\n',
          }),
      });
      expect(outcome.kind).toBe('red');
      expect(outcome.exitCode).toBe(1);
      expect(failFindings(outcome)[0]?.message).toBe('suite > real regression');
    }, {
      steps: { tests: { command: 'npx vitest run' } },
      flakes: ['src/bill.test.ts > suite > times out talking to billing'],
    });
  });

  it('GATE ERRORs when flakes are configured but test names cannot be parsed', async () => {
    await seededRepo(async (repo) => {
      const outcome = await runGate({
        cwd: repo,
        runCommand: async () => result({ exitCode: 1, stdout: 'Boom, no FAIL lines' }),
      });
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toMatch(/no parseable failed tests/);
      }
    }, {
      steps: { tests: { command: 'npx vitest run' } },
      flakes: ['src/bill.test.ts > suite > times out talking to billing'],
    });
  });

  it('runs teardown after a failing step and still reports red', async () => {
    await seededRepo(async (repo) => {
      const ran: string[] = [];
      const outcome = await runGate({
        cwd: repo,
        runCommand: async (command) => {
          ran.push(command);
          if (command === 'echo down') {
            return result({ exitCode: 0, stdout: 'down\n' });
          }
          return result({
            exitCode: 1,
            stdout: ' FAIL  src/a.test.ts > suite > real regression\n',
          });
        },
      });
      expect(ran).toContain('echo down');
      expect(outcome.kind).toBe('red');
    }, {
      steps: { tests: { command: 'npx vitest run' } },
      teardown: ['echo down'],
    });
  });

  it('setup command-not-found (exit 127) names setup and the failing command', async () => {
    await seededRepo(async (repo) => {
      const outcome = await runGate({
        cwd: repo,
        runCommand: async (command) => {
          if (command === 'missing-setup-bin') {
            return result({ exitCode: 127, stderr: 'missing-setup-bin: command not found' });
          }
          return result({ exitCode: 0, stdout: 'ok\n' });
        },
      });
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toBe(
          'setup: command not found (exit 127); install the tool or fix setup[0] "missing-setup-bin"',
        );
        expect(outcome.reason).not.toMatch(/steps\.setup/);
      }
    }, {
      steps: { tests: { command: 'npx vitest run' } },
      setup: ['missing-setup-bin'],
      teardown: ['echo down'],
    });
  });

  it('setup failure is a GATE ERROR and still runs teardown', async () => {
    await seededRepo(async (repo) => {
      const ran: string[] = [];
      const outcome = await runGate({
        cwd: repo,
        runCommand: async (command) => {
          ran.push(command);
          if (command === 'echo up') {
            return result({ exitCode: 1, stdout: 'no db\n' });
          }
          return result({ exitCode: 0, stdout: 'ok\n' });
        },
      });
      expect(ran).toEqual(['echo up', 'echo down']);
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toMatch(/setup command/);
      }
    }, {
      steps: { tests: { command: 'npx vitest run' } },
      setup: ['echo up'],
      teardown: ['echo down'],
    });
  });

  it('line-checks flags an as-cast on an added line', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'src/ok.ts', 'export const n = 1;\n');
      writeGateConfig(repo, { steps: { 'line-checks': true } });
      commitAll(repo, 'base');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/cast.ts', 'export const n = (x: unknown) => x as number;\n');
      commitAll(repo, 'feat');
      const outcome = await runGate({ cwd: repo });
      expect(outcome.kind).toBe('red');
      expect(failFindings(outcome).some((hit) => hit.rule === 'as-cast')).toBe(true);
    });
  });

  it('teardown failure is a GATE ERROR', async () => {
    await seededRepo(async (repo) => {
      const outcome = await runGate({
        cwd: repo,
        runCommand: async (command) => {
          if (command === 'echo down') {
            return result({ exitCode: 1, stdout: 'could not stop db\n' });
          }
          return result({ exitCode: 0, stdout: 'ok\n' });
        },
      });
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toMatch(/teardown command/);
      }
    }, {
      steps: { tests: { command: 'npx vitest run' } },
      teardown: ['echo down'],
    });
  });

  it('knip findings in unchanged files do not turn the run red', async () => {
    await seededRepo(async (repo) => {
      const knipJson = JSON.stringify({
        issues: [{ file: 'src/legacy.ts', exports: [{ name: 'leftover', line: 1 }] }],
      });
      const outcome = await runGate({
        cwd: repo,
        runCommand: async () => result({ exitCode: 1, stdout: knipJson }),
      });
      expect(outcome.kind).toBe('green');
    }, { steps: { knip: { command: 'npx knip --reporter json' } } });
  });

  it('warns when the diff against the resolved base is empty', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'src/ok.ts', 'export const n = 1;\n');
      writeGateConfig(repo, PASSING_TESTS_CONFIG);
      commitAll(repo, 'base');
      const outcome = await runGate({ cwd: repo, ...mockPass() });
      expect(outcome.kind).toBe('green');
      if (outcome.kind === 'green') {
        expect(outcome.warnings.some((warning) => warning.includes('EMPTY DIFF against base main'))).toBe(true);
        expect(outcome.warnings.some((warning) => warning.includes(outcome.mergeBaseSha))).toBe(true);
      }
    });
  });

  it('records the resolved base branch and merge-base commit', async () => {
    await seededRepo(async (repo) => {
      const mainSha = git(repo, ['rev-parse', 'main']).trim();
      const outcome = await runGate({ cwd: repo, ...mockPass() });
      expect(outcome.kind).toBe('green');
      expect(outcome.baseRef).toBe('main');
      expect(outcome.mergeBaseSha).toBe(mainSha);
    });
  });

  it('goes red when the story changes the gate config', async () => {
    await withLoosenedConfig((outcome) => {
      expect(outcome.kind).toBe('red');
      expect(outcome.exitCode).toBe(1);
      const findings = failFindings(outcome);
      expect(findings.some((hit) => hit.rule === 'config-change')).toBe(true);
      expect(findings[0]?.file).toBe('heimdall.config.json');
      expect(findings[0]?.message).toMatch(/HEIMDALL_ALLOW_CONFIG_CHANGE=1/);
    });
  });

  it('allows a config change when HEIMDALL_ALLOW_CONFIG_CHANGE=1', async () => {
    await withLoosenedConfig((outcome) => {
      expect(outcome.kind).toBe('green');
    }, true);
  });

  it('honours GATE_ALLOW_CONFIG_CHANGE=1 as a deprecated alias', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, PASSING_TESTS_CONFIG);
      commitAll(repo, 'base');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeGateConfig(repo, { steps: { tests: { command: 'npm test', enabled: false }, 'line-checks': true } });
      commitAll(repo, 'edit config');
      await withProcessEnv({ GATE_ALLOW_CONFIG_CHANGE: '1' }, async () => {
        const outcome = await runGate({ cwd: repo, ...mockPass() });
        expect(outcome.kind).toBe('green');
        expect(outcome.warnings).toContain('GATE_ALLOW_CONFIG_CHANGE is deprecated; use HEIMDALL_ALLOW_CONFIG_CHANGE');
      }, ['HEIMDALL_ALLOW_CONFIG_CHANGE']);
    });
  });

  it('GUARD: times out a hung step as GATE ERROR naming the step and timeout', async () => {
    await seededRepo(async (repo) => {
      const started = Date.now();
      const outcome = await runGate({ cwd: repo });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toBe('tests timed out after 250ms');
      }
    }, {
      steps: {
        tests: {
          command: nodeCommand('setInterval(() => {}, 1000)'),
          timeoutMs: 250,
        },
      },
    });
  });

  it('GUARD: kills the running step tree and returns GATE ERROR when aborted', async () => {
    await seededRepo(async (repo) => {
      const pidFile = path.join(repo, 'hang.pid');
      const abort = new AbortController();
      await withProcessEnv({ GATE_PID_FILE: pidFile }, async () => {
        const pending = runGate({
          cwd: repo,
          abortSignal: abort.signal,
        });
        try {
          const pid = Number(await waitForFile(pidFile, 10_000));
          expect(isProcessAlive(pid)).toBe(true);
          abort.abort('SIGTERM');
          const outcome = await pending;
          expect(outcome.kind).toBe('error');
          expect(outcome.exitCode).toBe(2);
          expect(outcome.exitCode).not.toBe(0);
          if (outcome.kind === 'error') {
            expect(outcome.reason).toMatch(/heimdall interrupted \(SIGTERM\)/);
          }
          expect(isProcessAlive(pid)).toBe(false);
        } finally {
          abort.abort('SIGTERM');
          await pending;
        }
      });
    }, {
      steps: {
        tests: {
          command: nodeCommand(atomicPidSnippet('GATE_PID_FILE')),
          timeoutMs: 30_000,
        },
      },
    });
  });

  it('loads $HEIMDALL_HOME/<repo>/heimdall.config.json when the git root has none', async () => {
    await withTempGateHome(async (gateHome) => {
      await seededRepo(async (repo) => {
        const configPath = writeHomeGateConfig(gateHome, path.basename(repo), PASSING_TESTS_CONFIG);
        const outcome = await runGate({ cwd: repo, ...mockPass() });
        expect(outcome.kind).toBe('green');
        expectSameFile(outcome.configPath, configPath);
      }, null);
    });
  });

  it('loads $HEIMDALL_HOME/<main-repo>/ from a linked worktree whose folder name differs', async () => {
    await withTempGateHome(async (gateHome) => {
      await withTempRepo(async (repo) => {
        writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
        commitAll(repo, 'base');
        git(repo, ['checkout', '-q', '-b', 'feature']);
        writeRepoFile(repo, 'src/a.ts', 'export const a = 2;\n');
        commitAll(repo, 'feat');
        git(repo, ['checkout', '-q', 'main']);
        const worktree = addWorktree(repo, 'foo-feature', 'feature');
        writeHomeGateConfig(gateHome, 'foo-feature', PASSING_TESTS_CONFIG);
        const configPath = writeHomeGateConfig(gateHome, 'foo', PASSING_TESTS_CONFIG);
        const outcome = await runGate({ cwd: worktree, ...mockPass() });
        expect(outcome.kind).toBe('green');
        expectSameFile(outcome.configPath, configPath);
      }, { folderName: 'foo' });
    });
  });

  it('lists the common-dir name, not the worktree folder, when no config is found', async () => {
    await withTempGateHome(async (gateHome) => {
      await withTempRepo(async (repo) => {
        writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
        commitAll(repo, 'base');
        const worktree = addWorktree(repo, 'foo-feature');
        const outcome = await runGate({ cwd: worktree });
        expect(outcome.kind).toBe('error');
        expect(outcome.exitCode).toBe(2);
        if (outcome.kind === 'error') {
          expect(outcome.reason).toMatch(/no heimdall.config.json found/);
          expect(outcome.reason).toContain(path.join(worktree, 'heimdall.config.json'));
          expect(outcome.reason).toContain(path.join(gateHome, 'foo', 'heimdall.config.json'));
          expect(outcome.reason).toContain(path.join(gateHome, 'foo', 'gate.config.json'));
          expect(outcome.reason).not.toContain(path.join(gateHome, 'foo-feature', 'heimdall.config.json'));
        }
      }, { folderName: 'foo' });
    });
  });

  it('loads $HEIMDALL_HOME/<lowercase>/heimdall.config.json for a mixed-case git root folder', async () => {
    await withTempGateHome(async (gateHome) => {
      await withTempRepo(async (repo) => {
        writeRepoFile(repo, 'src/new.ts', 'export const value = 1;\n');
        writeHomeGateConfig(gateHome, 'myapp', PASSING_TESTS_CONFIG);
        commitAll(repo, 'feat');
        const outcome = await runGate({ cwd: repo, ...mockPass() });
        expect(outcome.kind).toBe('green');
        expectSameFile(outcome.configPath, path.join(gateHome, 'myapp', 'heimdall.config.json'));
      }, { folderName: 'MyApp' });
    });
  });

  it('does not treat a $HEIMDALL_HOME config as a config-change', async () => {
    await withTempGateHome(async (gateHome) => {
      await seededRepo(async (repo) => {
        writeHomeGateConfig(gateHome, path.basename(repo), {
          steps: { tests: { command: 'npm test', enabled: false }, 'line-checks': true },
        });
        await withProcessEnv({}, async () => {
          const outcome = await runGate({ cwd: repo, ...mockPass() });
          expect(outcome.kind).toBe('green');
          expect(failFindings(outcome).some((hit) => hit.rule === 'config-change')).toBe(false);
        }, ['HEIMDALL_ALLOW_CONFIG_CHANGE', 'GATE_ALLOW_CONFIG_CHANGE']);
      }, null);
    });
  });

  it('sets HEIMDALL_CONFIG_DIR and HEIMDALL_TMP for every command including knip baseline', async () => {
    await withTempGateHome(async (gateHome) => {
      await seededRepo(async (repo) => {
        const configDir = path.dirname(writeHomeGateConfig(gateHome, path.basename(repo), {
          steps: { knip: { command: 'npx knip --reporter json' } },
          setup: ['echo up'],
        }));
        const seen: Array<{ cwd: string; configDir: string | undefined; legacyConfigDir: string | undefined; tmp: string | undefined; legacyTmp: string | undefined }> = [];
        const current = JSON.stringify({
          files: [],
          issues: [{ file: 'src/new.ts', exports: [{ name: 'value', line: 1 }] }],
        });
        const base = JSON.stringify({ files: [], issues: [] });
        const outcome = await runGate({
          cwd: repo,
          runCommand: async (command, cwd, env) => {
            seen.push({
              cwd,
              configDir: env[CONFIG_DIR_ENV],
              legacyConfigDir: env[LEGACY_CONFIG_DIR_ENV],
              tmp: env[TMP_ENV],
              legacyTmp: env[LEGACY_TMP_ENV],
            });
            if (command === 'echo up') {
              return result({ exitCode: 0, stdout: 'up\n' });
            }
            if (cwd.includes('merge-base')) {
              return result({ exitCode: 0, stdout: base });
            }
            return result({ exitCode: 1, stdout: current });
          },
        });
        expect(seen.length).toBeGreaterThanOrEqual(2);
        expect(seen.every((shot) => shot.configDir === configDir)).toBe(true);
        expect(seen.every((shot) => shot.legacyConfigDir === configDir)).toBe(true);
        expect(seen.every((shot) => shot.tmp !== undefined && shot.tmp === shot.legacyTmp)).toBe(true);
        expect(seen.some((shot) => shot.cwd.includes('merge-base'))).toBe(true);
        expectSameFile(outcome.configPath, path.join(configDir, 'heimdall.config.json'));
      }, null);
    });
  });

  it('defaults NO_COLOR=1 for setup, step, and teardown commands without changing FORCE_COLOR', async () => {
    await seededRepo(async (repo) => {
      const seen: Array<{ command: string; noColor: string | undefined; forceColor: string | undefined }> = [];
      await withProcessEnv({ FORCE_COLOR: '1' }, async () => {
        const outcome = await runGate({
          cwd: repo,
          runCommand: async (command, cwd, env) => {
            seen.push({ command, noColor: env.NO_COLOR, forceColor: env.FORCE_COLOR });
            return result({ exitCode: 0, stdout: 'ok\n' });
          },
        });
        expect(outcome.kind).toBe('green');
      }, ['NO_COLOR']);
      expect(seen).toEqual([
        { command: 'echo up', noColor: '1', forceColor: '1' },
        { command: 'npm test', noColor: '1', forceColor: '1' },
        { command: 'echo down', noColor: '1', forceColor: '1' },
      ]);
    }, {
      setup: ['echo up'],
      steps: { tests: { command: 'npm test' } },
      teardown: ['echo down'],
    });
  });

  it('preserves an existing process.env.NO_COLOR value (including empty string)', async () => {
    await seededRepo(async (repo) => {
      for (const existing of ['0', '']) {
        const seen: Array<{ command: string; noColor: string | undefined }> = [];
        await withProcessEnv({ NO_COLOR: existing }, async () => {
          const outcome = await runGate({
            cwd: repo,
            runCommand: async (command, cwd, env) => {
              seen.push({ command, noColor: env.NO_COLOR });
              return result({ exitCode: 0, stdout: 'ok\n' });
            },
          });
          expect(outcome.kind).toBe('green');
        });
        expect(seen).toEqual([
          { command: 'echo up', noColor: existing },
          { command: 'npm test', noColor: existing },
          { command: 'echo down', noColor: existing },
        ]);
      }
    }, {
      setup: ['echo up'],
      steps: { tests: { command: 'npm test' } },
      teardown: ['echo down'],
    });
  });

  it('strips ANSI escapes from real command output, snippets, and the report even with FORCE_COLOR set', async () => {
    const coloredErrorCmd = nodeCommand(
      "const e = String.fromCharCode(27); process.stdout.write(e + '[31m' + e + '[1mCRASH' + e + '[0m: unparseable stdout\\n'); process.stderr.write(e + '[33m' + (process.env.FORCE_COLOR === '1' ? 'forced-color-stderr' : 'plain-stderr') + e + '[0m\\n'); process.exit(2);",
    );
    await seededRepo(async (repo) => {
      await withProcessEnv({ FORCE_COLOR: '1' }, async () => {
        const outcome = await runGate({ cwd: repo });
        expect(outcome.kind).toBe('error');
        expect(outcome.exitCode).toBe(2);
        if (outcome.kind === 'error') {
          expect(outcome.reason).toContain('CRASH: unparseable stdout');
          expect(outcome.reason).toContain('forced-color-stderr');
          expect(outcome.reason).not.toContain('\x1b');
        }
        const report = formatReport(outcome);
        expect(report).toContain('CRASH: unparseable stdout');
        expect(report).toContain('forced-color-stderr');
        expect(report).not.toContain('\x1b');
      });
    }, {
      steps: { tests: { command: coloredErrorCmd } },
    });
  });

  it('parses JSON step output containing ANSI escapes when FORCE_COLOR is set', async () => {
    const coloredJsonCmd = nodeCommand(
      "const e = String.fromCharCode(27); const payload = JSON.stringify([{ filePath: 'src/new.ts', messages: [{ line: 1, ruleId: 'no-unused-vars', message: 'unused value', severity: 2 }] }]); process.stdout.write(payload.replace('\"unused value\"', '\"' + e + '[31munused value' + e + '[0m\"')); process.exit(1);",
    );
    await seededRepo(async (repo) => {
      await withProcessEnv({ FORCE_COLOR: '1' }, async () => {
        const outcome = await runGate({ cwd: repo });
        expect(outcome.kind).toBe('red');
        expect(outcome.exitCode).toBe(1);
        const report = formatReport(outcome);
        expect(report).toContain('src/new.ts:1 [no-unused-vars] unused value');
        expect(report).not.toContain('\x1b');
      });
    }, {
      steps: { eslint: { command: coloredJsonCmd } },
    });
  });

  it('loads in-repo gate.config.json as a deprecated fallback with a warning', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'src/ok.ts', 'export const n = 1;\n');
      writeGateConfig(repo, PASSING_TESTS_CONFIG, 'gate.config.json');
      commitAll(repo, 'base');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/new.ts', 'export const value = 1;\n');
      commitAll(repo, 'feat');
      const outcome = await runGate({ cwd: repo, ...mockPass() });
      expect(outcome.kind).toBe('green');
      expectSameFile(outcome.configPath, path.join(repo, 'gate.config.json'));
      expect(outcome.warnings).toContain(DEPRECATED_CONFIG_WARNING);
    });
  });

  it('prefers in-repo heimdall.config.json over a sibling gate.config.json', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, PASSING_TESTS_CONFIG);
      writeGateConfig(repo, { steps: { tests: { command: 'npm test', enabled: false }, 'line-checks': true } }, 'gate.config.json');
      commitAll(repo, 'base');
      const outcome = await runGate({ cwd: repo, ...mockPass() });
      expect(outcome.kind).toBe('green');
      expectSameFile(outcome.configPath, path.join(repo, 'heimdall.config.json'));
      expect(outcome.warnings).not.toContain(DEPRECATED_CONFIG_WARNING);
    });
  });

  it('loads $GATE_HOME as a deprecated alias of $HEIMDALL_HOME', async () => {
    await withTempGateHome(async (gateHome) => {
      await seededRepo(async (repo) => {
        const configPath = writeHomeGateConfig(gateHome, path.basename(repo), PASSING_TESTS_CONFIG);
        await withProcessEnv({ GATE_HOME: gateHome }, async () => {
          const outcome = await runGate({ cwd: repo, ...mockPass() });
          expect(outcome.kind).toBe('green');
          expectSameFile(outcome.configPath, configPath);
          expect(outcome.warnings).toContain('GATE_HOME is deprecated; use HEIMDALL_HOME');
        }, ['HEIMDALL_HOME']);
      }, null);
    });
  });

  it('does not require git common-dir lookup when --config is given', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, PASSING_TESTS_CONFIG, 'team.gate.json');
      commitAll(repo, 'base');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/new.ts', 'export const value = 1;\n');
      commitAll(repo, 'feat');
      await withFakeBinOnPath('git', gitCommonDirBlockingShim(), async () => {
        const blocked = await runGate({ cwd: repo, ...mockPass() });
        expect(blocked.kind).toBe('error');
        if (blocked.kind === 'error') {
          expect(blocked.reason).toMatch(/cannot resolve git common dir/);
          expect(blocked.reason).toMatch(/git-common-dir blocked/);
        }
        const outcome = await runGate({
          cwd: repo,
          configPath: 'team.gate.json',
          ...mockPass(),
        });
        expect(outcome.kind).toBe('green');
        expectSameFile(outcome.configPath, path.join(repo, 'team.gate.json'));
      });
    });
  });

  it('goes red when a custom --config file is in the story diff', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, PASSING_TESTS_CONFIG, 'team.gate.json');
      commitAll(repo, 'base');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeGateConfig(
        repo,
        {
          steps: { tests: { command: 'npm test' } },
          flakes: ['src/a.test.ts > suite > never fails'],
        },
        'team.gate.json',
      );
      commitAll(repo, 'add flake via config');
      await withProcessEnv({}, async () => {
        const outcome = await runGate({
          cwd: repo,
          configPath: 'team.gate.json',
          ...mockPass(),
        });
        expect(outcome.kind).toBe('red');
        const findings = failFindings(outcome);
        expect(findings[0]?.file).toBe('team.gate.json');
        expect(findings[0]?.rule).toBe('config-change');
      }, ['HEIMDALL_ALLOW_CONFIG_CHANGE', 'GATE_ALLOW_CONFIG_CHANGE']);
    });
  });

  it('flags no-silencing on added lines even when line-checks is omitted', async () => {
    await featFile(PASSING_TESTS_CONFIG, 'src/silence.ts', 'void leftover;\n', async (repo) => {
      const outcome = await runGate({ cwd: repo, ...mockPass() });
      expect(outcome.kind).toBe('red');
      expect(failFindings(outcome).some((hit) => hit.rule === 'no-silencing' && hit.file === 'src/silence.ts')).toBe(
        true,
      );
    });
  });

  it('does not flag as-cast extras when line-checks is omitted', async () => {
    await featFile(
      PASSING_TESTS_CONFIG,
      'src/cast.ts',
      'export const n = (x: unknown) => x as number;\n',
      async (repo) => {
        const outcome = await runGate({ cwd: repo, ...mockPass() });
        expect(outcome.kind).toBe('green');
        expect(failFindings(outcome).some((hit) => hit.rule === 'as-cast')).toBe(false);
      },
    );
  });

  it('goes red when a protected path is added, changed, deleted, or renamed', async () => {
    await featFile(PROTECTED_SECRET_CONFIG, 'src/secret.ts', 'export const secret = 1;\n', async (repo) => {
      const added = await runGate({ cwd: repo, ...mockPass() });
      expect(failFindings(added).some((hit) => hit.file === 'src/secret.ts' && hit.rule === 'protected-path')).toBe(
        true,
      );
    });

    await withProtectedSecretRepo(
      (repo) => {
        writeRepoFile(repo, 'src/secret.ts', 'export const secret = 2;\n');
      },
      async (repo) => {
        const changed = await runGate({ cwd: repo, ...mockPass() });
        expect(changed.kind).toBe('red');
        const changedHits = failFindings(changed).filter((hit) => hit.rule === 'protected-path');
        expect(changedHits).toHaveLength(1);
        const changedHit = changedHits[0];
        expect(changedHit?.file).toBe('src/secret.ts');
        expect(changedHit?.message).toBe('this path is off-limits');
        if (changedHit) {
          expect(formatFinding(changedHit)).toBe('src/secret.ts [protected-path] this path is off-limits');
        }
      },
      'edit secret',
    );

    await withProtectedSecretRepo(
      (repo) => {
        fs.unlinkSync(path.join(repo, 'src/secret.ts'));
      },
      async (repo) => {
        const deleted = await runGate({ cwd: repo, ...mockPass() });
        expect(failFindings(deleted).some((hit) => hit.file === 'src/secret.ts' && hit.rule === 'protected-path')).toBe(
          true,
        );
      },
      'delete secret',
    );

    await withProtectedSecretRepo(
      (repo) => {
        git(repo, ['mv', 'src/secret.ts', 'src/ok.ts']);
      },
      async (repo) => {
        const renamed = await runGate({ cwd: repo, ...mockPass() });
        expect(failFindings(renamed).some((hit) => hit.file === 'src/secret.ts' && hit.rule === 'protected-path')).toBe(
          true,
        );
      },
      'rename secret',
    );
  });

  it('ignores protectedPaths when the list is absent or empty', async () => {
    await featFile(
      { steps: { tests: { command: 'npm test' } }, protectedPaths: [] },
      'src/secret.ts',
      'export const secret = 1;\n',
      async (repo) => {
        const outcome = await runGate({ cwd: repo, ...mockPass() });
        expect(outcome.kind).toBe('green');
        expect(failFindings(outcome).some((hit) => hit.rule === 'protected-path')).toBe(false);
      },
    );
  });
});

describe('outside-repo config lock', () => {
  async function withGitGateHome(
    fn: (ctx: { target: string; configRepo: string; gateHome: string; repoName: string }) => Promise<void>,
    gateHomeFromRepo: (configRepo: string) => string = (repo) => repo,
  ): Promise<void> {
    await withTempRepo(async (configRepo) => {
      const gateHome = gateHomeFromRepo(configRepo);
      fs.mkdirSync(gateHome, { recursive: true });
      await withProcessEnv({ HEIMDALL_HOME: gateHome }, async () => {
        await seededRepo(async (target) => {
          await fn({
            target,
            configRepo,
            gateHome,
            repoName: path.basename(target),
          });
        }, null);
      }, ['HEIMDALL_ALLOW_CONFIG_CHANGE', 'GATE_ALLOW_CONFIG_CHANGE', 'GATE_HOME']);
    });
  }

  function seedHomeConfig(gateHome: string, repoName: string): string {
    const configPath = writeHomeGateConfig(gateHome, repoName, PASSING_TESTS_CONFIG);
    writeRepoFile(path.dirname(configPath), 'knip.json', '{}\n');
    return configPath;
  }

  it('goes red for unstaged, staged, and untracked files in the config directory', async () => {
    await withGitGateHome(async ({ target, configRepo, gateHome, repoName }) => {
      seedHomeConfig(gateHome, repoName);
      writeRepoFile(gateHome, `${repoName}/helper.js`, 'export {}\n');
      commitAll(configRepo, 'config');
      writeRepoFile(gateHome, `${repoName}/knip.json`, '{ "ignore": [] }\n');
      writeRepoFile(gateHome, `${repoName}/helper.js`, 'export const dirty = 1;\n');
      git(configRepo, ['add', `${repoName}/helper.js`]);
      writeRepoFile(gateHome, `${repoName}/extra.json`, '{}\n');
      const outcome = await runGate({ cwd: target, ...mockPass() });
      expect(outcome.kind).toBe('red');
      expect(outcome.exitCode).toBe(1);
      const hits = failFindings(outcome).filter((hit) => hit.rule === 'config-uncommitted');
      expect(hits.map((hit) => hit.file)).toEqual([
        `${repoName}/extra.json`,
        `${repoName}/helper.js`,
        `${repoName}/knip.json`,
      ]);
      expect(hits.every((hit) => hit.message === 'commit this config change first')).toBe(true);
      const first = hits[0];
      expect(first).toBeDefined();
      if (first) {
        expect(formatFinding(first)).toBe(
          `${repoName}/extra.json [config-uncommitted] commit this config change first`,
        );
      }
    });
  });

  it('allows uncommitted outside-repo config files when HEIMDALL_ALLOW_CONFIG_CHANGE=1', async () => {
    await withGitGateHome(async ({ target, configRepo, gateHome, repoName }) => {
      seedHomeConfig(gateHome, repoName);
      commitAll(configRepo, 'config');
      writeRepoFile(gateHome, `${repoName}/knip.json`, '{ "ignore": [] }\n');
      await withProcessEnv({ HEIMDALL_ALLOW_CONFIG_CHANGE: '1' }, async () => {
        const outcome = await runGate({ cwd: target, ...mockPass() });
        expect(outcome.kind).toBe('green');
        expect(failFindings(outcome).some((hit) => hit.rule === 'config-uncommitted')).toBe(false);
        expect(outcome.configCommit).toBe(git(configRepo, ['rev-parse', 'HEAD']).trim());
      });
    });
  });

  it('is green and prints the config commit hash when the outside-repo config is clean', async () => {
    await withGitGateHome(async ({ target, configRepo, gateHome, repoName }) => {
      const configPath = seedHomeConfig(gateHome, repoName);
      commitAll(configRepo, 'config');
      const sha = git(configRepo, ['rev-parse', 'HEAD']).trim();
      const outcome = await runGate({ cwd: target, ...mockPass() });
      expect(outcome.kind).toBe('green');
      expect(failFindings(outcome).some((hit) => hit.rule === 'config-uncommitted')).toBe(false);
      expect(outcome.configCommit).toBe(sha);
      expectSameFile(outcome.configPath, configPath);
      expect(formatReport(outcome)).toContain(`commit ${sha}`);
    });
  });

  it('does not fail when a sibling config directory is dirty', async () => {
    await withGitGateHome(async ({ target, configRepo, gateHome, repoName }) => {
      seedHomeConfig(gateHome, repoName);
      seedHomeConfig(gateHome, 'other');
      commitAll(configRepo, 'config');
      writeRepoFile(gateHome, 'other/knip.json', '{ "ignore": [] }\n');
      const outcome = await runGate({ cwd: target, ...mockPass() });
      expect(outcome.kind).toBe('green');
      expect(failFindings(outcome).some((hit) => hit.rule === 'config-uncommitted')).toBe(false);
    }, (configRepo) => path.join(configRepo, 'configs'));
  });

  it('warns and stays green when the outside-repo config is not in a git repo', async () => {
    await withTempGateHome(async (gateHome) => {
      await seededRepo(async (target) => {
        const configPath = seedHomeConfig(gateHome, path.basename(target));
        const outcome = await runGate({ cwd: target, ...mockPass() });
        expect(outcome.kind).toBe('green');
        expect(outcome.configCommit).toBeUndefined();
        expect(failFindings(outcome).some((hit) => hit.rule === 'config-uncommitted')).toBe(false);
        expect(outcome.warnings).toContain(`config is not version-controlled (${path.dirname(configPath)})`);
        expect(formatReport(outcome)).toMatch(/WARNING:\s+config is not version-controlled/);
      }, null);
    });
  });

  it('goes red for an uncommitted sibling when --config points outside the target repo', async () => {
    await withTempRepo(async (configRepo) => {
      writeGateConfig(configRepo, PASSING_TESTS_CONFIG);
      const configPath = path.join(configRepo, 'heimdall.config.json');
      writeRepoFile(configRepo, 'knip.json', '{}\n');
      commitAll(configRepo, 'config');
      writeRepoFile(configRepo, 'knip.json', '{ "ignore": [] }\n');
      await seededRepo(async (target) => {
        await withProcessEnv({}, async () => {
          const outcome = await runGate({
            cwd: target,
            configPath,
            ...mockPass(),
          });
          expect(outcome.kind).toBe('red');
          const hits = failFindings(outcome).filter((hit) => hit.rule === 'config-uncommitted');
          expect(hits.map((hit) => hit.file)).toEqual(['knip.json']);
          expect(outcome.configCommit).toBe(git(configRepo, ['rev-parse', 'HEAD']).trim());
        }, ['HEIMDALL_ALLOW_CONFIG_CHANGE', 'GATE_ALLOW_CONFIG_CHANGE']);
      }, null);
    });
  });

  it('does not apply the outside-repo lock to an in-repo config', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, PASSING_TESTS_CONFIG);
      writeRepoFile(repo, 'knip.json', '{}\n');
      commitAll(repo, 'base');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/new.ts', 'export const value = 1;\n');
      commitAll(repo, 'feat');
      writeRepoFile(repo, 'knip.json', '{ "ignore": [] }\n');
      await withProcessEnv({}, async () => {
        const outcome = await runGate({ cwd: repo, ...mockPass() });
        expect(outcome.kind).toBe('green');
        expect(outcome.configCommit).toBeUndefined();
        expect(failFindings(outcome).some((hit) => hit.rule === 'config-uncommitted')).toBe(false);
        expect(failFindings(outcome).some((hit) => hit.rule === 'config-change')).toBe(false);
      }, ['HEIMDALL_ALLOW_CONFIG_CHANGE', 'GATE_ALLOW_CONFIG_CHANGE']);
    });
  });
});

const PARENT_BASE_CONFIG = {
  steps: { tests: { command: 'npm test' } },
  requireParentBase: true,
  setup: ['echo up'],
};

function trackOwnRemote(repo: string): void {
  const sha = git(repo, ['rev-parse', 'HEAD']).trim();
  const branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  git(repo, ['remote', 'add', 'origin', 'https://example.invalid/heimdall.git']);
  git(repo, ['update-ref', `refs/remotes/origin/${branch}`, sha]);
  git(repo, ['branch', `--set-upstream-to=origin/${branch}`]);
}

describe('runGate base guard', () => {
  it('is a GATE ERROR when requireParentBase is true and the base falls back to main', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, PARENT_BASE_CONFIG);
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'feat');
      trackOwnRemote(repo);
      let ranCommand = false;
      const outcome = await runGate({
        cwd: repo,
        runCommand: async () => {
          ranCommand = true;
          return result({ exitCode: 0, stdout: 'ok\n' });
        },
      });
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      expect(ranCommand).toBe(false);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toMatch(/base resolved to main/);
        expect(outcome.reason).toMatch(/git branch --set-upstream-to=origin\/FEATURE/);
      }
    });
  });

  it('is a GATE ERROR when requireParentBase is true and the base falls back to origin/main', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, PARENT_BASE_CONFIG);
      commitAll(repo, 'initial');
      git(repo, ['branch', '-m', 'trunk']);
      git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'feat');
      trackOwnRemote(repo);
      let ranCommand = false;
      const outcome = await runGate({
        cwd: repo,
        runCommand: async () => {
          ranCommand = true;
          return result({ exitCode: 0, stdout: 'ok\n' });
        },
      });
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      expect(ranCommand).toBe(false);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toMatch(/base resolved to origin\/main/);
        expect(outcome.reason).toMatch(/git branch --set-upstream-to=origin\/FEATURE/);
      }
    });
  });

  it('is a GATE ERROR when requireParentBase is true and no upstream is set', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, PARENT_BASE_CONFIG);
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'feat');
      let ranCommand = false;
      const outcome = await runGate({
        cwd: repo,
        runCommand: async () => {
          ranCommand = true;
          return result({ exitCode: 0, stdout: 'ok\n' });
        },
      });
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      expect(ranCommand).toBe(false);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toMatch(/no upstream is set/);
        expect(outcome.reason).toMatch(/git branch --set-upstream-to=origin\/FEATURE/);
      }
    });
  });

  it('does not fire the parent-base guard when requireParentBase is false', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, { steps: { tests: { command: 'npm test' } }, setup: ['echo up'] });
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'feat');
      trackOwnRemote(repo);
      const commands: string[] = [];
      const outcome = await runGate({
        cwd: repo,
        runCommand: async (command) => {
          commands.push(command);
          return result({ exitCode: 0, stdout: 'ok\n' });
        },
      });
      expect(outcome.kind).toBe('green');
      expect(commands).toEqual(['echo up', 'npm test']);
    });
  });

  it('keeps an explicit baseRef of main when requireParentBase is true', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, {
        baseRef: 'main',
        requireParentBase: true,
        steps: { tests: { command: 'npm test' } },
      });
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'feat');
      const outcome = await runGate({ cwd: repo, ...mockPass() });
      expect(outcome.kind).toBe('green');
      expect(outcome.baseRef).toBe('main');
    });
  });

  it('skips the parent-base guard when --base is set', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, PARENT_BASE_CONFIG);
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'feat');
      trackOwnRemote(repo);
      const outcome = await runGate({ cwd: repo, baseRef: 'main', ...mockPass() });
      expect(outcome.kind).toBe('green');
      expect(outcome.baseRef).toBe('main');
    });
  });

  it('uses --base ahead of a configured baseRef', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, {
        baseRef: 'main',
        steps: { tests: { command: 'npm test' } },
      });
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/feat.ts', 'export const f = 1;\n');
      commitAll(repo, 'feat');
      git(repo, ['checkout', '-q', '-b', 'child']);
      writeRepoFile(repo, 'src/child.ts', 'export const c = 1;\n');
      commitAll(repo, 'child');
      const logs: string[] = [];
      const outcome = await runGate({
        cwd: repo,
        baseRef: 'feat',
        log: (text) => logs.push(text),
        ...mockPass(),
      });
      expect(outcome.kind).toBe('green');
      expect(outcome.baseRef).toBe('feat');
      expect(logs.join('')).toContain('base: feat (from --base)\n');
    });
  });

  it('is a GATE ERROR when --base does not resolve', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, {
        baseRef: 'main',
        steps: { tests: { command: 'npm test' } },
      });
      commitAll(repo, 'initial');
      const outcome = await runGate({ cwd: repo, baseRef: 'does-not-exist', ...mockPass() });
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toMatch(/--base/);
        expect(outcome.reason).toMatch(/does-not-exist/);
      }
    });
  });

  it('prints where the resolved base came from', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, {
        baseRef: 'main',
        steps: { tests: { command: 'npm test' } },
      });
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'feat');
      const logs: string[] = [];
      const outcome = await runGate({
        cwd: repo,
        log: (text) => logs.push(text),
        ...mockPass(),
      });
      expect(outcome.kind).toBe('green');
      expect(logs.join('')).toContain('base: main (from config)\n');
    });
  });

  it('is a GATE ERROR when the changed-file count is above maxChangedFiles', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, {
        steps: { tests: { command: 'npm test' } },
        maxChangedFiles: 1,
        setup: ['echo up'],
      });
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'feat');
      writeRepoFile(repo, 'src/untracked.ts', 'export const u = 1;\n');
      let ranCommand = false;
      await withProcessEnv({}, async () => {
        const outcome = await runGate({
          cwd: repo,
          runCommand: async () => {
            ranCommand = true;
            return result({ exitCode: 0, stdout: 'ok\n' });
          },
        });
        expect(outcome.kind).toBe('error');
        expect(outcome.exitCode).toBe(2);
        expect(ranCommand).toBe(false);
        if (outcome.kind === 'error') {
          expect(outcome.reason).toMatch(/changed file count 2 is above maxChangedFiles 1 \(base main\)/);
        }
        const headSha = git(repo, ['rev-parse', 'HEAD']).trim();
        expect(outcome.headSha).toBe(headSha);
        expect(formatReport(outcome)).toContain(`head:     ${headSha}`);
        expect(outcome.changedFileCount).toBe(2);
      }, ['HEIMDALL_ALLOW_WIDE', 'GATE_ALLOW_WIDE']);
    });
  });

  it('continues with a warning when --allow-wide is passed over the file cap', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, {
        steps: { tests: { command: 'npm test' } },
        maxChangedFiles: 1,
      });
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      writeRepoFile(repo, 'src/b.ts', 'export const b = 1;\n');
      commitAll(repo, 'feat');
      await withProcessEnv({}, async () => {
        const logs: string[] = [];
        const outcome = await runGate({
          cwd: repo,
          allowWide: true,
          log: (text) => logs.push(text),
          ...mockPass(),
        });
        expect(outcome.kind).toBe('green');
        expect(outcome.warnings.some((warning) =>
          warning.includes('changed file count 2 is above maxChangedFiles 1 (base main)'),
        )).toBe(true);
        expect(logs.some((line) => line.startsWith('WARNING:'))).toBe(true);
      }, ['HEIMDALL_ALLOW_WIDE', 'GATE_ALLOW_WIDE']);
    });
  });

  it('continues with a warning when HEIMDALL_ALLOW_WIDE=1 is set over the file cap', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, {
        steps: { tests: { command: 'npm test' } },
        maxChangedFiles: 1,
      });
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      writeRepoFile(repo, 'src/b.ts', 'export const b = 1;\n');
      commitAll(repo, 'feat');
      await withProcessEnv({ HEIMDALL_ALLOW_WIDE: '1' }, async () => {
        const outcome = await runGate({ cwd: repo, ...mockPass() });
        expect(outcome.kind).toBe('green');
        expect(outcome.warnings.some((warning) =>
          warning.includes('changed file count 2 is above maxChangedFiles 1 (base main)'),
        )).toBe(true);
      }, ['GATE_ALLOW_WIDE']);
    });
  });

  it('honours GATE_ALLOW_WIDE=1 as a deprecated alias', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, {
        steps: { tests: { command: 'npm test' } },
        maxChangedFiles: 1,
      });
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      writeRepoFile(repo, 'src/b.ts', 'export const b = 1;\n');
      commitAll(repo, 'feat');
      await withProcessEnv({ GATE_ALLOW_WIDE: '1' }, async () => {
        const outcome = await runGate({ cwd: repo, ...mockPass() });
        expect(outcome.kind).toBe('green');
        expect(outcome.warnings).toContain('GATE_ALLOW_WIDE is deprecated; use HEIMDALL_ALLOW_WIDE');
      }, ['HEIMDALL_ALLOW_WIDE']);
    });
  });

  it('prints base, merge-base, and changed-file count before setup and steps', async () => {
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, {
        steps: { tests: { command: 'npm test' } },
        setup: ['echo up'],
      });
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'feat');
      const mergeBase = git(repo, ['merge-base', 'main', 'HEAD']).trim();
      const events: string[] = [];
      const outcome = await runGate({
        cwd: repo,
        log: (text) => events.push(`log:${text}`),
        runCommand: async (command) => {
          events.push(`cmd:${command}`);
          return result({ exitCode: 0, stdout: 'ok\n' });
        },
      });
      expect(outcome.kind).toBe('green');
      const firstCmd = events.findIndex((event) => event.startsWith('cmd:'));
      expect(firstCmd).toBeGreaterThan(0);
      expect(events.slice(0, firstCmd).every((event) => event.startsWith('log:'))).toBe(true);
      expect(events.slice(firstCmd)).toEqual(['cmd:echo up', 'cmd:npm test']);
      const prelude = events.slice(0, firstCmd).join('');
      expect(prelude).toContain('base: main (fallback)\n');
      expect(prelude).toContain(`merge-base: ${mergeBase.slice(0, 7)}\n`);
      expect(prelude).toContain('changed files: 1\n');
    });
  });
});

describe('runGate HEAD movement detection', () => {
  it('returns GATE ERROR with both shas when a step moves HEAD and keeps the starting sha in head:', async () => {
    await seededRepo(async (repo) => {
      const startSha = git(repo, ['rev-parse', 'HEAD']).trim();
      let endSha = '';
      const outcome = await runGate({
        cwd: repo,
        runCommand: async () => {
          writeRepoFile(repo, 'src/other.ts', 'export const other = 2;\n');
          commitAll(repo, 'concurrent commit');
          endSha = git(repo, ['rev-parse', 'HEAD']).trim();
          return result({ exitCode: 0, stdout: 'ok\n' });
        },
      });
      expect(endSha).not.toBe(startSha);
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toBe(
          `the repo's HEAD moved from ${startSha} to ${endSha} during this run (another process changed the checkout); rerun heimdall`,
        );
      }
      expect(outcome.headSha).toBe(startSha);
      const report = formatReport(outcome);
      expect(report).toContain(`head:     ${startSha}`);
      expect(report).not.toContain(`head:     ${endSha}`);
    });
  });

  it('stays green with mockPass when HEAD does not move', async () => {
    await seededRepo(async (repo) => {
      const startSha = git(repo, ['rev-parse', 'HEAD']).trim();
      const outcome = await runGate({ cwd: repo, ...mockPass() });
      expect(outcome.kind).toBe('green');
      expect(outcome.exitCode).toBe(0);
      expect(outcome.headSha).toBe(startSha);
      expect(formatReport(outcome)).toContain(`head:     ${startSha}`);
    });
  });

  it('detects HEAD moving during teardown and reports branch switches', async () => {
    await seededRepo(async (repo) => {
      const startSha = git(repo, ['rev-parse', 'HEAD']).trim();
      let endSha = '';
      const outcome = await runGate({
        cwd: repo,
        runCommand: async (command) => {
          if (command === 'echo down') {
            git(repo, ['checkout', '-q', 'main']);
            endSha = git(repo, ['rev-parse', 'HEAD']).trim();
          }
          return result({ exitCode: 0, stdout: 'ok\n' });
        },
      });
      expect(endSha).not.toBe(startSha);
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toBe(
          `the repo's HEAD moved from ${startSha} to ${endSha} (branch feat -> main) during this run (another process changed the checkout); rerun heimdall`,
        );
      }
      expect(outcome.headSha).toBe(startSha);
      expect(formatReport(outcome)).toContain(`head:     ${startSha}`);
    }, {
      steps: { tests: { command: 'npm test' } },
      teardown: ['echo down'],
    });
  });

  it('detects switching to another branch at the same commit during setup', async () => {
    await seededRepo(async (repo) => {
      const startSha = git(repo, ['rev-parse', 'HEAD']).trim();
      const outcome = await runGate({
        cwd: repo,
        runCommand: async (command) => {
          if (command === 'echo up') {
            git(repo, ['checkout', '-q', '-b', 'other']);
          }
          return result({ exitCode: 0, stdout: 'ok\n' });
        },
      });
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toBe(
          `the repo's HEAD branch moved from feat to other during this run (another process changed the checkout); rerun heimdall`,
        );
      }
      expect(outcome.headSha).toBe(startSha);
    }, {
      setup: ['echo up'],
      steps: { tests: { command: 'npm test' } },
    });
  });
});

describe('runGate node-heap', () => {
  const knipCurrent = JSON.stringify({
    files: [],
    issues: [{ file: 'src/new.ts', exports: [{ name: 'value', line: 1 }] }],
  });
  const knipBase = JSON.stringify({ files: [], issues: [] });
  const lifecycleConfig = {
    setup: ['echo up'],
    steps: { knip: { command: 'knip --reporter json' } },
    teardown: ['echo down'],
  };

  function captureLifecycleCommand(
    seen: Array<{ command: string; cwd: string; nodeOptions: string | undefined }>,
  ) {
    return async (command: string, cwd: string, env: NodeJS.ProcessEnv) => {
      seen.push({ command, cwd, nodeOptions: env.NODE_OPTIONS });
      if (command === 'knip --reporter json') {
        return cwd.includes('merge-base')
          ? result({ exitCode: 0, stdout: knipBase })
          : result({ exitCode: 1, stdout: knipCurrent });
      }
      return result({ exitCode: 0, stdout: 'ok\n' });
    };
  }

  it('leaves child NODE_OPTIONS unchanged and reports node-heap: default when neither flag nor env is set', async () => {
    await seededRepo(async (repo) => {
      for (const existing of [undefined, '--enable-source-maps']) {
        const seen: Array<{ command: string; nodeOptions: string | undefined }> = [];
        const overrides = existing === undefined ? {} : { NODE_OPTIONS: existing };
        const unset = existing === undefined ? ['NODE_OPTIONS', 'HEIMDALL_NODE_HEAP_MB'] : ['HEIMDALL_NODE_HEAP_MB'];
        await withProcessEnv(overrides, async () => {
          const outcome = await runGate({
            cwd: repo,
            runCommand: async (command, cwd, env) => {
              seen.push({ command, nodeOptions: env.NODE_OPTIONS });
              return result({ exitCode: 0, stdout: 'ok\n' });
            },
          });
          expect(outcome.kind).toBe('green');
          expect(outcome.warnings).toEqual([]);
          expect(outcome.nodeHeap).toEqual({ kind: 'default' });
          expect(formatReport(outcome)).toContain('node-heap: default');
        }, unset);
        expect(seen).toEqual([
          { command: 'echo up', nodeOptions: existing },
          { command: 'npm test', nodeOptions: existing },
          { command: 'echo down', nodeOptions: existing },
        ]);
      }
    }, {
      setup: ['echo up'],
      steps: { tests: { command: 'npm test' } },
      teardown: ['echo down'],
    });
  });

  it('appends --max-old-space-size for setup, steps, merge-base reruns, and teardown via --node-heap', async () => {
    await seededRepo(async (repo) => {
      const seen: Array<{ command: string; cwd: string; nodeOptions: string | undefined }> = [];
      await withProcessEnv({ NODE_OPTIONS: '--enable-source-maps' }, async () => {
        const outcome = await runGate({
          cwd: repo,
          nodeHeapMb: 8192,
          runCommand: captureLifecycleCommand(seen),
        });
        expect(outcome.kind).toBe('red');
        expect(outcome.warnings).toEqual([]);
        expect(outcome.nodeHeap).toEqual({ kind: 'configured', mb: 8192, source: 'cli' });
        expect(formatReport(outcome)).toContain('node-heap: 8192 MB (from --node-heap)');
      }, ['HEIMDALL_NODE_HEAP_MB']);
      expect(seen.map((entry) => entry.command)).toEqual([
        'echo up',
        'knip --reporter json',
        'knip --reporter json',
        'echo down',
      ]);
      expect(seen.some((entry) => entry.cwd.includes('merge-base'))).toBe(true);
      expect(seen.every((entry) => entry.nodeOptions === '--enable-source-maps --max-old-space-size=8192')).toBe(
        true,
      );
    }, lifecycleConfig);
  });

  it('applies HEIMDALL_NODE_HEAP_MB when --node-heap is not set, and lets --node-heap win over env', async () => {
    await seededRepo(async (repo) => {
      const envSeen: Array<{ command: string; cwd: string; nodeOptions: string | undefined }> = [];
      await withProcessEnv({ HEIMDALL_NODE_HEAP_MB: '8192' }, async () => {
        const outcome = await runGate({
          cwd: repo,
          runCommand: captureLifecycleCommand(envSeen),
        });
        expect(outcome.kind).toBe('red');
        expect(outcome.nodeHeap).toEqual({ kind: 'configured', mb: 8192, source: 'env' });
        expect(formatReport(outcome)).toContain('node-heap: 8192 MB (from HEIMDALL_NODE_HEAP_MB)');
      }, ['NODE_OPTIONS']);
      expect(envSeen.map((entry) => entry.nodeOptions)).toEqual([
        '--max-old-space-size=8192',
        '--max-old-space-size=8192',
        '--max-old-space-size=8192',
        '--max-old-space-size=8192',
      ]);

      const overrideSeen: Array<{ command: string; cwd: string; nodeOptions: string | undefined }> = [];
      await withProcessEnv({ HEIMDALL_NODE_HEAP_MB: '4096' }, async () => {
        const outcome = await runGate({
          cwd: repo,
          nodeHeapMb: 8192,
          runCommand: captureLifecycleCommand(overrideSeen),
        });
        expect(outcome.kind).toBe('red');
        expect(outcome.nodeHeap).toEqual({ kind: 'configured', mb: 8192, source: 'cli' });
        expect(formatReport(outcome)).toContain('node-heap: 8192 MB (from --node-heap)');
      }, ['NODE_OPTIONS']);
      expect(overrideSeen.every((entry) => entry.nodeOptions === '--max-old-space-size=8192')).toBe(true);
    }, lifecycleConfig);
  });

  it('leaves an existing NODE_OPTIONS --max-old-space-size alone, warns, and notes NODE_OPTIONS in the summary', async () => {
    await seededRepo(async (repo) => {
      for (const existing of [
        '--max-old-space-size=4096',
        '--enable-source-maps --max-old-space-size 4096',
        '--max_old_space_size=4096',
      ]) {
        const seen: Array<string | undefined> = [];
        await withProcessEnv({ NODE_OPTIONS: existing }, async () => {
          const outcome = await runGate({
            cwd: repo,
            nodeHeapMb: 8192,
            runCommand: async (command, cwd, env) => {
              seen.push(env.NODE_OPTIONS);
              return result({ exitCode: 0, stdout: 'ok\n' });
            },
          });
          expect(outcome.kind).toBe('green');
          expect(outcome.warnings.some((warning) => warning.includes('NODE_OPTIONS') && warning.includes('--node-heap 8192'))).toBe(true);
          expect(outcome.nodeHeap).toEqual({ kind: 'node-options', mb: 4096 });
          const report = formatReport(outcome);
          expect(report).toMatch(/WARNING:\s+NODE_OPTIONS already sets --max-old-space-size/);
          expect(report).toContain('node-heap: 4096 MB (from NODE_OPTIONS)');
        }, ['HEIMDALL_NODE_HEAP_MB']);
        expect(seen).toEqual([existing]);
      }

      // Same behavior when HEIMDALL_NODE_HEAP_MB is set instead of --node-heap.
      const envConflictSeen: Array<string | undefined> = [];
      await withProcessEnv({ NODE_OPTIONS: '--max-old-space-size=4096', HEIMDALL_NODE_HEAP_MB: '8192' }, async () => {
        const outcome = await runGate({
          cwd: repo,
          runCommand: async (command, cwd, env) => {
            envConflictSeen.push(env.NODE_OPTIONS);
            return result({ exitCode: 0, stdout: 'ok\n' });
          },
        });
        expect(outcome.kind).toBe('green');
        expect(outcome.warnings.some((warning) => warning.includes('HEIMDALL_NODE_HEAP_MB=8192'))).toBe(true);
        expect(formatReport(outcome)).toContain('node-heap: 4096 MB (from NODE_OPTIONS)');
      });
      expect(envConflictSeen).toEqual(['--max-old-space-size=4096']);

      // When NODE_OPTIONS sets --max-old-space-size and neither flag nor env is set,
      // leave it alone without warning and report NODE_OPTIONS as the active limit.
      await withProcessEnv({ NODE_OPTIONS: '--max-old-space-size=4096' }, async () => {
        const outcome = await runGate({
          cwd: repo,
          runCommand: async () => result({ exitCode: 0, stdout: 'ok\n' }),
        });
        expect(outcome.kind).toBe('green');
        expect(outcome.warnings).toEqual([]);
        expect(formatReport(outcome)).toContain('node-heap: 4096 MB (from NODE_OPTIONS)');
      }, ['HEIMDALL_NODE_HEAP_MB']);
    });
  });

  it('does not confuse unrelated NODE_OPTIONS substrings with --max-old-space-size', async () => {
    await seededRepo(async (repo) => {
      const existing = '--require ./my-max-old-space-size.js';
      const seen: Array<string | undefined> = [];
      await withProcessEnv({ NODE_OPTIONS: existing }, async () => {
        const outcome = await runGate({
          cwd: repo,
          nodeHeapMb: 8192,
          runCommand: async (command, cwd, env) => {
            seen.push(env.NODE_OPTIONS);
            return result({ exitCode: 0, stdout: 'ok\n' });
          },
        });
        expect(outcome.kind).toBe('green');
        expect(outcome.warnings).toEqual([]);
      }, ['HEIMDALL_NODE_HEAP_MB']);
      expect(seen).toEqual([`${existing} --max-old-space-size=8192`]);
    });
  });

  it('returns GATE ERROR (exit 2) for empty, non-integer, or non-positive HEIMDALL_NODE_HEAP_MB', async () => {
    await seededRepo(async (repo) => {
      for (const bad of ['', '   ', '0', '-1', '4.5', 'abc', '8192mb', '1e4']) {
        let ran = false;
        await withProcessEnv({ HEIMDALL_NODE_HEAP_MB: bad }, async () => {
          const outcome = await runGate({
            cwd: repo,
            runCommand: async () => {
              ran = true;
              return result({ exitCode: 0, stdout: 'ok\n' });
            },
          });
          expect(outcome.kind).toBe('error');
          expect(outcome.exitCode).toBe(2);
          if (outcome.kind === 'error') {
            expect(outcome.reason).toContain('HEIMDALL_NODE_HEAP_MB');
          }
          expect(outcome.nodeHeap).toBeUndefined();
        }, ['NODE_OPTIONS']);
        expect(ran).toBe(false);
      }
    });
  });
});

describe('runGate crash classification', () => {
  it('surfaces structured crash details and heap-aware GATE ERROR lines for default, cli, env, and NODE_OPTIONS', async () => {
    await seededRepo(async (repo) => {
      const repoName = path.basename(repo);
      const crashing = async () =>
        result({
          exitCode: 134,
          stdout: '',
          stderr: 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
        });

      await withProcessEnv({}, async () => {
        const outcome = await runGate({ cwd: repo, runCommand: crashing });
        expect(outcome.kind).toBe('error');
        expect(outcome.exitCode).toBe(2);
        const step = outcome.steps.find((s) => s.name === 'eslint');
        expect(step?.kind).toBe('error');
        if (step?.kind === 'error') {
          expect(step.reason).toBe('eslint crashed (OOM, exit 134 / SIGABRT); try --node-heap 8192');
          expect(step.crash).toEqual({
            signal: null,
            exitCode: 134,
            heapMb: null,
            nodeVersion: process.version,
            repo: repoName,
          });
        }
        expect(formatReport(outcome)).toContain(
          'GATE ERROR: eslint crashed (OOM, exit 134 / SIGABRT); try --node-heap 8192',
        );
      }, ['HEIMDALL_NODE_HEAP_MB', 'NODE_OPTIONS']);

      await withProcessEnv({}, async () => {
        const outcome = await runGate({ cwd: repo, nodeHeapMb: 8192, runCommand: crashing });
        expect(outcome.kind).toBe('error');
        const step = outcome.steps.find((s) => s.name === 'eslint');
        if (step?.kind === 'error') {
          expect(step.reason).toBe(
            'eslint crashed (OOM, exit 134 / SIGABRT); node-heap was 8192 MB (from --node-heap)',
          );
          expect(step.crash?.heapMb).toBe(8192);
        }
      }, ['HEIMDALL_NODE_HEAP_MB', 'NODE_OPTIONS']);

      await withProcessEnv({ HEIMDALL_NODE_HEAP_MB: '4096' }, async () => {
        const outcome = await runGate({ cwd: repo, runCommand: crashing });
        expect(outcome.kind).toBe('error');
        const step = outcome.steps.find((s) => s.name === 'eslint');
        if (step?.kind === 'error') {
          expect(step.reason).toBe(
            'eslint crashed (OOM, exit 134 / SIGABRT); node-heap was 4096 MB (from HEIMDALL_NODE_HEAP_MB)',
          );
          expect(step.crash?.heapMb).toBe(4096);
        }
      }, ['NODE_OPTIONS']);

      await withProcessEnv({ NODE_OPTIONS: '--max-old-space-size=6144' }, async () => {
        const outcome = await runGate({ cwd: repo, runCommand: crashing });
        expect(outcome.kind).toBe('error');
        const step = outcome.steps.find((s) => s.name === 'eslint');
        if (step?.kind === 'error') {
          expect(step.reason).toBe(
            'eslint crashed (OOM, exit 134 / SIGABRT); node-heap was 6144 MB (from NODE_OPTIONS)',
          );
          expect(step.crash?.heapMb).toBe(6144);
        }
      }, ['HEIMDALL_NODE_HEAP_MB']);
    }, { steps: { eslint: { command: 'npx eslint -f json' } } });
  });

  it('classifies a real Node OOM child process as a crash GATE ERROR without creating side log files', async () => {
    const oomCommand = `${process.execPath} --max-old-space-size=16 -e "const a = []; while (true) a.push(new Array(10000).fill(1));"`;
    await seededRepo(async (repo) => {
      const beforeEntries = fs.readdirSync(repo).sort();
      await withProcessEnv({}, async () => {
        const outcome = await runGate({ cwd: repo });
        expect(outcome.kind).toBe('error');
        expect(outcome.exitCode).toBe(2);
        const step = outcome.steps.find((s) => s.name === 'eslint');
        expect(step?.kind).toBe('error');
        if (step?.kind === 'error') {
          expect(step.reason).toContain('eslint crashed (OOM,');
          expect(step.reason).toContain('try --node-heap 8192');
          expect(step.reason).not.toContain('output is not JSON');
          expect(step.crash).toBeDefined();
          expect(step.crash?.heapMb).toBeNull();
          expect(step.crash?.nodeVersion).toBe(process.version);
          expect(step.crash?.repo).toBe(path.basename(repo));
          expect(step.crash?.signal === 'SIGABRT' || step.crash?.exitCode === 134).toBe(true);
        }
      }, ['HEIMDALL_NODE_HEAP_MB', 'NODE_OPTIONS']);
      expect(fs.readdirSync(repo).sort()).toEqual(beforeEntries);
    }, { steps: { eslint: { command: oomCommand } } });
  });

  it('attaches crash details when a setup command crashes', async () => {
    await seededRepo(async (repo) => {
      await withProcessEnv({}, async () => {
        const outcome = await runGate({
          cwd: repo,
          runCommand: async () => result({ exitCode: 139, stdout: '', stderr: '' }),
        });
        expect(outcome.kind).toBe('error');
        expect(outcome.exitCode).toBe(2);
        const step = outcome.steps.find((s) => s.name === 'setup');
        expect(step?.kind).toBe('error');
        if (step?.kind === 'error') {
          expect(step.reason).toBe('setup crashed (exit 139 / SIGSEGV); try --node-heap 8192');
          expect(step.crash).toEqual({
            signal: null,
            exitCode: 139,
            heapMb: null,
            nodeVersion: process.version,
            repo: path.basename(repo),
          });
        }
      }, ['HEIMDALL_NODE_HEAP_MB', 'NODE_OPTIONS']);
    }, { setup: ['node seed.js'], steps: { tests: { command: 'npm test' } } });
  });
});

describe('posixShellQuote', () => {
  it('keeps $ and backticks literal when interpolated into sh', () => {
    const printed = execFileSync('sh', ['-c', `printf '%s' ${posixShellQuote('$HOME and `uname`')}`], {
      encoding: 'utf8',
    });
    expect(printed).toBe('$HOME and `uname`');
  });
});

function eslintLegacyPayload(cwd: string, message: string): string {
  return JSON.stringify([
    {
      filePath: path.join(cwd, 'src/legacy.ts'),
      messages: [{ line: 1, ruleId: 'no-unused-vars', message, severity: 2 }],
    },
  ]);
}

function isBaselineCwd(cwd: string, repo: string): boolean {
  return fs.realpathSync(cwd) !== fs.realpathSync(repo);
}

describe('shared merge-base copy', () => {
  const ALL_BASELINE_STEPS_CONFIG = {
    steps: {
      eslint: { command: 'eslint -f json' },
      knip: { command: 'knip --reporter json' },
      'knip-production': { command: 'knip --production --reporter json' },
      architecture: { command: 'depcruise src --output-type json' },
    },
  };

  const eslintPayload = eslintLegacyPayload;

  function knipPayload(name?: string): string {
    return JSON.stringify({
      files: [],
      issues: name === undefined ? [] : [{ file: 'src/legacy.ts', exports: [{ name, line: 1 }] }],
    });
  }

  function archPayload(to?: string): string {
    return JSON.stringify({
      summary: {
        violations:
          to === undefined ? [] : [{ from: 'src/legacy.ts', to, rule: { name: 'no-cycles', severity: 'error' } }],
      },
    });
  }

  it('CONTRACT: materializes the merge-base at most once across eslint, knip, knip-production, and architecture and runs every baseline command in that one copy', async () => {
    await seededRepo(async (repo) => {
      materializeSpy.reset();
      const baseCwds: string[] = [];
      try {
        const outcome = await runGate({
          cwd: repo,
          runCommand: async (command, cwd) => {
            const isBase = isBaselineCwd(cwd, repo);
            if (isBase) {
              baseCwds.push(cwd);
              expect(fs.existsSync(path.join(cwd, 'src/legacy.ts'))).toBe(true);
              expect(fs.existsSync(path.join(cwd, 'src/new.ts'))).toBe(false);
            }
            if (command === 'eslint -f json') {
              return result({
                exitCode: 1,
                stdout: eslintPayload(cwd, isBase ? 'pre-existing' : 'new eslint issue'),
              });
            }
            if (command === 'knip --reporter json') {
              return result({ exitCode: 1, stdout: knipPayload(isBase ? undefined : 'unusedHelper') });
            }
            if (command === 'knip --production --reporter json') {
              return result({ exitCode: 1, stdout: knipPayload('preExistingProd') });
            }
            if (command === 'depcruise src --output-type json') {
              return result({ exitCode: 1, stdout: archPayload(isBase ? undefined : 'src/forbidden.ts') });
            }
            return result({ exitCode: 0, stdout: '' });
          },
        });

        expect(materializeSpy.calls).toBe(1);
        expect(baseCwds).toHaveLength(4);
        expect(new Set(baseCwds).size).toBe(1);
        const sharedDir = baseCwds[0];
        expect(sharedDir).toBeDefined();
        if (sharedDir !== undefined) {
          expect(fs.existsSync(sharedDir)).toBe(false);
        }
        expect(outcome.kind).toBe('red');
        expect(outcome.steps.find((s) => s.name === 'eslint')?.kind).toBe('fail');
        expect(outcome.steps.find((s) => s.name === 'knip')?.kind).toBe('fail');
        expect(outcome.steps.find((s) => s.name === 'knip-production')?.kind).toBe('pass');
        expect(outcome.steps.find((s) => s.name === 'architecture')?.kind).toBe('fail');
      } finally {
        materializeSpy.reset();
      }
    }, ALL_BASELINE_STEPS_CONFIG);
  });

  it('GUARD: does not materialize the merge-base when no step needs a baseline', async () => {
    await seededRepo(async (repo) => {
      materializeSpy.reset();
      try {
        const outcome = await runGate({
          cwd: repo,
          runCommand: async (command) => {
            if (command === 'eslint -f json') {
              return result({ exitCode: 0, stdout: '[]' });
            }
            if (command.startsWith('knip')) {
              return result({ exitCode: 0, stdout: knipPayload() });
            }
            if (command.startsWith('depcruise')) {
              return result({ exitCode: 0, stdout: archPayload() });
            }
            return result({ exitCode: 0, stdout: '' });
          },
        });
        expect(outcome.kind).toBe('green');
        expect(materializeSpy.calls).toBe(0);
      } finally {
        materializeSpy.reset();
      }
    }, ALL_BASELINE_STEPS_CONFIG);
  });

  it('CONTRACT: memoizes a materialize failure across baseline steps while each step still reports cannot compute <step> baseline at <sha>', async () => {
    await seededRepo(async (repo) => {
      const mergeBaseSha = git(repo, ['merge-base', 'main', 'HEAD']).trim();
      materializeSpy.reset();
      materializeSpy.failError = 'simulated materialize failure';
      try {
        const outcome = await runGate({
          cwd: repo,
          runCommand: async (command, cwd) => {
            if (command === 'eslint -f json') {
              return result({ exitCode: 1, stdout: eslintPayload(cwd, 'off-added-line error') });
            }
            if (command.startsWith('knip')) {
              return result({ exitCode: 1, stdout: knipPayload('unusedExport') });
            }
            if (command.startsWith('depcruise')) {
              return result({ exitCode: 1, stdout: archPayload('src/bad.ts') });
            }
            return result({ exitCode: 0, stdout: '' });
          },
        });
        expect(materializeSpy.calls).toBe(1);
        expect(outcome.kind).toBe('error');
        for (const stepName of ['eslint', 'knip', 'knip-production', 'architecture'] as const) {
          const step = outcome.steps.find((s) => s.name === stepName);
          expect(step).toEqual({
            kind: 'error',
            name: stepName,
            reason: `cannot compute ${stepName} baseline at ${mergeBaseSha}: simulated materialize failure`,
          });
        }
      } finally {
        materializeSpy.reset();
      }
    }, ALL_BASELINE_STEPS_CONFIG);
  });

  it('CONTRACT: keeps the merge-base copy alive across steps and removes it in runner finally on completion, step error, and abort', async () => {
    const twoStepsConfig = {
      steps: {
        eslint: { command: 'eslint -f json' },
        knip: { command: 'knip --reporter json' },
      },
    };

    // 1. Normal completion: copy stays alive after eslint finishes (visible when knip starts), removed in runner finally.
    await seededRepo(async (repo) => {
      let baseDir: string | undefined;
      let tmpDirSeen: string | undefined;
      let existedWhenKnipStarted = false;
      const outcome = await runGate({
        cwd: repo,
        runCommand: async (command, cwd, env) => {
          tmpDirSeen = env[TMP_ENV];
          if (command === 'eslint -f json') {
            if (isBaselineCwd(cwd, repo)) {
              baseDir = cwd;
            }
            return result({ exitCode: 1, stdout: eslintPayload(cwd, 'pre-existing') });
          }
          if (command === 'knip --reporter json') {
            if (!isBaselineCwd(cwd, repo) && baseDir !== undefined) {
              existedWhenKnipStarted = fs.existsSync(baseDir);
            }
            return result({ exitCode: 1, stdout: knipPayload('pre-existing') });
          }
          return result({ exitCode: 0, stdout: '' });
        },
      });
      expect(outcome.kind).toBe('green');
      expect(baseDir).toBeDefined();
      expect(existedWhenKnipStarted).toBe(true);
      if (baseDir !== undefined) {
        expect(fs.existsSync(baseDir)).toBe(false);
      }
      if (tmpDirSeen !== undefined) {
        expect(fs.existsSync(tmpDirSeen)).toBe(false);
      }
    }, twoStepsConfig);

    // 2. Step crash after materialization: copy is still removed in runner finally.
    await seededRepo(async (repo) => {
      let baseDir: string | undefined;
      const outcome = await runGate({
        cwd: repo,
        runCommand: async (command, cwd) => {
          if (command === 'eslint -f json') {
            if (isBaselineCwd(cwd, repo)) {
              baseDir = cwd;
            }
            return result({ exitCode: 1, stdout: eslintPayload(cwd, 'pre-existing') });
          }
          throw new Error('step exploded');
        },
      });
      expect(outcome.kind).toBe('error');
      expect(baseDir).toBeDefined();
      if (baseDir !== undefined) {
        expect(fs.existsSync(baseDir)).toBe(false);
      }
    }, twoStepsConfig);

    // 3. Abort after materialization: copy is removed in runner finally.
    await seededRepo(async (repo) => {
      const controller = new AbortController();
      let baseDir: string | undefined;
      const outcome = await runGate({
        cwd: repo,
        abortSignal: controller.signal,
        runCommand: async (command, cwd) => {
          if (command === 'eslint -f json') {
            if (isBaselineCwd(cwd, repo)) {
              baseDir = cwd;
              controller.abort('SIGINT');
            }
            return result({ exitCode: 1, stdout: eslintPayload(cwd, 'pre-existing') });
          }
          return result({ exitCode: 0, stdout: '' });
        },
      });
      expect(outcome.kind).toBe('error');
      expect(baseDir).toBeDefined();
      if (baseDir !== undefined) {
        expect(fs.existsSync(baseDir)).toBe(false);
      }
    }, twoStepsConfig);
  });

  it('CONTRACT: surfaces materializeCommit submodule and LFS notes as run warnings once per run', async () => {
    await withTempRepo(async (repo) => {
      const config = {
        steps: {
          eslint: { command: 'eslint -f json' },
          knip: { command: 'knip --reporter json' },
        },
      };
      writeGateConfig(repo, config);
      writeRepoFile(repo, 'src/legacy.ts', 'const leftover = 1;\n');
      writeRepoFile(repo, '.gitattributes', 'assets/*.bin filter=lfs diff=lfs merge=lfs -text\n');
      writeRepoFile(repo, 'assets/blob.bin', 'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 1\n');
      git(repo, [
        '-c',
        'filter.lfs.clean=',
        '-c',
        'filter.lfs.smudge=',
        '-c',
        'filter.lfs.process=',
        '-c',
        'filter.lfs.required=false',
        'add',
        '-A',
      ]);
      // Add a submodule gitlink (mode 160000) directly to the index without any network fetch.
      const subSha = '1111111111111111111111111111111111111111';
      git(repo, ['update-index', '--add', '--cacheinfo', `160000,${subSha},vendor/sub`]);
      git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'base with submodule and lfs']);
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/new.ts', 'export const n = 1;\n');
      git(repo, ['add', 'src/new.ts']);
      git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'feat']);

      materializeSpy.reset();
      try {
        const outcome = await runGate({
          cwd: repo,
          runCommand: async (command, cwd) => {
            if (command === 'eslint -f json') {
              return result({ exitCode: 1, stdout: eslintPayload(cwd, 'pre-existing') });
            }
            if (command === 'knip --reporter json') {
              return result({ exitCode: 1, stdout: knipPayload('pre-existing') });
            }
            return result({ exitCode: 0, stdout: '' });
          },
        });
        expect(materializeSpy.calls).toBe(1);
        expect(outcome.kind).toBe('green');
        expect(outcome.warnings).toEqual([
          '1 submodule path(s) not populated: vendor/sub',
          '1 LFS path(s) not smudged: assets/blob.bin',
        ]);
        const report = formatReport(outcome);
        expect(report).toContain('WARNING:  1 submodule path(s) not populated: vendor/sub');
        expect(report).toContain('WARNING:  1 LFS path(s) not smudged: assets/blob.bin');
      } finally {
        materializeSpy.reset();
      }
    });
  });

  it('CONTRACT: shares node_modules once per run and sets pnpm_config_verify_deps_before_run=false on every baseline step', async () => {
    const twoStepsConfig = {
      steps: {
        eslint: { command: 'eslint -f json' },
        knip: { command: 'knip --reporter json' },
      },
    };
    await withTempRepo(async (repo) => {
      writeGateConfig(repo, twoStepsConfig);
      writeRepoFile(repo, '.gitignore', 'node_modules\n');
      writeRepoFile(repo, 'src/legacy.ts', 'const leftover = 1;\n');
      writeRepoFile(repo, 'packages/app/index.js', 'export const app = 1;\n');
      commitAll(repo, 'base');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/new.ts', 'export const n = 1;\n');
      commitAll(repo, 'feat');

      fs.mkdirSync(path.join(repo, 'node_modules', 'root-dep'), { recursive: true });
      writeRepoFile(repo, 'node_modules/root-dep/id.txt', 'live\n');
      fs.mkdirSync(path.join(repo, 'packages', 'app', 'node_modules', 'app-dep'), { recursive: true });
      writeRepoFile(repo, 'packages/app/node_modules/app-dep/id.txt', 'app\n');

      const packagesReal = fs.realpathSync(path.join(repo, 'packages'));
      const rootDepReal = fs.realpathSync(path.join(repo, 'node_modules', 'root-dep'));
      let packagesWalkCount = 0;
      let rootDepLinkCount = 0;
      const realReaddirSync = fs.readdirSync.bind(fs);
      const realSymlinkSync = fs.symlinkSync.bind(fs);
      const readdirSpy = vi.spyOn(fs, 'readdirSync').mockImplementation((...args: Parameters<typeof fs.readdirSync>) => {
        if (path.resolve(String(args[0])) === packagesReal) {
          packagesWalkCount += 1;
        }
        return realReaddirSync(...args);
      });
      const symlinkSpy = vi.spyOn(fs, 'symlinkSync').mockImplementation((...args: Parameters<typeof fs.symlinkSync>) => {
        if (path.resolve(String(args[0])) === rootDepReal) {
          rootDepLinkCount += 1;
        }
        return realSymlinkSync(...args);
      });

      const livePnpmFlags: Array<string | undefined> = [];
      const basePnpmFlags: Array<string | undefined> = [];
      try {
        await withProcessEnv({}, async () => {
          const outcome = await runGate({
            cwd: repo,
            runCommand: async (command, cwd, env) => {
              if (isBaselineCwd(cwd, repo)) {
                basePnpmFlags.push(env.pnpm_config_verify_deps_before_run);
                expect(fs.lstatSync(path.join(cwd, 'node_modules', 'root-dep')).isSymbolicLink()).toBe(true);
              } else {
                livePnpmFlags.push(env.pnpm_config_verify_deps_before_run);
              }
              if (command === 'eslint -f json') {
                return result({ exitCode: 1, stdout: eslintPayload(cwd, 'pre-existing') });
              }
              if (command === 'knip --reporter json') {
                return result({ exitCode: 1, stdout: knipPayload('pre-existing') });
              }
              return result({ exitCode: 0, stdout: '' });
            },
          });
          expect(outcome.kind).toBe('green');
        }, ['pnpm_config_verify_deps_before_run']);

        expect(packagesWalkCount).toBe(1);
        expect(rootDepLinkCount).toBe(1);
        expect(livePnpmFlags).toEqual([undefined, undefined]);
        expect(basePnpmFlags).toEqual(['false', 'false']);
      } finally {
        readdirSpy.mockRestore();
        symlinkSpy.mockRestore();
      }
    });
  });
});

describe('run tmpDir and exit-hook cleanup', () => {
  const ESLINT_AND_KNIP_CONFIG = {
    steps: {
      eslint: { command: 'eslint -f json' },
      knip: { command: 'knip --reporter json' },
    },
  };

  it('GUARD: removes heimdall-run-* tmpDir and its merge-base copy on normal, GATE ERROR, and abort exits', async () => {
    const runPath = async (mode: 'normal' | 'error' | 'abort'): Promise<void> => {
      await seededRepo(async (repo) => {
        const abort = new AbortController();
        let tmpDir: string | undefined;
        let baseDir: string | undefined;
        const outcome = await runGate({
          cwd: repo,
          ...(mode === 'abort' ? { abortSignal: abort.signal } : {}),
          runCommand: async (command, cwd, env) => {
            tmpDir = env[TMP_ENV];
            if (command === 'eslint -f json') {
              if (isBaselineCwd(cwd, repo)) {
                baseDir = cwd;
                if (mode === 'abort') {
                  abort.abort('SIGTERM');
                }
              }
              return result({ exitCode: 1, stdout: eslintLegacyPayload(cwd, 'pre-existing') });
            }
            if (mode === 'error') {
              return result({ exitCode: 127, stderr: 'command not found' });
            }
            return result({ exitCode: 0, stdout: JSON.stringify({ files: [], issues: [] }) });
          },
        });
        expect(outcome.kind).toBe(mode === 'normal' ? 'green' : 'error');
        expect(tmpDir).toMatch(/heimdall-run-/);
        expect(baseDir).toBeDefined();
        if (tmpDir !== undefined && baseDir !== undefined) {
          expect(baseDir.startsWith(tmpDir)).toBe(true);
          expect(fs.existsSync(baseDir)).toBe(false);
          expect(fs.existsSync(tmpDir)).toBe(false);
        }
      }, ESLINT_AND_KNIP_CONFIG);
    };

    await runPath('normal');
    await runPath('error');
    await runPath('abort');
  });

  it('CONTRACT: installs a synchronous process exit hook during a run and removes it on normal and GATE ERROR completion', async () => {
    for (const mode of ['normal', 'error'] as const) {
      await seededRepo(async (repo) => {
        const before = process.listeners('exit');
        let countDuringRun: number | undefined;
        const outcome = await runGate({
          cwd: repo,
          runCommand: async () => {
            countDuringRun = process.listeners('exit').length;
            if (mode === 'error') {
              return result({ exitCode: 127, stderr: 'command not found' });
            }
            return result({ exitCode: 0, stdout: 'ok\n' });
          },
        });
        expect(outcome.kind).toBe(mode === 'normal' ? 'green' : 'error');
        expect(countDuringRun).toBe(before.length + 1);
        expect(process.listeners('exit')).toEqual(before);
      });
    }
  });

  it('CONTRACT: synchronous process exit hook removes heimdall-run-* tmpDir, its merge-base copy, and kills live child groups when finally is skipped', async () => {
    await seededRepo(async (repo) => {
      const before = process.listeners('exit');
      const pidFile = path.join(repo, 'live.pid');
      let tmpDir: string | undefined;
      let baseDir: string | undefined;
      let tmpExistedBeforeHook = false;
      let baseExistedBeforeHook = false;
      let tmpExistedRightAfterHook = true;
      let baseExistedRightAfterHook = true;
      let livePid: number | undefined;
      let liveAliveAfterHook = true;
      let addedHookCount = 0;

      const outcome = await runGate({
        cwd: repo,
        runCommand: async (command, cwd, env, options) => {
          tmpDir = env[TMP_ENV];
          if (command === 'eslint -f json') {
            if (isBaselineCwd(cwd, repo)) {
              baseDir = cwd;
            }
            return result({ exitCode: 1, stdout: eslintLegacyPayload(cwd, 'pre-existing') });
          }
          const childCmd = nodeCommand(atomicPidFileSnippet(pidFile, { ignoreSigterm: true }));
          const pending = realRunCommand(childCmd, cwd, env, { ...options, timeoutMs: 30_000 });
          try {
            livePid = Number(await waitForFile(pidFile, 10_000));
            expect(isProcessAlive(livePid)).toBe(true);
            const added = process.listeners('exit').filter((listener) => !before.includes(listener));
            addedHookCount = added.length;
            tmpExistedBeforeHook = tmpDir !== undefined && fs.existsSync(tmpDir);
            baseExistedBeforeHook = baseDir !== undefined && fs.existsSync(baseDir);

            // Simulate Node firing synchronous `exit` listeners on a path that skips `finally`.
            const hook = added[0];
            if (hook !== undefined) {
              hook(2);
            }

            tmpExistedRightAfterHook = tmpDir !== undefined && fs.existsSync(tmpDir);
            baseExistedRightAfterHook = baseDir !== undefined && fs.existsSync(baseDir);
            await pending;
            liveAliveAfterHook = isProcessAlive(livePid);
          } finally {
            if (livePid !== undefined && isProcessAlive(livePid)) {
              try {
                process.kill(livePid, 'SIGKILL');
              } catch {
                // already exited
              }
            }
            await pending;
          }
          return result({ exitCode: 0, stdout: JSON.stringify({ files: [], issues: [] }) });
        },
      });

      expect(outcome.kind).toBe('green');
      expect(addedHookCount).toBe(1);
      expect(tmpExistedBeforeHook).toBe(true);
      expect(baseExistedBeforeHook).toBe(true);
      expect(tmpExistedRightAfterHook).toBe(false);
      expect(baseExistedRightAfterHook).toBe(false);
      expect(livePid).toBeDefined();
      expect(liveAliveAfterHook).toBe(false);
      expect(process.listeners('exit')).toEqual(before);
    }, ESLINT_AND_KNIP_CONFIG);
  }, 20_000);

  it('CONTRACT: keeps heimdall-run-* tmpDir and exit hook active until teardown finishes, then removes both', async () => {
    await seededRepo(async (repo) => {
      const before = process.listeners('exit');
      let tmpDir: string | undefined;
      let tmpExistedDuringTeardown = false;
      let hookCountDuringTeardown = 0;

      const outcome = await runGate({
        cwd: repo,
        runCommand: async (command, cwd, env) => {
          if (command === 'echo down') {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 15);
            });
            tmpDir = env[TMP_ENV];
            tmpExistedDuringTeardown = tmpDir !== undefined && fs.existsSync(tmpDir);
            hookCountDuringTeardown = process.listeners('exit').length;
          }
          return result({ exitCode: 0, stdout: `${cwd}\n` });
        },
      });

      expect(outcome.kind).toBe('green');
      expect(tmpExistedDuringTeardown).toBe(true);
      expect(hookCountDuringTeardown).toBe(before.length + 1);
      expect(tmpDir).toMatch(/heimdall-run-/);
      if (tmpDir !== undefined) {
        expect(fs.existsSync(tmpDir)).toBe(false);
      }
      expect(process.listeners('exit')).toEqual(before);
    }, {
      steps: { tests: { command: 'npm test' } },
      teardown: ['echo down'],
    });
  });

  it('CONTRACT: cleans up tmpDir and registered hooks when setup after mkdtempSync throws', async () => {
    await seededRepo(async (repo) => {
      const before = process.listeners('exit');
      const createdDirs: string[] = [];
      const realMkdtempSync = fs.mkdtempSync.bind(fs);
      const mkdtempSpy = vi.spyOn(fs, 'mkdtempSync').mockImplementation((prefix) => {
        const dir = realMkdtempSync(prefix);
        createdDirs.push(dir);
        return dir;
      });
      const onSpy = vi.spyOn(process, 'on').mockImplementationOnce(() => {
        throw new Error('exit hook registration failed');
      });

      try {
        await expect(
          runGate({
            cwd: repo,
            runCommand: async () => result({ exitCode: 0, stdout: 'ok\n' }),
          }),
        ).rejects.toThrow('exit hook registration failed');

        expect(createdDirs).toHaveLength(1);
        const tmpDir = createdDirs[0];
        expect(tmpDir).toMatch(/heimdall-run-/);
        expect(tmpDir !== undefined && fs.existsSync(tmpDir)).toBe(false);
        expect(process.listeners('exit')).toEqual(before);
      } finally {
        onSpy.mockRestore();
        mkdtempSpy.mockRestore();
        for (const dir of createdDirs) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
    });
  });
});

describe('teardown interrupt bounds', () => {
  it('CONTRACT: after an interrupt, teardown gets a 15000ms timeout and abort signal, and timing out reports a teardown error naming 15000ms', async () => {
    await seededRepo(async (repo) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const abort = new AbortController();
        let teardownOptions: RunCommandOptions | undefined;
        let markTeardownStarted!: () => void;
        const teardownStarted = new Promise<void>((resolve) => {
          markTeardownStarted = resolve;
        });

        const pending = runGate({
          cwd: repo,
          abortSignal: abort.signal,
          runCommand: async (command, cwd, env, options) => {
            if (command === 'npm test') {
              abort.abort('SIGINT');
              return result({ exitCode: null, signal: 'SIGTERM' });
            }
            teardownOptions = options;
            markTeardownStarted();
            const budget = options?.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
            await new Promise<void>((resolve) => {
              setTimeout(resolve, budget);
            });
            return result({ exitCode: null, signal: 'SIGKILL', timedOut: true });
          },
        });

        await teardownStarted;
        expect(teardownOptions?.timeoutMs).toBe(15_000);
        expect(teardownOptions?.signal).toBeDefined();
        expect(teardownOptions?.signal?.aborted).toBe(false);

        await vi.advanceTimersByTimeAsync(15_000);
        const outcome = await pending;

        expect(outcome.kind).toBe('error');
        expect(outcome.exitCode).toBe(2);
        const teardownStep = outcome.steps.find((step) => step.name === 'teardown');
        expect(teardownStep).toEqual({
          kind: 'error',
          name: 'teardown',
          reason: 'teardown timed out after 15000ms',
        });
        const report = formatReport(outcome);
        expect(report).toContain('GATE ERROR: heimdall interrupted (SIGINT)');
        expect(report).toContain('teardown        GATE ERROR  (teardown timed out after 15000ms)');
      } finally {
        vi.useRealTimers();
      }
    }, {
      steps: { tests: { command: 'npm test' } },
      teardown: ['slow-teardown'],
    });
  });

  it('CONTRACT: after an interrupt, a real SIGTERM-ignoring teardown is SIGKILLed after the 15000ms timeout plus grace and reports the timeout', async () => {
    const realSetTimeout = globalThis.setTimeout;
    const waitRealUntil = async (predicate: () => boolean, timeoutMs = 10_000): Promise<void> => {
      const started = Date.now();
      while (!predicate()) {
        if (Date.now() - started > timeoutMs) {
          throw new Error('timed out waiting for teardown readiness');
        }
        await new Promise<void>((resolve) => {
          realSetTimeout(resolve, 10);
        });
      }
    };

    await seededRepo(async (repo) => {
      const pidFile = path.join(repo, 'teardown.pid');
      const teardownCmd = nodeCommand(atomicPidFileSnippet(pidFile, { ignoreSigterm: true }));
      writeGateConfig(repo, {
        steps: { tests: { command: 'npm test' } },
        teardown: [teardownCmd],
      });
      commitAll(repo, 'configure hanging teardown');

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const abort = new AbortController();
      let teardownPid: number | undefined;
      const killSpy = vi.spyOn(process, 'kill');
      const pending = runGate({
        cwd: repo,
        abortSignal: abort.signal,
        runCommand: async (command, cwd, env, options) => {
          if (command === 'npm test') {
            abort.abort('SIGTERM');
            return result({ exitCode: null, signal: 'SIGTERM' });
          }
          return realRunCommand(command, cwd, env, options);
        },
      });

      try {
        await waitRealUntil(() => fs.existsSync(pidFile));
        teardownPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        expect(isProcessAlive(teardownPid)).toBe(true);

        killSpy.mockClear();
        vi.advanceTimersByTime(15_000);
        const afterTimeout = killSpy.mock.calls.map((call) => call[1]);
        expect(afterTimeout).toContain('SIGTERM');
        expect(afterTimeout).not.toContain('SIGKILL');
        expect(isProcessAlive(teardownPid)).toBe(true);

        vi.advanceTimersByTime(200);
        const afterGrace = killSpy.mock.calls.map((call) => call[1]);
        expect(afterGrace).toContain('SIGKILL');

        await waitRealUntil(() => teardownPid !== undefined && !isProcessAlive(teardownPid));
        expect(isProcessAlive(teardownPid)).toBe(false);

        vi.advanceTimersByTime(200);
        const outcome = await pending;
        expect(outcome.kind).toBe('error');
        expect(outcome.exitCode).toBe(2);
        const teardownStep = outcome.steps.find((step) => step.name === 'teardown');
        expect(teardownStep).toEqual({
          kind: 'error',
          name: 'teardown',
          reason: 'teardown timed out after 15000ms',
        });
        expect(formatReport(outcome)).toContain('teardown        GATE ERROR  (teardown timed out after 15000ms)');
      } finally {
        killSpy.mockRestore();
        vi.useRealTimers();
        if (teardownPid !== undefined && isProcessAlive(teardownPid)) {
          try {
            process.kill(teardownPid, 'SIGKILL');
          } catch {
            // already gone
          }
        }
        await pending;
      }
    });
  });

  it('CONTRACT: a first interrupt arriving during a normal teardown does not abort it, while a forced second signal aborts it', async () => {
    await seededRepo(async (repo) => {
      // 1. First signal arriving during normal teardown does not abort it; teardown finishes green.
      {
        const abort = new AbortController();
        let teardownOptions: RunCommandOptions | undefined;
        let markTeardownStarted!: () => void;
        let releaseTeardown!: () => void;
        const teardownStarted = new Promise<void>((resolve) => {
          markTeardownStarted = resolve;
        });
        const teardownDone = new Promise<void>((resolve) => {
          releaseTeardown = resolve;
        });

        const pending = runGate({
          cwd: repo,
          abortSignal: abort.signal,
          runCommand: async (command, cwd, env, options) => {
            if (command === 'npm test') {
              return result({ exitCode: 0, stdout: 'ok\n' });
            }
            teardownOptions = options;
            markTeardownStarted();
            await teardownDone;
            return result({ exitCode: 0, stdout: 'down\n' });
          },
        });

        await teardownStarted;
        expect(teardownOptions?.timeoutMs).toBe(DEFAULT_STEP_TIMEOUT_MS);
        expect(teardownOptions?.signal).toBeDefined();
        expect(teardownOptions?.signal).not.toBe(abort.signal);
        expect(teardownOptions?.signal?.aborted).toBe(false);

        abort.abort('SIGINT');
        expect(teardownOptions?.signal?.aborted).toBe(false);

        releaseTeardown();
        const outcome = await pending;
        expect(outcome.kind).toBe('green');
        expect(outcome.exitCode).toBe(0);
      }

      // 2. Forced second signal (via runActiveCleanups -> forceCleanup) aborts the owned teardown signal.
      {
        const abort = new AbortController();
        let teardownOptions: RunCommandOptions | undefined;
        let markTeardownStarted!: () => void;
        const teardownStarted = new Promise<void>((resolve) => {
          markTeardownStarted = resolve;
        });

        const pending = runGate({
          cwd: repo,
          abortSignal: abort.signal,
          runCommand: async (command, cwd, env, options) => {
            if (command === 'npm test') {
              return result({ exitCode: 0, stdout: 'ok\n' });
            }
            teardownOptions = options;
            markTeardownStarted();
            await new Promise<void>((resolve) => {
              if (options?.signal === undefined || options.signal.aborted) {
                resolve();
                return;
              }
              options.signal.addEventListener('abort', () => resolve(), { once: true });
            });
            return result({ exitCode: null, signal: 'SIGKILL' });
          },
        });

        await teardownStarted;
        expect(teardownOptions?.timeoutMs).toBe(DEFAULT_STEP_TIMEOUT_MS);
        expect(teardownOptions?.signal).toBeDefined();
        expect(teardownOptions?.signal).not.toBe(abort.signal);

        abort.abort('SIGINT');
        expect(teardownOptions?.signal?.aborted).toBe(false);

        runActiveCleanups();
        expect(teardownOptions?.signal?.aborted).toBe(true);
        expect(teardownOptions?.signal?.reason).toBe('forced');

        const outcome = await pending;
        expect(outcome.kind).toBe('error');
        expect(outcome.exitCode).toBe(2);
        expect(outcome.steps.find((step) => step.name === 'teardown')).toEqual({
          kind: 'error',
          name: 'teardown',
          reason: 'heimdall interrupted (forced)',
        });
      }
    }, {
      steps: { tests: { command: 'npm test' } },
      teardown: ['slow-teardown'],
    });
  });

  it('GUARD: without an interrupt, setup and teardown keep the 300000ms default timeout and green outcome', async () => {
    await seededRepo(async (repo) => {
      for (const abortSignal of [undefined, new AbortController().signal]) {
        const seen: Array<{ readonly command: string; readonly timeoutMs: number | undefined }> = [];
        const outcome = await runGate({
          cwd: repo,
          ...(abortSignal !== undefined ? { abortSignal } : {}),
          runCommand: async (command, cwd, env, options) => {
            seen.push({ command, timeoutMs: options?.timeoutMs });
            return result({ exitCode: 0, stdout: 'ok\n' });
          },
        });
        expect(outcome.kind).toBe('green');
        expect(outcome.exitCode).toBe(0);
        expect(seen).toEqual([
          { command: 'echo up', timeoutMs: DEFAULT_STEP_TIMEOUT_MS },
          { command: 'npm test', timeoutMs: DEFAULT_STEP_TIMEOUT_MS },
          { command: 'echo down', timeoutMs: DEFAULT_STEP_TIMEOUT_MS },
        ]);
      }
    }, {
      setup: ['echo up'],
      steps: { tests: { command: 'npm test' } },
      teardown: ['echo down'],
    });
  });
});

function raceWithCompletion<T>(ready: Promise<T>, completion: Promise<unknown>, label = 'command'): Promise<T> {
  return Promise.race([
    ready,
    completion.then(() => {
      throw new Error(`gate finished before ${label} signaled readiness`);
    }),
  ]);
}

function createTestCliRuntime() {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let stderrBuf = '';
  stdout.resume();
  stderr.setEncoding('utf8');
  stderr.on('data', (chunk: string) => {
    stderrBuf += chunk;
  });
  const exitCodes: number[] = [];
  const proc: {
    argv: string[];
    cwd: () => string;
    stdout: NodeJS.WritableStream;
    stderr: NodeJS.WritableStream;
    exitCode: number | string | null | undefined;
    on(event: string, listener: (...args: unknown[]) => void): unknown;
    off(event: string, listener: (...args: unknown[]) => void): unknown;
    exit(code?: number): void;
  } = {
    argv: ['node', 'cli.js'],
    cwd: () => '/tmp',
    stdout,
    stderr,
    exitCode: undefined,
    on: (event, listener) => emitter.on(event, listener),
    off: (event, listener) => emitter.off(event, listener),
    exit: (code) => {
      if (typeof code === 'number') {
        proc.exitCode = code;
        exitCodes.push(code);
      }
    },
  };
  return {
    proc,
    emit: (event: string) => emitter.emit(event),
    exitCodes,
    stderrText: () => stderrBuf,
  };
}

function killIfAlive(pid: number | undefined): void {
  if (pid === undefined || !isProcessAlive(pid)) {
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

async function waitUntilGone(pid: number, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (isProcessAlive(pid)) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for pid ${pid} to exit`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15);
    });
  }
}

describe('runGate custom checks', () => {

  async function runCustomChecks(custom: readonly unknown[]) {
    let outcome: Awaited<ReturnType<typeof runGate>> | undefined;
    await seededRepo(
      async (repo) => {
        outcome = await runGate({ cwd: repo });
      },
      { steps: { 'line-checks': false, custom } },
    );
    if (outcome === undefined) {
      throw new Error('runGate did not produce an outcome');
    }
    return outcome;
  }

  it('GUARD: preserves built-in step order and results when no custom checks are configured', async () => {
    await seededRepo(
      async (repo) => {
        const ran: string[] = [];
        const outcome = await runGate({
          cwd: repo,
          runCommand: async (command) => {
            ran.push(command);
            return result({ exitCode: 0, stdout: 'ok\n' });
          },
        });
        expect(outcome.kind).toBe('green');
        expect(outcome.exitCode).toBe(0);
        expect(ran).toEqual(['tsc --noEmit', 'npm test']);
        expect(outcome.steps.map((step) => step.name)).toEqual(['typecheck', 'tests', 'line-checks']);
      },
      {
        steps: {
          typecheck: { command: 'tsc --noEmit' },
          tests: { command: 'npm test' },
          'line-checks': true,
        },
      },
    );
  });

  it('CONTRACT: runs enabled custom checks in declared order after line-checks in repo root with run env, skips disabled ones silently, and updates HEIMDALL SUMMARY', async () => {
    await withTempGateHome(async (gateHome) => {
      await seededRepo(async (repo) => {
        const configDir = path.dirname(
          writeHomeGateConfig(gateHome, path.basename(repo), {
            steps: {
              tests: { command: 'npm test' },
              'line-checks': true,
              custom: [
                { name: 'first', command: 'check-first' },
                { name: 'off', command: 'check-off', enabled: false },
                { name: 'second', command: 'check-second' },
                { name: 'third', command: 'check-third' },
              ],
            },
          }),
        );
        const calls: Array<{
          readonly command: string;
          readonly cwd: string;
          readonly tmp: string | undefined;
          readonly configDir: string | undefined;
        }> = [];
        const outcome = await runGate({
          cwd: path.join(repo, 'src'),
          runCommand: async (command, cwd, env) => {
            calls.push({
              command,
              cwd,
              tmp: env[TMP_ENV],
              configDir: env[CONFIG_DIR_ENV],
            });
            if (command === 'check-second') {
              return result({ exitCode: 2, stderr: 'bad check output\n' });
            }
            return result({ exitCode: 0, stdout: 'ok\n' });
          },
        });

        expect(outcome.kind).toBe('red');
        expect(outcome.exitCode).toBe(1);
        expect(calls.map((call) => call.command)).toEqual([
          'npm test',
          'check-first',
          'check-second',
          'check-third',
        ]);
        const realRepo = fs.realpathSync(repo);
        for (const call of calls.slice(1)) {
          expect(fs.realpathSync(call.cwd)).toBe(realRepo);
          expect(call.tmp).toMatch(/heimdall-run-/);
          expect(call.configDir).toBe(configDir);
        }
        expect(outcome.steps.map((step) => step.name)).toEqual([
          'tests',
          'line-checks',
          'custom:first',
          'custom:second',
          'custom:third',
        ]);
        const report = formatReport(outcome);
        expect(report).toContain('[custom:second] exit 2: check-second\n  bad check output');
        expect(report).toMatch(/custom:first\s+pass/);
        expect(report).toMatch(/custom:second\s+FAIL {2}\(1\)/);
        expect(report).toMatch(/custom:third\s+pass/);
        expect(report).toContain('findings: 1');
        expect(report).not.toContain('custom:off');
      }, null);
    });
  });

  it('CONTRACT: aborts a running custom check cleanly, skips later checks, and runs teardown with its bounded 15000ms timeout', async () => {
    await seededRepo(
      async (repo) => {
        const pidFile = path.join(repo, 'custom-hang.pid');
        const abort = new AbortController();
        let laterRan = false;
        let teardownOptions: RunCommandOptions | undefined;
        await withProcessEnv({ CUSTOM_HANG_PID_FILE: pidFile }, async () => {
          const pending = runGate({
            cwd: repo,
            abortSignal: abort.signal,
            runCommand: async (command, cwd, env, options) => {
              if (command === 'later-custom') {
                laterRan = true;
                return result({ exitCode: 0 });
              }
              if (command === 'teardown-after-custom') {
                teardownOptions = options;
                return result({ exitCode: 0, stdout: 'cleaned\n' });
              }
              return realRunCommand(command, cwd, env, options);
            },
          });

          let pid: number | undefined;
          try {
            pid = Number(await raceWithCompletion(waitForFile(pidFile, 10_000), pending));
            expect(isProcessAlive(pid)).toBe(true);
            abort.abort('SIGTERM');
            const outcome = await pending;
            expect(outcome.kind).toBe('error');
            expect(outcome.exitCode).toBe(2);
            if (outcome.kind === 'error') {
              expect(outcome.reason).toBe('heimdall interrupted (SIGTERM)');
            }
            expect(outcome.steps).toEqual([
              { kind: 'error', name: 'custom:hang', reason: 'heimdall interrupted (SIGTERM)' },
            ]);
            expect(laterRan).toBe(false);
            expect(isProcessAlive(pid)).toBe(false);
            expect(teardownOptions?.timeoutMs).toBe(15_000);
            expect(teardownOptions?.signal).toBeDefined();
            expect(teardownOptions?.signal).not.toBe(abort.signal);
            expect(formatReport(outcome)).toMatch(/custom:hang\s+GATE ERROR {2}\(heimdall interrupted \(SIGTERM\)\)/);
          } finally {
            abort.abort('SIGTERM');
            killIfAlive(pid);
            await pending;
          }
        });
      },
      {
        steps: {
          'line-checks': false,
          custom: [
            { name: 'hang', command: nodeCommand(atomicPidSnippet('CUSTOM_HANG_PID_FILE')), timeoutMs: 30_000 },
            { name: 'later', command: 'later-custom' },
          ],
        },
        teardown: ['teardown-after-custom'],
      },
    );
  });

  it('CONTRACT: names the pending enabled custom check when aborted before the step loop starts', async () => {
    await seededRepo(
      async (repo) => {
        const abort = new AbortController();
        abort.abort('SIGHUP');
        let ranCommand = false;
        const outcome = await runGate({
          cwd: repo,
          abortSignal: abort.signal,
          runCommand: async () => {
            ranCommand = true;
            return result({ exitCode: 0 });
          },
        });
        expect(ranCommand).toBe(false);
        expect(outcome.kind).toBe('error');
        expect(outcome.exitCode).toBe(2);
        expect(outcome.steps).toEqual([
          { kind: 'error', name: 'custom:next-up', reason: 'heimdall interrupted (SIGHUP)' },
        ]);
      },
      {
        steps: {
          'line-checks': false,
          custom: [
            { name: 'disabled-one', command: 'echo off', enabled: false },
            { name: 'next-up', command: 'echo next' },
          ],
        },
      },
    );
  });

  it('CONTRACT: second stop signal while a custom check is running force-exits with SIGKILL and exit 2', async () => {
    await seededRepo(
      async (repo) => {
        const pidFile = path.join(repo, 'custom-force.pid');
        const afterFile = path.join(repo, 'custom-after.ran');
        await withProcessEnv({ CUSTOM_FORCE_PID_FILE: pidFile, CUSTOM_AFTER_FILE: afterFile }, async () => {
          const runtime = createTestCliRuntime();
          const done = startGateCli({
            proc: runtime.proc,
            argv: [],
            cwd: repo,
          });

          let pid: number | undefined;
          const killSpy = vi.spyOn(process, 'kill');
          try {
            pid = Number(await raceWithCompletion(waitForFile(pidFile, 10_000), done));
            expect(isProcessAlive(pid)).toBe(true);

            // First signal stays graceful while the custom check ignores SIGTERM.
            runtime.emit('SIGINT');
            expect(runtime.exitCodes).toEqual([]);
            expect(runtime.stderrText()).toBe('');
            expect(isProcessAlive(pid)).toBe(true);

            // Second signal synchronously SIGKILLs the custom check and force-exits 2.
            killSpy.mockClear();
            runtime.emit('SIGTERM');
            const signals = killSpy.mock.calls.map((call) => call[1]);
            expect(signals).toContain('SIGKILL');
            expect(signals).not.toContain('SIGTERM');
            expect(runtime.proc.exitCode).toBe(2);
            expect(runtime.exitCodes).toEqual([2]);
            expect(runtime.stderrText()).toBe('GATE ERROR: heimdall interrupted (SIGTERM, forced)\n');

            await done;
            await waitUntilGone(pid);
            expect(isProcessAlive(pid)).toBe(false);
            expect(fs.existsSync(afterFile)).toBe(false);
          } finally {
            killSpy.mockRestore();
            killIfAlive(pid);
            await done;
          }
        });
      },
      {
        steps: {
          'line-checks': false,
          custom: [
            {
              name: 'slow',
              command: nodeCommand(atomicPidSnippet('CUSTOM_FORCE_PID_FILE', { ignoreSigterm: true })),
              timeoutMs: 30_000,
            },
            {
              name: 'after',
              command: nodeCommand("require('node:fs').writeFileSync(process.env.CUSTOM_AFTER_FILE, 'ran')"),
            },
          ],
        },
      },
    );
  });

  it('CONTRACT: runs real shell custom checks end to end for exit 0, exit 3, exit 127, and timeout', async () => {
    const passing = await runCustomChecks([
      { name: 'ok', command: nodeCommand("process.stdout.write('all good\\n')") },
    ]);
    expect(passing.kind).toBe('green');
    expect(passing.exitCode).toBe(0);
    expect(formatReport(passing)).toMatch(/custom:ok\s+pass/);

    const failing = await runCustomChecks([
      {
        name: 'check',
        command: nodeCommand(
          "process.stdout.write('first line\\n'); process.stderr.write('tail problem\\n'); process.exit(3);",
        ),
      },
    ]);
    expect(failing.kind).toBe('red');
    expect(failing.exitCode).toBe(1);
    const failReport = formatReport(failing);
    expect(failReport).toContain('[custom:check] exit 3:');
    expect(failReport).toContain('  first line');
    expect(failReport).toContain('  tail problem');
    expect(failReport).toMatch(/custom:check\s+FAIL {2}\(1\)/);
    expect(failReport).toContain('findings: 1');

    const missing = await runCustomChecks([{ name: 'missing', command: 'exit 127' }]);
    expect(missing.kind).toBe('error');
    expect(missing.exitCode).toBe(2);
    if (missing.kind === 'error') {
      expect(missing.reason).toBe(
        'custom:missing: command not found (exit 127); install the tool or fix steps.custom[missing].command',
      );
    }

    const timedOut = await runCustomChecks([
      { name: 'slow', command: nodeCommand('setInterval(() => {}, 1000)'), timeoutMs: 250 },
    ]);
    expect(timedOut.kind).toBe('error');
    expect(timedOut.exitCode).toBe(2);
    if (timedOut.kind === 'error') {
      expect(timedOut.reason).toBe('custom:slow timed out after 250ms');
    }
    expect(formatReport(timedOut)).toMatch(/custom:slow\s+GATE ERROR {2}\(custom:slow timed out after 250ms\)/);
  });

  it('GUARD: rejects unknown optional or advisory fields on steps.custom as GATE ERROR', async () => {
    for (const extra of [{ optional: true }, { advisory: true }]) {
      const outcome = await runCustomChecks([{ name: 'strict', command: 'exit 0', ...extra }]);
      expect(outcome.kind).toBe('error');
      expect(outcome.exitCode).toBe(2);
      if (outcome.kind === 'error') {
        expect(outcome.reason).toMatch(/unknown key/);
      }
    }
  });
});

describe('runGate per-run ports and run id', () => {
  type PortEnvSnapshot = {
    readonly port: string | undefined;
    readonly runId: string | undefined;
    readonly named: Readonly<Record<string, string | undefined>>;
  };

  async function withIsolatedTmpDir(
    fn: (lockDir: string, tmpRoot: string) => Promise<void>,
  ): Promise<void> {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-port-run-'));
    const lockDir = path.join(tmpRoot, 'heimdall-ports');
    try {
      await withProcessEnv({ TMPDIR: tmpRoot }, () => fn(lockDir, tmpRoot));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  function listLockFiles(lockDir: string): string[] {
    if (!fs.existsSync(lockDir)) {
      return [];
    }
    return fs.readdirSync(lockDir).filter((entry) => entry.endsWith('.lock')).sort();
  }

  function snapshotPortEnv(env: NodeJS.ProcessEnv, names: readonly string[]): PortEnvSnapshot {
    const named: Record<string, string | undefined> = {};
    for (const name of names) {
      named[name] = env[`${PORT_ENV_PREFIX}${name}`];
    }
    return {
      port: env[PORT_ENV],
      runId: env[RUN_ID_ENV],
      named,
    };
  }

  function expectValidPort(raw: string | undefined): number {
    expect(raw).toMatch(/^\d+$/);
    const num = Number(raw);
    expect(Number.isInteger(num)).toBe(true);
    expect(num).toBeGreaterThanOrEqual(1);
    expect(num).toBeLessThanOrEqual(65535);
    return num;
  }

  it('CONTRACT: gives setup, normal step, knip baseline, custom check, and teardown identical HEIMDALL_PORT, HEIMDALL_PORT_<NAME>, and HEIMDALL_RUN_ID while overriding parent env', async () => {
    expect(PORT_ENV).toBe('HEIMDALL_PORT');
    expect(PORT_ENV_PREFIX).toBe('HEIMDALL_PORT_');
    expect(RUN_ID_ENV).toBe('HEIMDALL_RUN_ID');

    await withIsolatedTmpDir(async (lockDir) => {
      await seededRepo(
        async (repo) => {
          const names = ['DB', 'REDIS'] as const;
          const seen: Array<{ readonly label: string; readonly env: PortEnvSnapshot }> = [];
          let locksDuringTeardown: string[] = [];

          await withProcessEnv(
            {
              [PORT_ENV]: '1',
              [`${PORT_ENV_PREFIX}DB`]: '2',
              [`${PORT_ENV_PREFIX}REDIS`]: '3',
              [RUN_ID_ENV]: 'stale-id',
            },
            async () => {
              const outcome = await runGate({
                cwd: repo,
                runCommand: async (command, cwd, env) => {
                  const isBase = isBaselineCwd(cwd, repo);
                  const label = isBase ? `${command}:baseline` : command;
                  seen.push({ label, env: snapshotPortEnv(env, names) });

                  if (command === 'knip --reporter json') {
                    if (isBase) {
                      return result({ exitCode: 0, stdout: JSON.stringify({ files: [], issues: [] }) });
                    }
                    return result({
                      exitCode: 1,
                      stdout: JSON.stringify({
                        files: [],
                        issues: [{ file: 'src/new.ts', exports: [{ name: 'value', line: 1 }] }],
                      }),
                    });
                  }
                  if (command === 'echo down') {
                    locksDuringTeardown = listLockFiles(lockDir);
                  }
                  return result({ exitCode: 0, stdout: 'ok\n' });
                },
              });

              expect(outcome.kind).toBe('red');
              expect(outcome.exitCode).toBe(1);
            },
          );

          expect(seen.map((entry) => entry.label)).toEqual([
            'echo up',
            'npm test',
            'knip --reporter json',
            'knip --reporter json:baseline',
            'run-smoke',
            'echo down',
          ]);

          const first = seen[0]?.env;
          expect(first).toBeDefined();
          if (first === undefined) {
            return;
          }
          expect(first.runId).toMatch(/^[0-9a-f]{8}$/);
          expect(first.runId).not.toBe('stale-id');

          const primaryPort = expectValidPort(first.port);
          const dbPort = expectValidPort(first.named.DB);
          const redisPort = expectValidPort(first.named.REDIS);
          expect(new Set([primaryPort, dbPort, redisPort]).size).toBe(3);
          expect(primaryPort).not.toBe(1);
          expect(dbPort).not.toBe(2);
          expect(redisPort).not.toBe(3);

          for (const entry of seen) {
            expect(entry.env).toEqual(first);
          }

          expect(locksDuringTeardown).toEqual(
            [`${primaryPort}.lock`, `${dbPort}.lock`, `${redisPort}.lock`].sort(),
          );
          expect(listLockFiles(lockDir)).toEqual([]);
        },
        {
          ports: ['DB', 'REDIS'],
          setup: ['echo up'],
          steps: {
            tests: { command: 'npm test' },
            knip: { command: 'knip --reporter json' },
            custom: [{ name: 'smoke', command: 'run-smoke' }],
          },
          teardown: ['echo down'],
        },
      );
    });
  });

  it('CONTRACT: turns a port reservation error into a GATE ERROR with its message and skips setup and steps', async () => {
    await withIsolatedTmpDir(async (lockDir, tmpRoot) => {
      // A regular file at `<TMPDIR>/heimdall-ports` causes real `reservePorts` mkdirSync to fail.
      fs.writeFileSync(lockDir, 'not-a-directory');

      await seededRepo(
        async (repo) => {
          const ran: string[] = [];
          const outcome = await runGate({
            cwd: repo,
            runCommand: async (command) => {
              ran.push(command);
              return result({ exitCode: 0, stdout: 'ok\n' });
            },
          });

          expect(outcome.kind).toBe('error');
          expect(outcome.exitCode).toBe(2);
          if (outcome.kind === 'error') {
            expect(outcome.reason).toContain('failed to create port lock directory');
            expect(outcome.reason).toContain(lockDir);
          }
          expect(ran).toEqual([]);
          const leftoverTmpDirs = fs
            .readdirSync(tmpRoot)
            .filter((entry) => entry.startsWith('heimdall-run-'));
          expect(leftoverTmpDirs).toEqual([]);
        },
        {
          ports: ['DB'],
          setup: ['echo up'],
          steps: { tests: { command: 'npm test' } },
          teardown: ['echo down'],
        },
      );
    });
  });

  it('CONTRACT: gives two overlapping runGate calls disjoint ports and different run ids', async () => {
    await withIsolatedTmpDir(async (lockDir) => {
      await seededRepo(
        async (repo) => {
          let arrived = 0;
          let markBothActive!: () => void;
          let releaseBoth!: () => void;
          const bothActive = new Promise<void>((resolve) => {
            markBothActive = resolve;
          });
          const proceed = new Promise<void>((resolve) => {
            releaseBoth = resolve;
          });

          const snapshots: PortEnvSnapshot[] = [];
          const runOne = () =>
            runGate({
              cwd: repo,
              runCommand: async (command, cwd, env) => {
                snapshots.push(snapshotPortEnv(env, ['DB']));
                arrived += 1;
                if (arrived === 2) {
                  markBothActive();
                }
                await proceed;
                return result({ exitCode: 0, stdout: 'ok\n' });
              },
            });

          const firstPending = runOne();
          const secondPending = runOne();
          try {
            await raceWithCompletion(bothActive, Promise.all([firstPending, secondPending]), 'overlapping runs');
            expect(snapshots).toHaveLength(2);
            const [a, b] = snapshots;
            expect(a).toBeDefined();
            expect(b).toBeDefined();
            if (a === undefined || b === undefined) {
              return;
            }
            expect(a.runId).toMatch(/^[0-9a-f]{8}$/);
            expect(b.runId).toMatch(/^[0-9a-f]{8}$/);
            expect(a.runId).not.toBe(b.runId);

            const ports = [
              expectValidPort(a.port),
              expectValidPort(a.named.DB),
              expectValidPort(b.port),
              expectValidPort(b.named.DB),
            ];
            expect(new Set(ports).size).toBe(4);
            expect(listLockFiles(lockDir)).toEqual(ports.map((port) => `${port}.lock`).sort());
          } finally {
            releaseBoth();
          }

          const [outcomeA, outcomeB] = await Promise.all([firstPending, secondPending]);
          expect(outcomeA.kind).toBe('green');
          expect(outcomeB.kind).toBe('green');
          expect(listLockFiles(lockDir)).toEqual([]);
        },
        {
          ports: ['DB'],
          steps: { tests: { command: 'npm test' } },
        },
      );
    });
  });

  it('CONTRACT: keeps ports reserved through teardown and releases locks on green, red, failing-setup GATE ERROR, and interrupt paths', async () => {
    const modes = ['green', 'red', 'setup-error', 'interrupt'] as const;

    for (const mode of modes) {
      await withIsolatedTmpDir(async (lockDir) => {
        await seededRepo(
          async (repo) => {
            const abort = new AbortController();
            let teardownLocks: string[] = [];
            let expectedLocks: string[] = [];
            let teardownRunId: string | undefined;

            const outcome = await runGate({
              cwd: repo,
              abortSignal: abort.signal,
              runCommand: async (command, cwd, env) => {
                const snap = snapshotPortEnv(env, ['DB']);
                if (expectedLocks.length === 0 && snap.port !== undefined && snap.named.DB !== undefined) {
                  expectedLocks = [`${snap.port}.lock`, `${snap.named.DB}.lock`].sort();
                }
                if (command === 'setup-cmd') {
                  return mode === 'setup-error'
                    ? result({ exitCode: 1, stderr: 'setup failed\n' })
                    : result({ exitCode: 0, stdout: 'up\n' });
                }
                if (command === 'custom-check') {
                  if (mode === 'interrupt') {
                    abort.abort('SIGTERM');
                    return result({ exitCode: null, signal: 'SIGTERM' });
                  }
                  return mode === 'red'
                    ? result({ exitCode: 1, stderr: 'check failed\n' })
                    : result({ exitCode: 0, stdout: 'ok\n' });
                }
                if (command === 'teardown-cmd') {
                  teardownRunId = snap.runId;
                  teardownLocks = listLockFiles(lockDir);
                  for (const lock of teardownLocks) {
                    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(lockDir, lock), 'utf8'));
                    expect(parsed).toEqual({ pid: process.pid, runId: teardownRunId });
                  }
                }
                return result({ exitCode: 0, stdout: 'down\n' });
              },
            });

            if (mode === 'green') {
              expect(outcome.kind).toBe('green');
            } else if (mode === 'red') {
              expect(outcome.kind).toBe('red');
            } else {
              expect(outcome.kind).toBe('error');
            }
            expect(expectedLocks).toHaveLength(2);
            expect(teardownLocks).toEqual(expectedLocks);
            expect(listLockFiles(lockDir)).toEqual([]);
          },
          {
            ports: ['DB'],
            setup: ['setup-cmd'],
            steps: { 'line-checks': false, custom: [{ name: 'check', command: 'custom-check' }] },
            teardown: ['teardown-cmd'],
          },
        );
      });
    }
  });

  it('CONTRACT: releases port locks synchronously on the second-signal forceCleanup path', async () => {
    await withIsolatedTmpDir(async (lockDir) => {
      await seededRepo(
        async (repo) => {
          const pidFile = path.join(repo, 'port-force.pid');
          await withProcessEnv({ PORT_FORCE_PID_FILE: pidFile }, async () => {
            const runtime = createTestCliRuntime();
            const done = startGateCli({
              proc: runtime.proc,
              argv: [],
              cwd: repo,
            });

            let pid: number | undefined;
            try {
              pid = Number(await raceWithCompletion(waitForFile(pidFile, 10_000), done, 'force-path check'));
              expect(isProcessAlive(pid)).toBe(true);
              expect(listLockFiles(lockDir)).toHaveLength(2);

              // First signal stays graceful while child ignores SIGTERM; port locks remain held.
              runtime.emit('SIGINT');
              expect(listLockFiles(lockDir)).toHaveLength(2);

              // Second signal invokes forceCleanup synchronously, removing port locks immediately.
              runtime.emit('SIGTERM');
              expect(listLockFiles(lockDir)).toEqual([]);
              expect(runtime.exitCodes).toEqual([2]);

              await done;
              await waitUntilGone(pid);
              expect(isProcessAlive(pid)).toBe(false);
              expect(listLockFiles(lockDir)).toEqual([]);
            } finally {
              killIfAlive(pid);
              await done;
            }
          });
        },
        {
          ports: ['DB'],
          steps: {
            'line-checks': false,
            custom: [
              {
                name: 'hold',
                command: nodeCommand(atomicPidSnippet('PORT_FORCE_PID_FILE', { ignoreSigterm: true })),
                timeoutMs: 30_000,
              },
            ],
          },
        },
      );
    });
  });

  it('CONTRACT: releases port locks synchronously when the process exit hook fires without finally', async () => {
    await withIsolatedTmpDir(async (lockDir) => {
      await seededRepo(
        async (repo) => {
          const before = process.listeners('exit');
          let locksBeforeHook: string[] = [];
          let locksRightAfterHook: string[] = ['sentinel'];

          const outcome = await runGate({
            cwd: repo,
            runCommand: async () => {
              locksBeforeHook = listLockFiles(lockDir);
              const added = process.listeners('exit').filter((listener) => !before.includes(listener));
              expect(added).toHaveLength(1);
              added[0]?.(2);
              locksRightAfterHook = listLockFiles(lockDir);
              return result({ exitCode: 0, stdout: 'ok\n' });
            },
          });

          expect(outcome.kind).toBe('green');
          expect(locksBeforeHook).toHaveLength(2);
          expect(locksRightAfterHook).toEqual([]);
          expect(listLockFiles(lockDir)).toEqual([]);
          expect(process.listeners('exit')).toEqual(before);
        },
        {
          ports: ['DB'],
          steps: { tests: { command: 'npm test' } },
        },
      );
    });
  });

  it('CONTRACT: logs run-id and ports via log after prelude and before setup without changing HEIMDALL SUMMARY', async () => {
    await withIsolatedTmpDir(async () => {
      await seededRepo(
        async (repo) => {
          const events: string[] = [];
          let captured: PortEnvSnapshot | undefined;
          const outcome = await runGate({
            cwd: repo,
            log: (text) => events.push(`log:${text}`),
            runCommand: async (command, cwd, env) => {
              events.push(`cmd:${command}`);
              if (captured === undefined) {
                captured = snapshotPortEnv(env, ['DB', 'WEB']);
              }
              return result({ exitCode: 0, stdout: 'ok\n' });
            },
          });

          expect(outcome.kind).toBe('green');
          expect(captured).toBeDefined();
          if (captured === undefined) {
            return;
          }
          const expectedLog = `run-id: ${captured.runId}\nports: PORT=${captured.port} DB=${captured.named.DB} WEB=${captured.named.WEB}\n`;
          const preludeIndex = events.findIndex((entry) => entry.startsWith('log:base:'));
          const portsIndex = events.indexOf(`log:${expectedLog}`);
          const setupIndex = events.indexOf('cmd:echo up');
          expect(preludeIndex).toBeGreaterThanOrEqual(0);
          expect(portsIndex).toBeGreaterThan(preludeIndex);
          expect(setupIndex).toBeGreaterThan(portsIndex);

          const report = formatReport(outcome);
          expect(report).not.toMatch(/^run-id:/m);
          expect(report).not.toMatch(/^ports:/m);
        },
        {
          ports: ['DB', 'WEB'],
          setup: ['echo up'],
          steps: { tests: { command: 'npm test' } },
        },
      );
    });
  });

  it('CONTRACT: assigns HEIMDALL_PORT and HEIMDALL_RUN_ID and logs PORT even when config.ports is omitted', async () => {
    await withIsolatedTmpDir(async (lockDir) => {
      await seededRepo(async (repo) => {
        const logs: string[] = [];
        let seen: PortEnvSnapshot | undefined;
        let locksDuringStep: string[] = [];
        const outcome = await runGate({
          cwd: repo,
          log: (text) => logs.push(text),
          runCommand: async (command, cwd, env) => {
            seen = snapshotPortEnv(env, []);
            locksDuringStep = listLockFiles(lockDir);
            return result({ exitCode: 0, stdout: 'ok\n' });
          },
        });

        expect(outcome.kind).toBe('green');
        expect(seen).toBeDefined();
        if (seen === undefined) {
          return;
        }
        expect(seen.runId).toMatch(/^[0-9a-f]{8}$/);
        const primaryPort = expectValidPort(seen.port);
        expect(locksDuringStep).toEqual([`${primaryPort}.lock`]);
        expect(listLockFiles(lockDir)).toEqual([]);
        expect(logs.join('')).toContain(`run-id: ${seen.runId}\nports: PORT=${primaryPort}\n`);
      });
    });
  });

  it('GUARD: preserves existing runGate green verdict and HEIMDALL SUMMARY structure when ports are not configured', async () => {
    await withIsolatedTmpDir(async () => {
      await seededRepo(async (repo) => {
        const outcome = await runGate({ cwd: repo, ...mockPass() });
        expect(outcome.kind).toBe('green');
        expect(outcome.exitCode).toBe(0);
        const report = formatReport(outcome);
        expect(report).toMatch(/result:\s+GREEN/);
        expect(report).toMatch(/tests\s+pass/);
        expect(report).not.toMatch(/^run-id:/m);
        expect(report).not.toMatch(/^ports:/m);
      });
    });
  });

  it('CONTRACT: isolates TMPDIR per test so runGate uses a per-test port lock dir', async () => {
    const isolatedTmp = os.tmpdir();
    expect(path.basename(isolatedTmp)).toMatch(/^heimdall-test-tmp-/);
    await seededRepo(async (repo) => {
      const outcome = await runGate({ cwd: repo, ...mockPass() });
      expect(outcome.kind).toBe('green');
    });
    const lockDir = path.join(isolatedTmp, 'heimdall-ports');
    expect(fs.existsSync(lockDir)).toBe(true);
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });
});

describe('runGate base environment variables', () => {
  type BaseEnvSnapshot = {
    readonly baseRef: string | undefined;
    readonly mergeBase: string | undefined;
    readonly gateBaseRef: string | undefined;
    readonly gateMergeBase: string | undefined;
    readonly hasGateBaseRef: boolean;
    readonly hasGateMergeBase: boolean;
  };

  function snapshotBaseEnv(env: NodeJS.ProcessEnv): BaseEnvSnapshot {
    return {
      baseRef: env.HEIMDALL_BASE_REF,
      mergeBase: env.HEIMDALL_MERGE_BASE,
      gateBaseRef: env.GATE_BASE_REF,
      gateMergeBase: env.GATE_MERGE_BASE,
      hasGateBaseRef: 'GATE_BASE_REF' in env,
      hasGateMergeBase: 'GATE_MERGE_BASE' in env,
    };
  }

  function mergeBaseSha(repo: string, ref: string): string {
    return git(repo, ['merge-base', ref, 'HEAD']).trim();
  }

  function knipFindingResult(isBase: boolean) {
    if (isBase) {
      return result({ exitCode: 0, stdout: JSON.stringify({ files: [], issues: [] }) });
    }
    return result({
      exitCode: 1,
      stdout: JSON.stringify({
        files: [],
        issues: [{ file: 'src/new.ts', exports: [{ name: 'value', line: 1 }] }],
      }),
    });
  }

  async function assertConsumerBaseEnv(
    gateConfig: unknown,
    targetCommand: string,
  ): Promise<void> {
    await seededRepo(async (repo) => {
      const expectedMergeBase = mergeBaseSha(repo, 'main');
      let seen: BaseEnvSnapshot | undefined;
      const outcome = await runGate({
        cwd: repo,
        runCommand: async (command, cwd, env) => {
          if (command === targetCommand) {
            seen = snapshotBaseEnv(env);
          }
          return result({ exitCode: 0, stdout: 'ok\n' });
        },
      });
      expect(outcome.kind).toBe('green');
      expect(seen?.baseRef).toBe('main');
      expect(seen?.mergeBase).toBe(expectedMergeBase);
    }, gateConfig);
  }

  async function assertKnipBaselineBaseEnv(
    stepKey: 'knip' | 'knip-production',
    targetCommand: string,
  ): Promise<void> {
    await seededRepo(
      async (repo) => {
        const expectedMergeBase = mergeBaseSha(repo, 'main');
        let baselineEnv: BaseEnvSnapshot | undefined;
        const outcome = await runGate({
          cwd: repo,
          runCommand: async (command, cwd, env) => {
            const isBase = isBaselineCwd(cwd, repo);
            if (command === targetCommand) {
              if (isBase) {
                baselineEnv = snapshotBaseEnv(env);
              }
              return knipFindingResult(isBase);
            }
            return result({ exitCode: 0, stdout: 'ok\n' });
          },
        });
        expect(outcome.kind).toBe('red');
        expect(baselineEnv?.baseRef).toBe('main');
        expect(baselineEnv?.mergeBase).toBe(expectedMergeBase);
      },
      {
        steps: { [stepKey]: { command: targetCommand } },
      },
    );
  }

  it('CONTRACT: exports BASE_REF_ENV and MERGE_BASE_ENV matching the base: prelude across --base, config baseRef, and auto-resolved refs', async () => {
    expect(BASE_REF_ENV).toBe('HEIMDALL_BASE_REF');
    expect(MERGE_BASE_ENV).toBe('HEIMDALL_MERGE_BASE');

    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'src/base.ts', 'export const base = 1;\n');
      writeGateConfig(repo, PASSING_TESTS_CONFIG);
      commitAll(repo, 'main base');

      git(repo, ['checkout', '-q', '-b', 'parent']);
      writeRepoFile(repo, 'src/parent.ts', 'export const parent = 1;\n');
      commitAll(repo, 'parent commit');

      git(repo, ['checkout', '-q', '-b', 'feat', '--track', 'parent']);
      writeRepoFile(repo, 'src/feat.ts', 'export const feat = 1;\n');
      commitAll(repo, 'feat commit');

      const expectedMainBase = mergeBaseSha(repo, 'main');
      const expectedParentBase = mergeBaseSha(repo, 'parent');
      expect(expectedParentBase).not.toBe(expectedMainBase);

      const runWithCapture = async (options: { readonly baseRef?: string }) => {
        const logs: string[] = [];
        let seen: BaseEnvSnapshot | undefined;
        const outcome = await runGate({
          cwd: repo,
          ...(options.baseRef !== undefined ? { baseRef: options.baseRef } : {}),
          log: (text) => logs.push(text),
          runCommand: async (command, cwd, env) => {
            seen = snapshotBaseEnv(env);
            return result({ exitCode: 0, stdout: 'ok\n' });
          },
        });
        expect(outcome.kind).toBe('green');
        const preludeBaseLine = logs
          .join('')
          .split('\n')
          .find((line) => line.startsWith('base: '));
        return { seen, preludeBaseLine };
      };

      // 1. CLI --base wins over auto-resolved upstream.
      const cliRun = await runWithCapture({ baseRef: 'main' });
      expect(cliRun.preludeBaseLine).toBe('base: main (from --base)');
      expect(cliRun.seen?.baseRef).toBe('main');
      expect(cliRun.seen?.mergeBase).toBe(expectedMainBase);
      expect(cliRun.seen?.mergeBase).toMatch(/^[0-9a-f]{40}$/);

      // 2. Auto-resolved tracked upstream when neither --base nor config baseRef is set.
      const upstreamRun = await runWithCapture({});
      expect(upstreamRun.preludeBaseLine).toBe('base: parent (from upstream)');
      expect(upstreamRun.seen?.baseRef).toBe('parent');
      expect(upstreamRun.seen?.mergeBase).toBe(expectedParentBase);

      // 3. Config baseRef wins over auto-resolved upstream.
      writeGateConfig(repo, { ...PASSING_TESTS_CONFIG, baseRef: 'main' });
      let configRun: Awaited<ReturnType<typeof runWithCapture>> | undefined;
      await withProcessEnv({ HEIMDALL_ALLOW_CONFIG_CHANGE: '1' }, async () => {
        configRun = await runWithCapture({});
      });
      expect(configRun?.preludeBaseLine).toBe('base: main (from config)');
      expect(configRun?.seen?.baseRef).toBe('main');
      expect(configRun?.seen?.mergeBase).toBe(expectedMainBase);

      // 4. Fallback to main when neither --base, config baseRef, nor upstream is set.
      writeGateConfig(repo, PASSING_TESTS_CONFIG);
      git(repo, ['branch', '--unset-upstream']);
      const fallbackRun = await runWithCapture({});
      expect(fallbackRun.preludeBaseLine).toBe('base: main (fallback)');
      expect(fallbackRun.seen?.baseRef).toBe('main');
      expect(fallbackRun.seen?.mergeBase).toBe(expectedMainBase);
    });
  });

  it('CONTRACT: exposes exact HEIMDALL_BASE_REF and HEIMDALL_MERGE_BASE to setup', async () => {
    await assertConsumerBaseEnv(
      {
        setup: ['echo setup'],
        steps: { tests: { command: 'npm test' } },
      },
      'echo setup',
    );
  });

  it('CONTRACT: exposes exact HEIMDALL_BASE_REF and HEIMDALL_MERGE_BASE to built-in steps', async () => {
    await assertConsumerBaseEnv(PASSING_TESTS_CONFIG, 'npm test');
  });

  it('CONTRACT: exposes exact HEIMDALL_BASE_REF and HEIMDALL_MERGE_BASE to steps.custom', async () => {
    await assertConsumerBaseEnv(
      {
        steps: {
          custom: [{ name: 'base-check', command: 'run-custom-check' }],
        },
      },
      'run-custom-check',
    );
  });

  it('CONTRACT: exposes exact HEIMDALL_BASE_REF and HEIMDALL_MERGE_BASE to teardown', async () => {
    await assertConsumerBaseEnv(
      {
        steps: { tests: { command: 'npm test' } },
        teardown: ['echo teardown'],
      },
      'echo teardown',
    );
  });

  it('CONTRACT: exposes exact HEIMDALL_BASE_REF and HEIMDALL_MERGE_BASE to knip merge-base baseline run', async () => {
    await assertKnipBaselineBaseEnv('knip', 'knip --reporter json');
  });

  it('CONTRACT: exposes exact HEIMDALL_BASE_REF and HEIMDALL_MERGE_BASE to knip-production merge-base baseline run', async () => {
    await assertKnipBaselineBaseEnv('knip-production', 'knip --production --reporter json');
  });

  it('CONTRACT: overrides inherited HEIMDALL_BASE_REF and HEIMDALL_MERGE_BASE and adds no GATE_* aliases', async () => {
    await seededRepo(async (repo) => {
      const expectedMergeBase = mergeBaseSha(repo, 'main');
      const staleSha = '0'.repeat(40);
      let seen: BaseEnvSnapshot | undefined;
      await withProcessEnv(
        {
          HEIMDALL_BASE_REF: 'stale-parent-ref',
          HEIMDALL_MERGE_BASE: staleSha,
          GATE_BASE_REF: undefined,
          GATE_MERGE_BASE: undefined,
        },
        async () => {
          const outcome = await runGate({
            cwd: repo,
            runCommand: async (command, cwd, env) => {
              seen = snapshotBaseEnv(env);
              return result({ exitCode: 0, stdout: 'ok\n' });
            },
          });
          expect(outcome.kind).toBe('green');
        },
      );
      expect(seen?.baseRef).toBe('main');
      expect(seen?.baseRef).not.toBe('stale-parent-ref');
      expect(seen?.mergeBase).toBe(expectedMergeBase);
      expect(seen?.mergeBase).not.toBe(staleSha);
      expect(seen?.hasGateBaseRef).toBe(false);
      expect(seen?.hasGateMergeBase).toBe(false);
      expect(seen?.gateBaseRef).toBeUndefined();
      expect(seen?.gateMergeBase).toBeUndefined();
    });
  });

  it('GUARD: preserves prelude and HEIMDALL SUMMARY output without adding base env lines', async () => {
    await seededRepo(async (repo) => {
      const expectedMergeBase = mergeBaseSha(repo, 'main');
      const logs: string[] = [];
      const outcome = await runGate({
        cwd: repo,
        log: (text) => logs.push(text),
        ...mockPass(),
      });
      expect(outcome.kind).toBe('green');
      const prelude = logs.join('');
      expect(prelude).toContain(
        `base: main (fallback)\nmerge-base: ${expectedMergeBase.slice(0, 7)}\nchanged files: 1\n`,
      );
      expect(prelude).not.toContain('HEIMDALL_BASE_REF');
      expect(prelude).not.toContain('HEIMDALL_MERGE_BASE');

      const report = formatReport(outcome);
      expect(report).toMatch(/result:\s+GREEN/);
      expect(report).toContain('base:     main');
      expect(report).toContain(`commit:   ${expectedMergeBase}`);
      expect(report).not.toContain('HEIMDALL_BASE_REF');
      expect(report).not.toContain('HEIMDALL_MERGE_BASE');
    });
  });
});
