import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { killActiveProcessGroups } from './command.js';
import * as gitModule from './git.js';
import {
  currentBranchName,
  enclosingGitRoot,
  gitConfigLookupName,
  gitHeadSha,
  listUncommittedPaths,
  materializeCommit,
  repoNameFromGitCommonDir,
  resolveBaseRef,
  runGit,
  splitNul,
} from './git.js';
import { posixShellQuote, withFakeBinOnPath } from '../test/helpers/gate-test.js';
import { isProcessAlive } from '../test/helpers/process.js';
import { addWorktree, commitAll, git, withTempRepo, writeRepoFile } from '../test/helpers/temp-repo.js';

async function withArchiveDest(fn: (dest: string) => Promise<void>): Promise<void> {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-archive-'));
  try {
    await fn(dest);
  } finally {
    fs.rmSync(dest, { recursive: true, force: true });
  }
}

describe('splitNul', () => {
  it('returns an empty list for empty output', () => {
    expect(splitNul('')).toEqual([]);
  });

  it('drops a trailing NUL without dropping interior empty fields', () => {
    expect(splitNul('a\0b\0')).toEqual(['a', 'b']);
    expect(splitNul('A\0path with space.ts\0')).toEqual(['A', 'path with space.ts']);
  });
});

describe('resolveBaseRef', () => {
  it('falls back to main when there is no upstream', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'README.md', 'base\n');
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'feat');
      const resolved = resolveBaseRef(repo, undefined);
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.value.spec).toBe('main');
      }
    });
  });

  it('uses a tracked upstream when it is a different branch', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'README.md', 'base\n');
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      git(repo, ['branch', '--set-upstream-to=main']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'feat');
      const resolved = resolveBaseRef(repo, undefined);
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.value.spec).toBe('main');
      }
    });
  });

  it('uses a story branch parent (gate/s3 tracking feat) not main', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'README.md', 'base\n');
      commitAll(repo, 'initial');
      const mainSha = git(repo, ['rev-parse', 'HEAD']).trim();
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/feat.ts', 'export const f = 1;\n');
      commitAll(repo, 'feat work');
      const featSha = git(repo, ['rev-parse', 'HEAD']).trim();
      git(repo, ['checkout', '-q', '-b', 'gate/s3']);
      writeRepoFile(repo, 'src/story.ts', 'export const s = 1;\n');
      commitAll(repo, 'story');
      git(repo, ['branch', '--set-upstream-to=feat']);
      const resolved = resolveBaseRef(repo, undefined);
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.value.spec).toBe('feat');
        expect(resolved.value.mergeBaseSha).toBe(featSha);
        expect(resolved.value.mergeBaseSha).not.toBe(mainSha);
      }
    });
  });

  it('does not use origin/<same name> as the base after a push', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'README.md', 'base\n');
      commitAll(repo, 'initial');
      const mainSha = git(repo, ['rev-parse', 'HEAD']).trim();
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'feat');
      const featSha = git(repo, ['rev-parse', 'HEAD']).trim();
      git(repo, ['remote', 'add', 'origin', 'https://example.invalid/gate.git']);
      git(repo, ['update-ref', 'refs/remotes/origin/feat', featSha]);
      git(repo, ['branch', '--set-upstream-to=origin/feat']);
      const resolved = resolveBaseRef(repo, undefined);
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.value.spec).toBe('main');
        expect(resolved.value.mergeBaseSha).toBe(mainSha);
        expect(resolved.value.mergeBaseSha).not.toBe(featSha);
      }
    });
  });

  it('uses origin/<parent> when the story tracks a different remote branch', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'README.md', 'base\n');
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/feat.ts', 'export const f = 1;\n');
      commitAll(repo, 'feat work');
      const featSha = git(repo, ['rev-parse', 'HEAD']).trim();
      git(repo, ['remote', 'add', 'origin', 'https://example.invalid/gate.git']);
      git(repo, ['update-ref', 'refs/remotes/origin/feat', featSha]);
      git(repo, ['checkout', '-q', '-b', 'gate/s3']);
      writeRepoFile(repo, 'src/story.ts', 'export const s = 1;\n');
      commitAll(repo, 'story');
      git(repo, ['branch', '--set-upstream-to=origin/feat']);
      const resolved = resolveBaseRef(repo, undefined);
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.value.spec).toBe('origin/feat');
        expect(resolved.value.mergeBaseSha).toBe(featSha);
      }
    });
  });

  it('falls back to origin/main when main is missing', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'README.md', 'base\n');
      commitAll(repo, 'initial');
      git(repo, ['branch', '-m', 'trunk']);
      git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'feat');
      const resolved = resolveBaseRef(repo, undefined);
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.value.spec).toBe('origin/main');
      }
    });
  });

  it('resolves the main branch, not a tag named main', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'README.md', 'base\n');
      commitAll(repo, 'initial');
      const branchSha = git(repo, ['rev-parse', 'HEAD']).trim();
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'feat');
      git(repo, ['tag', 'main']);
      const resolved = resolveBaseRef(repo, undefined);
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.value.spec).toBe('main');
        expect(resolved.value.mergeBaseSha).toBe(branchSha);
      }
    });
  });

  it('uses an explicit configured baseRef', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'README.md', 'base\n');
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'feat');
      const resolved = resolveBaseRef(repo, 'main');
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.value.spec).toBe('main');
        expect(resolved.value.source).toBe('config');
      }
      git(repo, ['branch', '--set-upstream-to=main']);
      const fromCli = resolveBaseRef(repo, 'main', 'feat');
      expect(fromCli.ok).toBe(true);
      if (fromCli.ok) {
        expect(fromCli.value.spec).toBe('feat');
        expect(fromCli.value.source).toBe('cli');
      }
    });
  });

  it('errors when a configured baseRef does not exist', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'README.md', 'base\n');
      commitAll(repo, 'initial');
      const resolved = resolveBaseRef(repo, 'does-not-exist');
      expect(resolved.ok).toBe(false);
      if (!resolved.ok) {
        expect(resolved.error).toMatch(/baseRef/);
      }
      const cli = resolveBaseRef(repo, 'main', 'no-such-base');
      expect(cli.ok).toBe(false);
      if (!cli.ok) {
        expect(cli.error).toMatch(/--base/);
        expect(cli.error).toMatch(/no-such-base/);
      }
    });
  });

  it('errors when HEAD cannot be resolved', async () => {
    await withTempRepo(async (repo) => {
      const resolved = resolveBaseRef(repo, undefined);
      expect(resolved.ok).toBe(false);
      if (!resolved.ok) {
        expect(resolved.error).toMatch(/cannot resolve HEAD/);
      }
    });
  });

  it('records the current HEAD as headSha', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'only-head.md', 'seed\n');
      commitAll(repo, 'seed for headSha');
      const expectedHead = git(repo, ['rev-parse', 'HEAD']).trim();
      const resolved = resolveBaseRef(repo, 'main');
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.value.headSha).toBe(expectedHead);
      }
    });
  });
});

