import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { startGateCli } from './cli-start.js';
import type { RunCommandFn } from './command.js';
import { TMP_ENV } from './config.js';
import { formatReport } from './report.js';
import { runGate } from './runner.js';
import { EXIT_GATE_ERROR, EXIT_GREEN } from './types.js';
import { commandResult, installIsolatedTmpDir } from '../test/helpers/gate-test.js';
import { isProcessAlive, nodeCommand, waitForFile } from '../test/helpers/process.js';
import { commitAll, withTempRepo, writeRepoFile } from '../test/helpers/temp-repo.js';

class DelayedWritable extends Writable {
  flushed = false;

  override _write(chunk: Buffer, encoding: string, callback: (error?: Error | null) => void): void {
    setTimeout(() => {
      this.flushed = true;
      callback();
    }, 20);
  }
}

function capturingStream(chunks: Buffer[]): NodeJS.WritableStream {
  return new Writable({
    write(chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
}

class FakeRuntime extends EventEmitter {
  argv = ['node', 'cli.js'];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  exitCode: number | string | null | undefined;
  readonly exitCodes: number[] = [];
  readonly stderrChunks: Buffer[] = [];
  cwd = (): string => '/tmp';

  constructor(streams?: { stdout?: NodeJS.WritableStream; stderr?: NodeJS.WritableStream }) {
    super();
    this.stdout = streams?.stdout ?? capturingStream(this.stderrChunks);
    this.stderr = streams?.stderr ?? capturingStream(this.stderrChunks);
  }

  exit(code?: number): void {
    this.exitCode = code ?? this.exitCode;
    if (typeof code === 'number') {
      this.exitCodes.push(code);
    }
  }

  stderrText(): string {
    return Buffer.concat(this.stderrChunks).toString('utf8');
  }
}

function createSplitRuntime(): {
  readonly runtime: FakeRuntime;
  readonly stdoutText: () => string;
  readonly stderrText: () => string;
} {
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const runtime = new FakeRuntime({
    stdout: capturingStream(stdoutChunks),
    stderr: capturingStream(stderrChunks),
  });
  return {
    runtime,
    stdoutText: () => Buffer.concat(stdoutChunks).toString('utf8'),
    stderrText: () => Buffer.concat(stderrChunks).toString('utf8'),
  };
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

function parseReadyPayload(raw: string): { readonly pid: number; readonly tmpDir: string } {
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('pid' in parsed) ||
    !('tmpDir' in parsed) ||
    typeof parsed.pid !== 'number' ||
    typeof parsed.tmpDir !== 'string'
  ) {
    throw new Error(`unexpected ready payload: ${raw}`);
  }
  return { pid: parsed.pid, tmpDir: parsed.tmpDir };
}

function atomicReadyCommand(readyFile: string, options?: { readonly ignoreSigterm?: boolean }): string {
  const tmp = `${readyFile}.tmp`;
  const trap = options?.ignoreSigterm === true ? "process.on('SIGTERM', () => {}); " : '';
  return nodeCommand(
    `${trap}const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(tmp)}, JSON.stringify({ pid: process.pid, tmpDir: process.env.HEIMDALL_TMP })); fs.renameSync(${JSON.stringify(tmp)}, ${JSON.stringify(readyFile)}); setInterval(() => {}, 1000);`,
  );
}

function loadMainWithRunCommand(fakeRunCommand: RunCommandFn) {
  return async () => ({
    main: async (
      argv: readonly string[],
      defaultCwd: string,
      io: { stdout: { write(text: string): void }; stderr: { write(text: string): void } },
      abortSignal?: AbortSignal,
    ) => {
      const outcome = await runGate({
        cwd: defaultCwd,
        runCommand: fakeRunCommand,
        ...(abortSignal !== undefined ? { abortSignal } : {}),
      });
      io.stdout.write(formatReport(outcome));
      return outcome.exitCode;
    },
  });
}

type FakeStopHarness = {
  readonly runtime: FakeRuntime;
  readonly stdoutText: () => string;
  readonly stderrText: () => string;
  readonly stepStarted: Promise<void>;
  readonly teardownStarted: Promise<void>;
  readonly tmpDir: () => string | undefined;
  readonly done: Promise<void>;
};

async function withFakeStopScenario(
  options: { readonly teardownCommand: string; readonly hangTeardown: boolean },
  fn: (harness: FakeStopHarness) => Promise<void>,
): Promise<void> {
  await withTempRepo(async (repo) => {
    writeRepoFile(
      repo,
      'heimdall.config.json',
      JSON.stringify({
        steps: { tests: { command: 'npm test' } },
        teardown: [options.teardownCommand],
      }),
    );
    commitAll(repo, 'init');

    const stepStarted = deferred();
    const teardownStarted = deferred();
    let seenTmpDir: string | undefined;

    const fakeRunCommand: RunCommandFn = async (command, cwd, env, cmdOptions) => {
      if (command === 'npm test') {
        stepStarted.resolve();
        await waitForAbort(cmdOptions?.signal);
        return commandResult({ exitCode: null, signal: 'SIGTERM' });
      }
      seenTmpDir = env[TMP_ENV];
      teardownStarted.resolve();
      if (options.hangTeardown) {
        await waitForAbort(cmdOptions?.signal);
        return commandResult({ exitCode: null, signal: 'SIGKILL' });
      }
      return commandResult({ exitCode: 0, stdout: 'cleaned\n' });
    };

    const { runtime, stdoutText, stderrText } = createSplitRuntime();
    const done = startGateCli({
      proc: runtime,
      argv: [],
      cwd: repo,
      loadMain: loadMainWithRunCommand(fakeRunCommand),
    });

    await fn({
      runtime,
      stdoutText,
      stderrText,
      stepStarted: stepStarted.promise,
      teardownStarted: teardownStarted.promise,
      tmpDir: () => seenTmpDir,
      done,
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('timed out waiting for CLI crash handling');
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function withStubbedPlatform(platform: NodeJS.Platform, fn: () => Promise<void>): Promise<void> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  if (original === undefined) {
    throw new Error('process.platform descriptor missing');
  }
  Object.defineProperty(process, 'platform', {
    value: platform,
    writable: false,
    enumerable: true,
    configurable: true,
  });
  try {
    await fn();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

async function runStartOnPlatform(
  platform: NodeJS.Platform,
  cwd: string,
): Promise<{
  readonly runtime: FakeRuntime;
  readonly stdout: string;
  readonly stderr: string;
  readonly loadMainCalls: number;
}> {
  let loadMainCalls = 0;
  const { runtime, stdoutText, stderrText } = createSplitRuntime();
  await withStubbedPlatform(platform, async () => {
    await startGateCli({
      proc: runtime,
      argv: [],
      cwd,
      loadMain: async () => {
        loadMainCalls += 1;
        return { main: async () => EXIT_GREEN };
      },
    });
  });
  return {
    runtime,
    stdout: stdoutText(),
    stderr: stderrText(),
    loadMainCalls,
  };
}

installIsolatedTmpDir();

describe('startGateCli', () => {
  it('GUARD: fails fast on win32 with GATE ERROR exit 2 before loading main, config, or git', async () => {
    const ran = await runStartOnPlatform('win32', '/nonexistent-windows-cwd');
    expect(ran.runtime.exitCode).toBe(EXIT_GATE_ERROR);
    expect(ran.stdout).toBe('');
    expect(ran.stderr).toBe(
      'GATE ERROR: Heimdall supports macOS and Linux only; Windows users should run it in WSL2\n',
    );
    expect(ran.stderr).not.toMatch(/result:\s+RED/);
    expect(ran.loadMainCalls).toBe(0);
    expect(ran.runtime.listenerCount('SIGINT')).toBe(0);
    expect(ran.runtime.listenerCount('SIGTERM')).toBe(0);
    expect(ran.runtime.listenerCount('SIGHUP')).toBe(0);
  });

  it('CONTRACT: allows linux (including WSL2) and darwin to reach main normally', async () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const ran = await runStartOnPlatform(platform, '/tmp');
      expect(ran.loadMainCalls).toBe(1);
      expect(ran.runtime.exitCode).toBe(EXIT_GREEN);
      expect(ran.stdout).toBe('');
      expect(ran.stderr).toBe('');
    }
  });

  it('treats a missing main module as GATE ERROR exit 2', async () => {
    const runtime = new FakeRuntime();
    await startGateCli({
      proc: runtime,
      argv: [],
      cwd: '/tmp',
      loadMain: async () => {
        throw Object.assign(new Error("Cannot find module './main.js'"), { code: 'ERR_MODULE_NOT_FOUND' });
      },
    });
    expect(runtime.exitCode).toBe(EXIT_GATE_ERROR);
    expect(runtime.stderrText()).toMatch(/GATE ERROR: unexpected exception/);
    expect(runtime.stderrText()).toMatch(/Cannot find module/);
    expect(runtime.stderrText()).not.toMatch(/result:\s+RED/);
  });

  it('treats an uncaught exception as GATE ERROR exit 2, not red', async () => {
    const runtime = new FakeRuntime();
    await startGateCli({
      proc: runtime,
      argv: [],
      cwd: '/tmp',
      loadMain: async () => ({ main: async () => EXIT_GREEN }),
    });
    runtime.emit('uncaughtException', new Error('listener threw'));
    await waitFor(() => runtime.exitCodes.includes(EXIT_GATE_ERROR));
    expect(runtime.exitCode).toBe(EXIT_GATE_ERROR);
    expect(runtime.stderrText()).toMatch(/GATE ERROR: uncaught exception: listener threw/);
    expect(runtime.stderrText()).not.toMatch(/result:\s+RED/);
  });

  it('treats stdout EPIPE as GATE ERROR exit 2', async () => {
    const runtime = new FakeRuntime();
    await startGateCli({
      proc: runtime,
      argv: [],
      cwd: '/tmp',
      loadMain: async () => ({ main: async () => EXIT_GREEN }),
    });
    runtime.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    await waitFor(() => runtime.exitCodes.includes(EXIT_GATE_ERROR));
    expect(runtime.exitCode).toBe(EXIT_GATE_ERROR);
    expect(runtime.stderrText()).toMatch(/GATE ERROR: stdout closed \(EPIPE\)/);
  });

  it('flushes stdio before returning so the summary is not truncated', async () => {
    const stdout = new DelayedWritable();
    const stderr = new DelayedWritable();
    const runtime = new FakeRuntime({ stdout, stderr });
    await startGateCli({
      proc: runtime,
      argv: [],
      cwd: '/tmp',
      loadMain: async () => ({ main: async () => EXIT_GREEN }),
    });
    expect(stdout.flushed).toBe(true);
    expect(stderr.flushed).toBe(true);
    expect(runtime.exitCode).toBe(EXIT_GREEN);
  });

  async function expectStopSignalKillsStepTree(signal: 'SIGINT' | 'SIGTERM'): Promise<void> {
    await withTempRepo(async (repo) => {
      const readyFile = path.join(repo, 'hang.ready');
      writeRepoFile(
        repo,
        'heimdall.config.json',
        JSON.stringify({
          steps: {
            tests: {
              command: atomicReadyCommand(readyFile),
              timeoutMs: 30_000,
            },
          },
        }),
      );
      commitAll(repo, 'init');
      const runtime = new FakeRuntime();
      const done = startGateCli({
        proc: runtime,
        argv: [],
        cwd: repo,
      });
      let emitted = false;
      try {
        const { pid } = parseReadyPayload(await waitForFile(readyFile, 10_000));
        expect(isProcessAlive(pid)).toBe(true);
        emitted = true;
        runtime.emit(signal);
        await done;
        expect(runtime.exitCode).not.toBe(0);
        expect(runtime.exitCode).toBe(EXIT_GATE_ERROR);
        // The pid is the direct child of runCommand (sh execs node), so it is reaped before `done` resolves.
        expect(isProcessAlive(pid)).toBe(false);
      } finally {
        if (!emitted) {
          runtime.emit(signal);
        }
        await done;
      }
    });
  }

  it('GUARD: SIGINT kills the running step tree and exits non-zero', async () => {
    await expectStopSignalKillsStepTree('SIGINT');
  });

  it('GUARD: SIGTERM kills the running step tree and exits non-zero', async () => {
    await expectStopSignalKillsStepTree('SIGTERM');
  });

  async function expectStopSignalAbortsWithTeardownAndCleanup(
    signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP',
  ): Promise<void> {
    await withTempRepo(async (repo) => {
      const readyFile = path.join(repo, 'ready.json');
      const readyTmp = path.join(repo, 'ready.json.tmp');
      const teardownFile = path.join(repo, 'teardown.done');
      writeRepoFile(
        repo,
        'heimdall.config.json',
        JSON.stringify({
          steps: {
            tests: {
              command: `${process.execPath} -e ${JSON.stringify(
                `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(readyTmp)}, JSON.stringify({ pid: process.pid, tmpDir: process.env.HEIMDALL_TMP })); fs.renameSync(${JSON.stringify(readyTmp)}, ${JSON.stringify(readyFile)}); setInterval(() => {}, 1000);`,
              )}`,
              timeoutMs: 30_000,
            },
          },
          teardown: [
            `${process.execPath} -e ${JSON.stringify(
              `require('node:fs').writeFileSync(${JSON.stringify(teardownFile)}, 'done');`,
            )}`,
          ],
        }),
      );
      commitAll(repo, 'init');
      const runtime = new FakeRuntime();
      const done = startGateCli({
        proc: runtime,
        argv: [],
        cwd: repo,
      });
      const readyRaw = await waitForFile(readyFile, 10_000);
      const ready: unknown = JSON.parse(readyRaw);
      if (
        typeof ready !== 'object' ||
        ready === null ||
        !('pid' in ready) ||
        !('tmpDir' in ready) ||
        typeof ready.pid !== 'number' ||
        typeof ready.tmpDir !== 'string'
      ) {
        throw new Error(`unexpected ready payload: ${readyRaw}`);
      }
      expect(ready.tmpDir).toMatch(/heimdall-run-/);
      expect(fs.existsSync(ready.tmpDir)).toBe(true);

      runtime.emit(signal);
      await done;

      expect(runtime.exitCode).toBe(EXIT_GATE_ERROR);
      expect(runtime.stderrText()).toContain(`GATE ERROR: heimdall interrupted (${signal})`);
      expect(isProcessAlive(ready.pid)).toBe(false);
      expect(fs.existsSync(teardownFile)).toBe(true);
      expect(fs.existsSync(ready.tmpDir)).toBe(false);
      expect(runtime.listenerCount(signal)).toBe(0);
    });
  }

  it('CONTRACT: SIGHUP aborts the running step tree, runs teardown, leaves no tmp folder, and exits 2 naming SIGHUP', async () => {
    await expectStopSignalAbortsWithTeardownAndCleanup('SIGHUP');
  });

  it('GUARD: SIGTERM aborts the running step tree, runs teardown, leaves no tmp folder, and exits 2 naming SIGTERM', async () => {
    await expectStopSignalAbortsWithTeardownAndCleanup('SIGTERM');
  });

  it('GUARD: SIGINT aborts the running step tree, runs teardown, leaves no tmp folder, and exits 2 naming SIGINT', async () => {
    await expectStopSignalAbortsWithTeardownAndCleanup('SIGINT');
  });

  it('CONTRACT: a second SIGINT, SIGTERM, or SIGHUP while shutting down force-exits, removes tmp synchronously, writes a one-line forced GATE ERROR, and exits 2 while the first signal stays graceful', async () => {
    const pairs: ReadonlyArray<readonly ['SIGINT' | 'SIGTERM' | 'SIGHUP', 'SIGINT' | 'SIGTERM' | 'SIGHUP']> = [
      ['SIGINT', 'SIGINT'],
      ['SIGTERM', 'SIGHUP'],
      ['SIGHUP', 'SIGTERM'],
    ];

    for (const [firstSignal, secondSignal] of pairs) {
      await withFakeStopScenario(
        { teardownCommand: 'slow-teardown', hangTeardown: true },
        async ({ runtime, stderrText, stepStarted, teardownStarted, tmpDir, done }) => {
          await stepStarted;
          runtime.emit(firstSignal);
          await teardownStarted;

          // First signal stays graceful: no forced exit, no forced stderr line, tmpDir still exists.
          expect(runtime.exitCodes).toEqual([]);
          expect(stderrText()).toBe('');
          const dir = tmpDir();
          expect(dir).toMatch(/heimdall-run-/);
          expect(dir !== undefined && fs.existsSync(dir)).toBe(true);

          // Second signal force-exits synchronously.
          runtime.emit(secondSignal);
          expect(dir !== undefined && fs.existsSync(dir)).toBe(false);
          expect(runtime.exitCode).toBe(EXIT_GATE_ERROR);
          expect(runtime.exitCodes).toEqual([EXIT_GATE_ERROR]);
          const expectedLine = `GATE ERROR: heimdall interrupted (${secondSignal}, forced)\n`;
          expect(stderrText()).toBe(expectedLine);

          // A third signal does not double-write or double-exit.
          runtime.emit(secondSignal);
          expect(runtime.exitCodes).toEqual([EXIT_GATE_ERROR]);
          expect(stderrText()).toBe(expectedLine);

          await done;
          expect(runtime.exitCode).toBe(EXIT_GATE_ERROR);
          expect(runtime.listenerCount(firstSignal)).toBe(0);
          expect(runtime.listenerCount(secondSignal)).toBe(0);
        },
      );
    }
  });

  it('CONTRACT: a second stop signal while shutting down synchronously SIGKILLs live child process groups and removes tmp', async () => {
    await withTempRepo(async (repo) => {
      const stepReady = path.join(repo, 'step.ready');
      const teardownReady = path.join(repo, 'teardown.ready');
      writeRepoFile(
        repo,
        'heimdall.config.json',
        JSON.stringify({
          steps: {
            tests: {
              command: atomicReadyCommand(stepReady),
              timeoutMs: 30_000,
            },
          },
          teardown: [atomicReadyCommand(teardownReady, { ignoreSigterm: true })],
        }),
      );
      commitAll(repo, 'init');

      const { runtime, stderrText } = createSplitRuntime();
      const done = startGateCli({
        proc: runtime,
        argv: [],
        cwd: repo,
      });

      let teardownPid: number | undefined;
      const killSpy = vi.spyOn(process, 'kill');
      try {
        await waitForFile(stepReady, 10_000);
        runtime.emit('SIGINT');

        const ready = parseReadyPayload(await waitForFile(teardownReady, 10_000));
        teardownPid = ready.pid;
        expect(runtime.exitCodes).toEqual([]);
        expect(isProcessAlive(teardownPid)).toBe(true);
        expect(fs.existsSync(ready.tmpDir)).toBe(true);

        killSpy.mockClear();
        runtime.emit('SIGTERM');

        const syncSignals = killSpy.mock.calls.map((call) => call[1]);
        expect(syncSignals).toContain('SIGKILL');
        expect(syncSignals).not.toContain('SIGTERM');
        expect(fs.existsSync(ready.tmpDir)).toBe(false);
        expect(runtime.exitCode).toBe(EXIT_GATE_ERROR);
        expect(runtime.exitCodes).toEqual([EXIT_GATE_ERROR]);
        expect(stderrText()).toBe('GATE ERROR: heimdall interrupted (SIGTERM, forced)\n');

        await done;
        await waitFor(() => teardownPid !== undefined && !isProcessAlive(teardownPid), 10_000);
        expect(isProcessAlive(teardownPid)).toBe(false);
        expect(runtime.listenerCount('SIGINT')).toBe(0);
        expect(runtime.listenerCount('SIGTERM')).toBe(0);
        expect(runtime.listenerCount('SIGHUP')).toBe(0);
      } finally {
        killSpy.mockRestore();
        if (teardownPid !== undefined && isProcessAlive(teardownPid)) {
          try {
            process.kill(teardownPid, 'SIGKILL');
          } catch {
            // already gone
          }
        }
      }
    });
  });

  it('GUARD: a single stop signal stays graceful, runs teardown, and preserves the exit 2 GATE ERROR summary format', async () => {
    await withFakeStopScenario(
      { teardownCommand: 'clean-teardown', hangTeardown: false },
      async ({ runtime, stdoutText, stderrText, stepStarted, teardownStarted, tmpDir, done }) => {
        await stepStarted;
        runtime.emit('SIGINT');
        expect(runtime.exitCodes).toEqual([]);
        expect(stderrText()).toBe('');
        await teardownStarted;
        await done;

        const dir = tmpDir();
        expect(dir).toMatch(/heimdall-run-/);
        expect(dir !== undefined && fs.existsSync(dir)).toBe(false);
        expect(runtime.exitCode).toBe(EXIT_GATE_ERROR);
        expect(runtime.exitCodes).toEqual([]);
        expect(stderrText()).toBe('');
        const report = stdoutText();
        expect(report).toContain('GATE ERROR: heimdall interrupted (SIGINT)');
        expect(report).toContain('──────── HEIMDALL SUMMARY ────────');
        expect(report).toContain('result:   GATE ERROR');
        expect(report).toContain('exit:     2');
        expect(report).not.toContain('forced');
        expect(report).not.toContain('teardown');
      },
    );
  });

  it('treats an unhandled rejection as GATE ERROR exit 2', async () => {
    const runtime = new FakeRuntime();
    await startGateCli({
      proc: runtime,
      argv: [],
      cwd: '/tmp',
      loadMain: async () => ({ main: async () => EXIT_GREEN }),
    });
    runtime.emit('unhandledRejection', new Error('promise rejected'));
    await waitFor(() => runtime.exitCodes.includes(EXIT_GATE_ERROR));
    expect(runtime.stderrText()).toMatch(/GATE ERROR: unhandled rejection: promise rejected/);
  });

  it('CONTRACT: isolates TMPDIR per test so startGateCli uses a per-test port lock dir', async () => {
    const isolatedTmp = os.tmpdir();
    expect(path.basename(isolatedTmp)).toMatch(/^heimdall-test-tmp-/);
    await withTempRepo(async (repo) => {
      writeRepoFile(
        repo,
        'heimdall.config.json',
        JSON.stringify({ steps: { tests: { command: 'npm test' } } }),
      );
      commitAll(repo, 'init');
      const runtime = new FakeRuntime();
      await startGateCli({
        proc: runtime,
        argv: [],
        cwd: repo,
        loadMain: loadMainWithRunCommand(async () => commandResult({ exitCode: 0, stdout: 'ok\n' })),
      });
      expect(runtime.exitCode).toBe(EXIT_GREEN);
    });
    const lockDir = path.join(isolatedTmp, 'heimdall-ports');
    expect(fs.existsSync(lockDir)).toBe(true);
    expect(fs.readdirSync(lockDir)).toEqual([]);
  });
});

describe('cli.ts boot', () => {
  it('a missing dist module from the bin entry exits 2 as GATE ERROR', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-cli-boot-'));
    try {
      const cliSource = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.ts'), 'utf8');
      const transpiled = ts.transpileModule(cliSource, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
        fileName: 'cli.ts',
      });
      const cliPath = path.join(dir, 'cli.mjs');
      fs.writeFileSync(cliPath, transpiled.outputText);
      const child = spawnSync(process.execPath, [cliPath], { encoding: 'utf8' });
      expect(child.status).toBe(EXIT_GATE_ERROR);
      expect(child.stderr).toMatch(/GATE ERROR: unexpected exception/);
      expect(child.status).not.toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