describe('repoNameFromGitCommonDir', () => {
  it('uses the parent of a .git common dir (normal checkout or worktree)', () => {
    expect(repoNameFromGitCommonDir('/tmp/foo/.git', '/tmp/foo')).toBe('foo');
    expect(repoNameFromGitCommonDir('/tmp/foo/.git', '/tmp/foo-feature')).toBe('foo');
  });

  it('strips a trailing .git from a bare-repo common dir', () => {
    expect(repoNameFromGitCommonDir('/tmp/foo.git', '/tmp/foo-feature')).toBe('foo');
  });

  it('falls back to the toplevel folder for submodules and custom GIT_DIR', () => {
    expect(repoNameFromGitCommonDir('/tmp/super/.git/modules/lib', '/tmp/super/vendor/lib')).toBe('lib');
    expect(repoNameFromGitCommonDir('/tmp/custom-store', '/tmp/foo')).toBe('foo');
  });
});

describe('gitConfigLookupName', () => {
  it('matches the checkout folder for a normal repo', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'README.md', 'base\n');
      commitAll(repo, 'initial');
      expect(gitConfigLookupName(repo)).toEqual({ ok: true, value: 'foo' });
    }, { folderName: 'foo' });
  });

  it('uses the main repo name from a linked worktree, not the worktree folder', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'README.md', 'base\n');
      commitAll(repo, 'initial');
      const worktree = addWorktree(repo, 'foo-feature');
      expect(gitConfigLookupName(worktree)).toEqual({ ok: true, value: 'foo' });
      expect(path.basename(worktree)).toBe('foo-feature');
    }, { folderName: 'foo' });
  });

  it('strips .git from a bare-repo worktree common dir', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'README.md', 'base\n');
      commitAll(repo, 'initial');
      const parent = path.dirname(repo);
      const bare = path.join(parent, 'foo.git');
      git(parent, ['clone', '--bare', repo, bare]);
      const worktree = addWorktree(bare, 'foo-feature', 'main');
      expect(gitConfigLookupName(worktree)).toEqual({ ok: true, value: 'foo' });
    }, { folderName: 'foo-src' });
  });

  it('falls back to the submodule work-tree folder, not the superproject name', async () => {
    await withTempRepo(async (lib) => {
      writeRepoFile(lib, 'src/lib.ts', 'export const n = 1;\n');
      commitAll(lib, 'lib');
      await withTempRepo(async (superRepo) => {
        writeRepoFile(superRepo, 'README.md', 'super\n');
        commitAll(superRepo, 'initial');
        git(superRepo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', lib, 'vendor/lib']);
        commitAll(superRepo, 'add submodule');
        const sub = path.join(superRepo, 'vendor/lib');
        expect(gitConfigLookupName(sub)).toEqual({ ok: true, value: 'lib' });
        expect(gitConfigLookupName(superRepo)).toEqual({ ok: true, value: 'super' });
      }, { folderName: 'super' });
    }, { folderName: 'lib' });
  });

  it('falls back to the toplevel folder for a custom GIT_DIR', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'README.md', 'base\n');
      commitAll(repo, 'initial');
      expect(fs.statSync(path.join(repo, '.git')).isFile()).toBe(true);
      expect(gitConfigLookupName(repo)).toEqual({ ok: true, value: 'foo' });
    }, { folderName: 'foo', initArgs: ['--separate-git-dir', path.join('..', 'custom-store')] });
  });
});

describe('enclosingGitRoot', () => {
  it('returns the git root from a subdirectory', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'initial');
      const nested = path.join(repo, 'src');
      const rooted = enclosingGitRoot(nested);
      expect(rooted).toEqual({ ok: true, value: git(repo, ['rev-parse', '--show-toplevel']).trim() });
    });
  });

  it('returns undefined for a directory that is not a git work tree', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-nogit-root-'));
    try {
      const rooted = enclosingGitRoot(dir);
      expect(rooted).toEqual({ ok: true, value: undefined });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('gitHeadSha', () => {
  it('returns HEAD', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'README.md', 'base\n');
      commitAll(repo, 'initial');
      const expected = git(repo, ['rev-parse', 'HEAD']).trim();
      expect(gitHeadSha(repo)).toEqual({ ok: true, value: expected });
    });
  });

  it('errors when the repo has no commits', async () => {
    await withTempRepo(async (repo) => {
      const sha = gitHeadSha(repo);
      expect(sha.ok).toBe(false);
    });
  });
});

describe('currentBranchName', () => {
  it('returns the checked-out branch name and HEAD when detached', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'README.md', 'base\n');
      commitAll(repo, 'initial');
      expect(currentBranchName(repo)).toBe('main');
      git(repo, ['checkout', '-q', '--detach', 'HEAD']);
      expect(currentBranchName(repo)).toBe('HEAD');
    });
  });
});

describe('listUncommittedPaths', () => {
  it('lists unstaged, staged, and untracked files under a pathspec only', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'keep/tracked.ts', 'export const a = 1;\n');
      writeRepoFile(repo, 'keep/staged.ts', 'export const s = 1;\n');
      writeRepoFile(repo, 'other/leave.ts', 'export const o = 1;\n');
      commitAll(repo, 'base');
      writeRepoFile(repo, 'keep/tracked.ts', 'export const a = 2;\n');
      writeRepoFile(repo, 'keep/staged.ts', 'export const s = 2;\n');
      git(repo, ['add', 'keep/staged.ts']);
      writeRepoFile(repo, 'keep/untracked.ts', 'export const u = 1;\n');
      writeRepoFile(repo, 'other/leave.ts', 'export const o = 2;\n');
      writeRepoFile(repo, 'other/new.ts', 'export const n = 1;\n');
      const listed = listUncommittedPaths(repo, 'keep');
      expect(listed.ok).toBe(true);
      if (listed.ok) {
        expect(listed.value).toEqual(['keep/staged.ts', 'keep/tracked.ts', 'keep/untracked.ts']);
      }
    });
  });

  it('lists a file with a space in the name', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'cfg/heimdall.config.json', '{}\n');
      commitAll(repo, 'base');
      writeRepoFile(repo, 'cfg/helper script.js', 'export {}\n');
      const listed = listUncommittedPaths(repo, 'cfg');
      expect(listed).toEqual({ ok: true, value: ['cfg/helper script.js'] });
    });
  });

  it('lists both sides of a rename under the pathspec', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'cfg/knip.json', '{}\n');
      commitAll(repo, 'base');
      git(repo, ['mv', 'cfg/knip.json', 'cfg/knip.next.json']);
      const listed = listUncommittedPaths(repo, 'cfg');
      expect(listed.ok).toBe(true);
      if (listed.ok) {
        expect(listed.value).toEqual(['cfg/knip.json', 'cfg/knip.next.json']);
      }
    });
  });

  it('returns an empty list when the pathspec is clean', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'cfg/heimdall.config.json', '{}\n');
      writeRepoFile(repo, 'other/dirty.ts', 'export const o = 1;\n');
      commitAll(repo, 'base');
      writeRepoFile(repo, 'other/dirty.ts', 'export const o = 2;\n');
      expect(listUncommittedPaths(repo, 'cfg')).toEqual({ ok: true, value: [] });
    });
  });

  it('lists index and untracked files when the repo has no HEAD', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'cfg/heimdall.config.json', '{}\n');
      git(repo, ['add', 'cfg/heimdall.config.json']);
      writeRepoFile(repo, 'cfg/knip.json', '{}\n');
      const listed = listUncommittedPaths(repo, 'cfg');
      expect(listed.ok).toBe(true);
      if (listed.ok) {
        expect(listed.value).toEqual(['cfg/heimdall.config.json', 'cfg/knip.json']);
      }
    });
  });
});

describe('runGit', () => {
  it('includes stderr on a failed git command', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'README.md', 'base\n');
      commitAll(repo, 'initial');
      const result = runGit(['rev-parse', '--verify', 'no-such-ref-for-gate'], repo);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatch(/git rev-parse --verify no-such-ref-for-gate failed:/);
        expect(result.error).toMatch(/Needed a single revision|unknown revision|ambiguous argument/i);
      }
    });
  });

  it('CONTRACT: reports the buffer limit on ENOBUFS instead of failed to start', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'big.txt', 'seed\n');
      commitAll(repo, 'initial');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'big.txt', `${'x'.repeat(1023)}\n`.repeat(33 * 1024));
      const result = runGit(['diff', '-U0', 'main'], repo);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatch(/32 MiB/);
        expect(result.error).toMatch(/buffer limit/i);
        expect(result.error).not.toMatch(/failed to start/i);
      }
    });
  });

  it('CONTRACT: removes unifiedDiffForPath from src/git.ts exports', () => {
    expect('unifiedDiffForPath' in gitModule).toBe(false);
    expect('unifiedDiff' in gitModule).toBe(true);
  });
});

function snapshotDir(root: string): ReadonlyArray<{ readonly rel: string; readonly sha256: string; readonly mtimeMs: number }> {
  const entries: Array<{ readonly rel: string; readonly sha256: string; readonly mtimeMs: number }> = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const stat = fs.statSync(full);
        const sha256 = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        entries.push({ rel: path.relative(root, full), sha256, mtimeMs: stat.mtimeMs });
      }
    }
  };
  walk(root);
  entries.sort((left, right) => left.rel.localeCompare(right.rel));
  return entries;
}

const SPAWN_WAIT_MS = 15_000;
const SETTLE_WAIT_MS = 10_000;
const SIGTERM_GRACE_POLL_MS = 250;
const KILL_GRACE_ADVANCE_MS = 250;

function killSurvivingPids(pids: readonly number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  schedule: typeof setTimeout,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await new Promise<void>((resolve) => {
      schedule(resolve, 20);
    });
  }
  return predicate();
}

function readPidFile(pidFile: string): number[] {
  if (!fs.existsSync(pidFile)) {
    return [];
  }
  return fs
    .readFileSync(pidFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

function slowGitShim(pidFile: string): string {
  const tmpFile = posixShellQuote(`${pidFile}.tmp`);
  const target = posixShellQuote(pidFile);
  return [
    '#!/bin/sh',
    'sleep 60 &',
    'child=$!',
    `printf '%s\\n%s\\n' "$$" "$child" > ${tmpFile}`,
    `mv ${tmpFile} ${target}`,
    'wait "$child"',
    '',
  ].join('\n');
}

async function withCommittedRepo(
  seed: (repo: string) => void,
  fn: (repo: string, sha: string) => Promise<void>,
): Promise<void> {
  await withTempRepo(async (repo) => {
    seed(repo);
    commitAll(repo, 'seed');
    const sha = git(repo, ['rev-parse', 'HEAD']).trim();
    await fn(repo, sha);
  });
}

async function withSlowGitRun(
  fn: (params: {
    readonly repo: string;
    readonly sha: string;
    readonly dest: string;
    readonly pidFile: string;
  }) => Promise<void>,
): Promise<void> {
  await withCommittedRepo(
    (repo) => writeRepoFile(repo, 'README.md', 'base\n'),
    async (repo, sha) => {
      await withArchiveDest(async (parent) => {
        const pidFile = path.join(parent, 'pids.txt');
        const dest = path.join(parent, 'checkout');
        await withFakeBinOnPath('git', slowGitShim(pidFile), () => fn({ repo, sha, dest, pidFile }));
      });
    },
  );
}

async function assertSlowMaterializeStopsOn(params: {
  readonly repo: string;
  readonly sha: string;
  readonly dest: string;
  readonly pidFile: string;
  readonly options: { readonly abortSignal?: AbortSignal; readonly timeoutMs?: number };
  readonly trigger: (pids: readonly number[]) => void;
  readonly expectedError: string;
}): Promise<void> {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const pids: number[] = [];
  // Fake setTimeout/clearTimeout so materializeCommit's timeout timer cannot expire before the shim spawns.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const pending = materializeCommit(params.repo, params.sha, params.dest, params.options);
    const spawned = await waitForCondition(
      () => readPidFile(params.pidFile).length >= 2,
      SPAWN_WAIT_MS,
      realSetTimeout,
    );
    expect(spawned).toBe(true);
    pids.push(...readPidFile(params.pidFile));
    expect(pids.length).toBeGreaterThanOrEqual(2);

    params.trigger(pids);

    const exitedOnTerm = await waitForCondition(
      () => pids.every((pid) => !isProcessAlive(pid)),
      SIGTERM_GRACE_POLL_MS,
      realSetTimeout,
    );
    if (!exitedOnTerm) {
      vi.advanceTimersByTime(KILL_GRACE_ADVANCE_MS);
    }

    let deadlineTimer: ReturnType<typeof realSetTimeout> | undefined;
    const settled = await Promise.race([
      pending,
      new Promise<'settle-timeout'>((resolve) => {
        deadlineTimer = realSetTimeout(() => resolve('settle-timeout'), SETTLE_WAIT_MS);
      }),
    ]);
    if (deadlineTimer !== undefined) {
      realClearTimeout(deadlineTimer);
    }
    expect(settled).not.toBe('settle-timeout');
    expect(settled).toEqual({ ok: false, error: params.expectedError });

    const allDead = await waitForCondition(
      () => pids.every((pid) => !isProcessAlive(pid)),
      SETTLE_WAIT_MS,
      realSetTimeout,
    );
    expect(allDead).toBe(true);
  } finally {
    vi.useRealTimers();
    killSurvivingPids(pids);
  }
}

async function assertSubmoduleMaterialize(
  subPaths: readonly string[],
  expectedNote: string,
  gitmodules?: string,
): Promise<void> {
  await withTempRepo(async (repo) => {
    writeRepoFile(repo, 'README.md', 'super\n');
    const toAdd = ['README.md'];
    if (gitmodules !== undefined) {
      writeRepoFile(repo, '.gitmodules', gitmodules);
      toAdd.push('.gitmodules');
    }
    git(repo, ['add', ...toAdd]);
    for (let i = 0; i < subPaths.length; i += 1) {
      const fakeOid = String(i + 1).repeat(40);
      git(repo, ['update-index', '--add', '--cacheinfo', `160000,${fakeOid},${subPaths[i]}`]);
    }
    git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'add gitlinks']);
    const sha = git(repo, ['rev-parse', 'HEAD']).trim();

    await withArchiveDest(async (dest) => {
      const archived = await materializeCommit(repo, sha, dest);
      expect(archived).toEqual({ ok: true, value: { notes: [expectedNote] } });
      for (const subPath of subPaths) {
        const subDir = path.join(dest, subPath);
        expect(fs.statSync(subDir).isDirectory()).toBe(true);
        expect(fs.readdirSync(subDir)).toEqual([]);
      }
    });
  });
}

describe('materializeCommit', () => {
  it('extracts the commit without touching the working tree', async () => {
    await withCommittedRepo(
      (repo) => writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n'),
      async (repo, sha) => {
        writeRepoFile(repo, 'src/a.ts', 'export const a = 2;\n');
        await withArchiveDest(async (dest) => {
          const archived = await materializeCommit(repo, sha, dest);
          expect(archived.ok).toBe(true);
          expect(fs.readFileSync(path.join(dest, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
          expect(fs.readFileSync(path.join(repo, 'src/a.ts'), 'utf8')).toBe('export const a = 2;\n');
        });
      },
    );
  });

  it('extracts a commit larger than the git spawnSync buffer', async () => {
    const bytes = 33 * 1024 * 1024;
    await withCommittedRepo(
      (repo) => fs.writeFileSync(path.join(repo, 'big.bin'), Buffer.alloc(bytes)),
      async (repo, sha) => {
        await withArchiveDest(async (dest) => {
          const archived = await materializeCommit(repo, sha, dest);
          expect(archived.ok).toBe(true);
          if (!archived.ok) {
            return;
          }
          expect(fs.statSync(path.join(dest, 'big.bin')).size).toBe(bytes);
        });
      },
    );
  });

  it('is an error with stderr when the sha cannot be materialized', async () => {
    await withCommittedRepo(
      (repo) => writeRepoFile(repo, 'README.md', 'base\n'),
      async (repo) => {
        await withArchiveDest(async (dest) => {
          const archived = await materializeCommit(repo, 'not-a-sha', dest);
          expect(archived.ok).toBe(false);
          if (!archived.ok) {
            expect(archived.error).toMatch(/git read-tree --no-sparse-checkout not-a-sha failed:/);
            expect(archived.error).toMatch(/fatal:|not a valid object|unknown revision|ambiguous argument/i);
          }
        });
      },
    );
  });

  it('is an error with stderr when checkout-index fails and cleans up the temp index', async () => {
    await withCommittedRepo(
      (repo) => writeRepoFile(repo, 'README.md', 'base\n'),
      async (repo, sha) => {
        const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const shim = [
          '#!/bin/sh',
          'for arg in "$@"; do',
          '  if [ "$arg" = "checkout-index" ]; then',
          '    echo "checkout boom" >&2',
          '    exit 1',
          '  fi',
          'done',
          `exec ${posixShellQuote(realGit)} "$@"`,
          '',
        ].join('\n');
        await withFakeBinOnPath('git', shim, async () => {
          await withArchiveDest(async (parent) => {
            const dest = path.join(parent, 'checkout');
            const archived = await materializeCommit(repo, sha, dest);
            expect(archived.ok).toBe(false);
            if (!archived.ok) {
              expect(archived.error).toMatch(/git checkout-index .* failed:/);
              expect(archived.error).toMatch(/checkout boom/);
            }
            expect(fs.readdirSync(parent)).toEqual(['checkout']);
          });
        });
      },
    );
  });

  it('CONTRACT: includes export-ignore files and keeps export-subst placeholders literal', async () => {
    await withCommittedRepo(
      (repo) => {
        writeRepoFile(
          repo,
          '.gitattributes',
          'ignored.txt export-ignore\nnested/ignored.ts export-ignore\nsubst.txt export-subst\n',
        );
        writeRepoFile(repo, 'ignored.txt', 'must be present\n');
        writeRepoFile(repo, 'nested/ignored.ts', 'export const kept = true;\n');
        writeRepoFile(repo, 'subst.txt', 'commit=$Format:%H$\n');
      },
      async (repo, sha) => {
        await withArchiveDest(async (dest) => {
          const archived = await materializeCommit(repo, sha, dest);
          expect(archived.ok).toBe(true);
          expect(fs.existsSync(path.join(dest, 'ignored.txt'))).toBe(true);
          expect(fs.readFileSync(path.join(dest, 'ignored.txt'), 'utf8')).toBe('must be present\n');
          expect(fs.readFileSync(path.join(dest, 'nested/ignored.ts'), 'utf8')).toBe('export const kept = true;\n');
          expect(fs.readFileSync(path.join(dest, 'subst.txt'), 'utf8')).toBe('commit=$Format:%H$\n');
        });
      },
    );
  });

  it('GUARD: preserves file contents, executable bits, and symlinks without writing caller index, worktree, or .git', async () => {
    await withCommittedRepo(
      (repo) => {
        writeRepoFile(repo, 'src/file.txt', 'base content\n');
        writeRepoFile(repo, 'bin/run.sh', '#!/bin/sh\necho ok\n');
        fs.chmodSync(path.join(repo, 'bin/run.sh'), 0o755);
        fs.symlinkSync('src/file.txt', path.join(repo, 'link.txt'));
        fs.symlinkSync('missing-target', path.join(repo, 'dangling'));
      },
      async (repo, sha) => {
        // Dirty both the caller's index and working tree after the merge-base commit.
        writeRepoFile(repo, 'staged.txt', 'staged change\n');
        git(repo, ['add', 'staged.txt']);
        writeRepoFile(repo, 'src/file.txt', 'unstaged change\n');

        const stagedBefore = git(repo, ['diff', '--cached', '--name-status']);
        const gitDirBefore = snapshotDir(path.join(repo, '.git'));

        await withArchiveDest(async (parent) => {
          const dest = path.join(parent, 'checkout');
          const archived = await materializeCommit(repo, sha, dest);
          expect(archived.ok).toBe(true);
          expect(fs.readFileSync(path.join(dest, 'src/file.txt'), 'utf8')).toBe('base content\n');
          expect(fs.statSync(path.join(dest, 'src/file.txt')).mode & 0o111).toBe(0);
          expect(fs.readFileSync(path.join(dest, 'bin/run.sh'), 'utf8')).toBe('#!/bin/sh\necho ok\n');
          expect(fs.statSync(path.join(dest, 'bin/run.sh')).mode & 0o111).not.toBe(0);
          expect(fs.lstatSync(path.join(dest, 'link.txt')).isSymbolicLink()).toBe(true);
          expect(fs.readlinkSync(path.join(dest, 'link.txt'))).toBe('src/file.txt');
          expect(fs.lstatSync(path.join(dest, 'dangling')).isSymbolicLink()).toBe(true);
          expect(fs.readlinkSync(path.join(dest, 'dangling'))).toBe('missing-target');
          expect(fs.existsSync(path.join(dest, 'staged.txt'))).toBe(false);
          expect(fs.readdirSync(parent)).toEqual(['checkout']);
        });

        expect(git(repo, ['diff', '--cached', '--name-status'])).toBe(stagedBefore);
        expect(fs.readFileSync(path.join(repo, 'src/file.txt'), 'utf8')).toBe('unstaged change\n');
        expect(fs.readFileSync(path.join(repo, 'staged.txt'), 'utf8')).toBe('staged change\n');
        expect(snapshotDir(path.join(repo, '.git'))).toEqual(gitDirBefore);
      },
    );
  });

  it('CONTRACT: stops every child and returns materializing <sha> interrupted on abort', async () => {
    await withSlowGitRun(async ({ repo, sha, dest, pidFile }) => {
      const preAborted = new AbortController();
      preAborted.abort();
      const immediate = await materializeCommit(repo, sha, dest, { abortSignal: preAborted.signal });
      expect(immediate).toEqual({ ok: false, error: `materializing ${sha} interrupted` });
      expect(fs.existsSync(pidFile)).toBe(false);

      const controller = new AbortController();
      await assertSlowMaterializeStopsOn({
        repo,
        sha,
        dest,
        pidFile,
        options: { abortSignal: controller.signal, timeoutMs: 10_000 },
        trigger: (pids) => {
          expect(pids.every((pid) => isProcessAlive(pid))).toBe(true);
          controller.abort();
        },
        expectedError: `materializing ${sha} interrupted`,
      });
    });
  });

  it('CONTRACT: stops every child and returns materializing <sha> timed out after <N>ms on timeout', async () => {
    await withSlowGitRun(async ({ repo, sha, dest, pidFile }) => {
      await assertSlowMaterializeStopsOn({
        repo,
        sha,
        dest,
        pidFile,
        options: { timeoutMs: 1000 },
        trigger: (pids) => {
          vi.advanceTimersByTime(999);
          expect(vi.getTimerCount()).toBe(1);
          expect(pids.every((pid) => isProcessAlive(pid))).toBe(true);
          vi.advanceTimersByTime(1);
        },
        expectedError: `materializing ${sha} timed out after 1000ms`,
      });
    });
  });

  it('CONTRACT: killActiveProcessGroups synchronously SIGKILLs an in-flight materializeCommit git child and its tree', async () => {
    await withSlowGitRun(async ({ repo, sha, dest, pidFile }) => {
      const pids: number[] = [];
      const killSpy = vi.spyOn(process, 'kill');
      const pending = materializeCommit(repo, sha, dest, { timeoutMs: 30_000 });
      try {
        const spawned = await waitForCondition(() => readPidFile(pidFile).length >= 2, SPAWN_WAIT_MS, setTimeout);
        expect(spawned).toBe(true);
        pids.push(...readPidFile(pidFile));
        expect(pids.every((pid) => isProcessAlive(pid))).toBe(true);

        killSpy.mockClear();
        killActiveProcessGroups();
        const syncSignals = killSpy.mock.calls.map((call) => call[1]);
        expect(syncSignals).toContain('SIGKILL');
        expect(syncSignals).not.toContain('SIGTERM');

        const settled = await pending;
        expect(settled).toEqual({ ok: false, error: `materializing ${sha} interrupted` });

        const allDead = await waitForCondition(
          () => pids.every((pid) => !isProcessAlive(pid)),
          SETTLE_WAIT_MS,
          setTimeout,
        );
        expect(allDead).toBe(true);

        killSpy.mockClear();
        killActiveProcessGroups();
        expect(killSpy.mock.calls).toEqual([]);
      } finally {
        killSpy.mockRestore();
        killSurvivingPids(pids);
        await pending;
      }
    });
  });

  it('CONTRACT: materializes submodule gitlinks as empty directories and reports first five in notes without fetching', async () => {
    await assertSubmoduleMaterialize(
      ['subs/s1', 'subs/s2', 'subs/s3', 'subs/s4', 'subs/s5', 'subs/s6'],
      '6 submodule path(s) not populated: subs/s1, subs/s2, subs/s3, subs/s4, subs/s5 (+1 more)',
      '[submodule "subs/s1"]\n\tpath = subs/s1\n\turl = https://example.invalid/never-fetch.git\n',
    );
    await assertSubmoduleMaterialize(['vendor/lib'], '1 submodule path(s) not populated: vendor/lib');
  });

  it('CONTRACT: never runs LFS smudge, sets GIT_LFS_SKIP_SMUDGE=1, and reports merge-base filter=lfs paths in notes', async () => {
    await withTempRepo(async (repo) => {
      const pointer = 'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 10\n';
      writeRepoFile(repo, '.gitattributes', 'assets/*.bin filter=lfs diff=lfs merge=lfs -text\n');
      writeRepoFile(repo, 'src/plain.ts', 'export const n = 1;\n');
      const lfsFiles = [
        'assets/f1.bin',
        'assets/f2.bin',
        'assets/f3.bin',
        'assets/f4.bin',
        'assets/f5.bin',
        'assets/f6.bin',
      ];
      for (const file of lfsFiles) {
        writeRepoFile(repo, file, pointer);
      }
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
      git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'add lfs pointers']);
      const sha = git(repo, ['rev-parse', 'HEAD']).trim();

      await withArchiveDest(async (parent) => {
        const smudgeMarker = path.join(parent, 'smudge-ran');
        const envLog = path.join(parent, 'env-log.txt');
        const dest = path.join(parent, 'checkout');
        const failCmd = `sh -c ${posixShellQuote(`touch ${posixShellQuote(smudgeMarker)}; exit 99`)}`;
        git(repo, ['config', 'filter.lfs.smudge', failCmd]);
        git(repo, ['config', 'filter.lfs.process', failCmd]);
        git(repo, ['config', 'filter.lfs.required', 'true']);

        const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const spyShim = [
          '#!/bin/sh',
          `printf '%s\\t%s\\n' "$GIT_LFS_SKIP_SMUDGE" "$GIT_INDEX_FILE" >> ${posixShellQuote(envLog)}`,
          `exec ${posixShellQuote(realGit)} "$@"`,
          '',
        ].join('\n');

        const expectedNote =
          '6 LFS path(s) not smudged: assets/f1.bin, assets/f2.bin, assets/f3.bin, assets/f4.bin, assets/f5.bin (+1 more)';

        await withFakeBinOnPath('git', spyShim, async () => {
          const archived = await materializeCommit(repo, sha, dest);
          expect(archived).toEqual({ ok: true, value: { notes: [expectedNote] } });
        });

        expect(fs.existsSync(smudgeMarker)).toBe(false);
        expect(fs.readFileSync(path.join(dest, 'assets/f1.bin'), 'utf8')).toBe(pointer);
        expect(fs.readFileSync(path.join(dest, 'src/plain.ts'), 'utf8')).toBe('export const n = 1;\n');
        const envRows = fs
          .readFileSync(envLog, 'utf8')
          .split('\n')
          .filter((line) => line.length > 0)
          .map((line) => line.split('\t'));
        expect(envRows.length).toBeGreaterThan(0);
        for (const [skipSmudge, indexFile] of envRows) {
          expect(skipSmudge).toBe('1');
          expect(indexFile).toBeDefined();
          expect(path.dirname(indexFile ?? '')).toBe(path.resolve(parent));
        }

        // Removing filter=lfs in the live working tree still reports LFS paths from `sha`.
        writeRepoFile(repo, '.gitattributes', '# cleared in live worktree\n');
        const cleared = await materializeCommit(repo, sha, path.join(parent, 'checkout-cleared-wt'));
        expect(cleared).toEqual({ ok: true, value: { notes: [expectedNote] } });
      });
    });
  });

  it('CONTRACT: returns ok({ notes: [] }) for a commit without submodules or LFS paths', async () => {
    await withCommittedRepo(
      (repo) => writeRepoFile(repo, 'src/index.ts', 'export const ok = true;\n'),
      async (repo, sha) => {
        await withArchiveDest(async (dest) => {
          expect(await materializeCommit(repo, sha, dest)).toEqual({ ok: true, value: { notes: [] } });
        });
      },
    );
  });
});
