import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { runCommand } from './command.js';
import {
  STEPS,
  architectureStep,
  createMergeBaseSession,
  customCheckStep,
  eslintStep,
  findingsAtMergeBase,
  jscpdStep,
  knipStep,
  lineChecksStep,
  secretsStep,
  testsStep,
  typecheckStep,
  type StepContext,
} from './steps.js';
import { loadDiffScope, relativizeFindingPaths } from './diff.js';
import { resolveBaseRef } from './git.js';
import { formatFinding, formatReport } from './report.js';
import { EXIT_GREEN, err, ok, type DiffScope, type Finding, type GateConfig, type Result } from './types.js';
import { commandResult as result, parseTestConfig as cfg } from '../test/helpers/gate-test.js';
import { commitAll, git, withTempRepo, writeRepoFile } from '../test/helpers/temp-repo.js';

const GATE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ESLINT_BIN = path.join(GATE_ROOT, 'node_modules', '.bin', 'eslint');
const KNIP_BIN = path.join(GATE_ROOT, 'node_modules', '.bin', 'knip');
const VITEST_BIN = path.join(GATE_ROOT, 'node_modules', '.bin', 'vitest');

const STEP_FILES = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-step-files-'));
fs.mkdirSync(path.join(STEP_FILES, 'src'), { recursive: true });
fs.writeFileSync(path.join(STEP_FILES, 'src/a.ts'), 'export const a = 1;\n');
fs.writeFileSync(path.join(STEP_FILES, 'src/old.ts'), 'export const old = 1;\n');
fs.writeFileSync(path.join(STEP_FILES, 'src/legacy.ts'), 'export const legacy = 1;\n');

const emptyScope: DiffScope = {
  baseRef: 'main',
  mergeBaseSha: 'a',
  changedFiles: new Set(['src/a.ts']),
  addedLines: new Map([['src/a.ts', new Set([1])]]),
  renamedFrom: new Map(),
};

function ctx(overrides: Partial<StepContext> & { config: GateConfig; runCommand: StepContext['runCommand'] }): StepContext {
  const cwd = overrides.cwd ?? STEP_FILES;
  const tmpDir = overrides.tmpDir ?? '/tmp/gate-run';
  const scope = overrides.scope ?? emptyScope;
  const mergeBase =
    overrides.mergeBase ??
    createMergeBaseSession({
      cwd,
      mergeBaseSha: scope.mergeBaseSha,
      tmpDir,
      ...(overrides.abortSignal !== undefined ? { abortSignal: overrides.abortSignal } : {}),
    });
  return {
    cwd,
    tmpDir,
    scope,
    env: process.env,
    mergeBase,
    ...overrides,
  };
}

describe('typecheckStep', () => {
  it('is a GATE ERROR when tsc fails with no parseable errors', async () => {
    const step = await typecheckStep.run(
      ctx({
        config: cfg({ steps: { typecheck: { command: 'npx tsc --noEmit' } } }),
        runCommand: async () => result({ exitCode: 1, stdout: 'tsc: something broke' }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toBe(
        'typecheck command "npx tsc --noEmit" exited 1 without parseable findings: tsc: something broke',
      );
    }
  });

  it('is a GATE ERROR with a tail snippet when tsc fails after long output without parseable errors', async () => {
    const tailError = 'FATAL: JavaScript heap out of memory';
    const output = `HEAD_MARKER ${'a'.repeat(500)}\n${tailError}\n`;
    const expectedTail = output.trim().slice(-400);
    const step = await typecheckStep.run(
      ctx({
        config: cfg({ steps: { typecheck: { command: 'npx tsc --noEmit' } } }),
        runCommand: async () => result({ exitCode: 1, stdout: output }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toBe(
        `typecheck command "npx tsc --noEmit" exited 1 without parseable findings: ...${expectedTail}`,
      );
      expect(step.reason).toContain(tailError);
      expect(step.reason).not.toContain('HEAD_MARKER');
    }
  });

  it('passes when tsc exits 0', async () => {
    const step = await typecheckStep.run(
      ctx({
        config: cfg({ steps: { typecheck: { command: 'npx tsc --noEmit' } } }),
        runCommand: async () => result({ exitCode: 0, stdout: '' }),
      }),
    );
    expect(step.kind).toBe('pass');
  });

  it('is red when tsc prints a type error', async () => {
    const step = await typecheckStep.run(
      ctx({
        config: cfg({ steps: { typecheck: { command: 'npx tsc --noEmit' } } }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: "src/a.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.",
          }),
      }),
    );
    expect(step.kind).toBe('fail');
  });
});

const NODE_STDERR_WARNING =
  '(node:1234) [MODULE_TYPELESS_PACKAGE_JSON] Warning: Treating eslint.config.js as ES module [DEP0040]\n';

describe('eslintStep', () => {
  it('is a GATE ERROR when eslint fails with unparseable output', async () => {
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
        runCommand: async () => result({ exitCode: 2, stdout: 'eslint config is broken' }),
      }),
    );
    expect(step.kind).toBe('error');
  });

  it('is a GATE ERROR when eslint exits 0 with unparseable output', async () => {
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
        runCommand: async () => result({ exitCode: 0, stdout: 'eslint ran with warnings' }),
      }),
    );
    expect(step.kind).toBe('error');
  });

  it('is a GATE ERROR with a tail stderr snippet when unparseable output has long stderr', async () => {
    const tailError = 'Error: Cannot find plugin eslint-plugin-missing';
    const stderr = `EARLY_STDERR ${'w'.repeat(450)}\n${tailError}\n`;
    const expectedTail = stderr.trim().slice(-400);
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
        runCommand: async () => result({ exitCode: 2, stdout: 'not json', stderr }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toContain(`(stderr: ...${expectedTail})`);
      expect(step.reason).toContain(tailError);
      expect(step.reason).not.toContain('EARLY_STDERR');
    }
  });

  it('keeps stderr at or under 400 chars unchanged without an ellipsis', async () => {
    const exact400 = `${'s'.repeat(390)}END_MARKER`;
    expect(exact400.length).toBe(400);
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
        runCommand: async () => result({ exitCode: 2, stdout: 'not json', stderr: `  ${exact400}\n` }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toContain(`(stderr: ${exact400})`);
      expect(step.reason).not.toContain('...');
    }
  });

  it('parses JSON from stdout when stderr has a Node warning', async () => {
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: JSON.stringify([
              {
                filePath: path.join(STEP_FILES, 'src/a.ts'),
                messages: [{ line: 1, ruleId: 'eqeqeq', message: 'use ===', severity: 2 }],
              },
            ]),
            stderr: NODE_STDERR_WARNING,
          }),
      }),
    );
    expect(step.kind).toBe('fail');
  });

  it('does not parse eslint JSON that appears only on stderr', async () => {
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
        runCommand: async () => result({ exitCode: 0, stdout: '', stderr: '[]' }),
      }),
    );
    expect(step.kind).toBe('error');
  });

  it('passes when eslint exits 0', async () => {
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
        runCommand: async () => result({ exitCode: 0, stdout: '[]' }),
      }),
    );
    expect(step.kind).toBe('pass');
  });

  it('does not run a baseline when the only error is on an added line', async () => {
    let calls = 0;
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
        runCommand: async () => {
          calls += 1;
          return result({
            exitCode: 1,
            stdout: JSON.stringify([
              {
                filePath: path.join(STEP_FILES, 'src/a.ts'),
                messages: [{ line: 1, ruleId: 'eqeqeq', message: 'use ===', severity: 2 }],
              },
            ]),
          });
        },
      }),
    );
    expect(step.kind).toBe('fail');
    expect(calls).toBe(1);
  });

  it('does not pass when killed by a signal even if findings are out of scope', async () => {
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
        runCommand: async () =>
          result({
            exitCode: null,
            signal: 'SIGTERM',
            stdout: JSON.stringify([
              {
                filePath: path.join(STEP_FILES, 'src/old.ts'),
                messages: [{ line: 1, ruleId: 'eqeqeq', message: 'use ===', severity: 2 }],
              },
            ]),
          }),
      }),
    );
    expect(step.kind).not.toBe('pass');
    if (step.kind === 'error') {
      expect(step.reason).toMatch(/SIGTERM/);
    }
  });

  it('is a GATE ERROR when a finding cannot be mapped to a repo file', async () => {
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: JSON.stringify([
              {
                filePath: '/elsewhere/src/a.ts',
                messages: [{ line: 1, ruleId: 'eqeqeq', message: 'use ===', severity: 2 }],
              },
            ]),
          }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toMatch(/cannot map finding to a file in the repo/);
    }
  });

  it('is a GATE ERROR when a finding path is inside the repo but the file does not exist', async () => {
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: JSON.stringify([
              {
                filePath: 'src/does-not-exist.ts',
                messages: [{ line: 1, ruleId: 'eqeqeq', message: 'use ===', severity: 2 }],
              },
            ]),
          }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toMatch(/cannot map finding to a file in the repo/);
    }
  });

  it('ignores warnings when maxWarnings is absent', async () => {
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
        runCommand: async () =>
          result({
            exitCode: 0,
            stdout: JSON.stringify([
              {
                filePath: path.join(STEP_FILES, 'src/a.ts'),
                messages: [{ line: 1, ruleId: 'no-console', message: 'unexpected console', severity: 1 }],
              },
            ]),
          }),
      }),
    );
    expect(step.kind).toBe('pass');
  });

  it('is red when maxWarnings is 0 and there is one new warning', async () => {
    const file = path.join(STEP_FILES, 'src/a.ts');
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json', maxWarnings: 0 } } }),
        runCommand: async () =>
          result({
            exitCode: 0,
            stdout: JSON.stringify([
              {
                filePath: file,
                messages: [{ line: 1, ruleId: 'no-console', message: 'unexpected console', severity: 1 }],
              },
            ]),
          }),
      }),
    );
    expect(step.kind).toBe('fail');
    if (step.kind === 'fail') {
      expect(step.findings.map(formatFinding)).toEqual([`${file}:1 [no-console] unexpected console`]);
    }
  });

  it('passes when new warnings do not exceed maxWarnings', async () => {
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json', maxWarnings: 2 } } }),
        runCommand: async () =>
          result({
            exitCode: 0,
            stdout: JSON.stringify([
              {
                filePath: path.join(STEP_FILES, 'src/a.ts'),
                messages: [
                  { line: 1, ruleId: 'no-console', message: 'unexpected console', severity: 1 },
                  { line: 1, ruleId: 'no-debugger', message: 'unexpected debugger', severity: 1 },
                ],
              },
            ]),
          }),
      }),
    );
    expect(step.kind).toBe('pass');
  });

  it('still fails on new errors when maxWarnings is set', async () => {
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json', maxWarnings: 5 } } }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: JSON.stringify([
              {
                filePath: path.join(STEP_FILES, 'src/a.ts'),
                messages: [{ line: 1, ruleId: 'eqeqeq', message: 'use ===', severity: 2 }],
              },
            ]),
          }),
      }),
    );
    expect(step.kind).toBe('fail');
  });

  it('fails on a new unused import on an unchanged line', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'package.json', JSON.stringify({ name: 'fixture', type: 'module' }));
      writeRepoFile(
        repo,
        'eslint.config.js',
        `export default [{
  files: ['**/*.js'],
  languageOptions: { ecmaVersion: 2022, sourceType: 'module' },
  rules: { 'no-unused-vars': 'error' },
}];
`,
      );
      writeRepoFile(repo, 'src/lib.js', 'export function helper() { return 1; }\n');
      writeRepoFile(repo, 'src/used.js', "import { helper } from './lib.js';\nexport const n = helper();\n");
      commitAll(repo, 'base');
      const mergeBaseSha = git(repo, ['rev-parse', 'HEAD']).trim();
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/used.js', "import { helper } from './lib.js';\nexport const n = 1;\n");
      commitAll(repo, 'feat');
      fs.symlinkSync(path.join(GATE_ROOT, 'node_modules'), path.join(repo, 'node_modules'));
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-eslint-unused-'));
      try {
        const step = await eslintStep.run(
          ctx({
            cwd: repo,
            tmpDir,
            scope: {
              baseRef: 'main',
              mergeBaseSha,
              changedFiles: new Set(['src/used.js']),
              addedLines: new Map([['src/used.js', new Set([2])]]),
              renamedFrom: new Map(),
            },
            config: cfg({
              steps: { eslint: { command: `${JSON.stringify(ESLINT_BIN)} . -f json` } },
            }),
            runCommand,
          }),
        );
        expect(step.kind).toBe('fail');
        if (step.kind === 'fail') {
          expect(step.findings.some((hit) => hit.rule === 'no-unused-vars' && hit.line === 1)).toBe(true);
          expect(step.findings.map(formatFinding).some((line) => /used\.js:1 \[no-unused-vars\]/.test(line))).toBe(
            true,
          );
        }
      } finally {
        try {
          fs.unlinkSync(path.join(repo, 'node_modules'));
        } catch {
          // The symlink is removed first so recursive rm cannot walk the real install.
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  it('passes when the only error on an unchanged line already existed at the merge-base', async () => {
    await withEslintRepo(async ({ repo, tmpDir, scope }) => {
      const file = path.join(repo, 'src/old.ts');
      const report = JSON.stringify([
        {
          filePath: file,
          messages: [{ line: 1, ruleId: 'eqeqeq', message: 'use ===', severity: 2 }],
        },
      ]);
      let calls = 0;
      const twoShot = eslintTwoShot(report, report);
      const step = await eslintStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
          runCommand: async (...args: Parameters<StepContext['runCommand']>) => {
            calls += 1;
            return twoShot(...args);
          },
        }),
      );
      expect(step.kind).toBe('pass');
      expect(calls).toBe(2);
    });
  });

  it('fails on a second identical finding that is new versus the merge-base', async () => {
    await withEslintRepo(async ({ repo, tmpDir, scope }) => {
      const file = path.join(repo, 'src/old.ts');
      const current = JSON.stringify([
        {
          filePath: file,
          messages: [
            { line: 1, ruleId: 'eqeqeq', message: 'use ===', severity: 2 },
            { line: 4, ruleId: 'eqeqeq', message: 'use ===', severity: 2 },
          ],
        },
      ]);
      const base = JSON.stringify([
        {
          filePath: file,
          messages: [{ line: 1, ruleId: 'eqeqeq', message: 'use ===', severity: 2 }],
        },
      ]);
      const step = await eslintStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
          runCommand: eslintTwoShot(current, base),
        }),
      );
      expect(step.kind).toBe('fail');
      if (step.kind === 'fail') {
        expect(step.findings).toHaveLength(1);
        expect(step.findings.map(formatFinding)).toEqual([`${file}:4 [eqeqeq] use ===`]);
      }
    });
  });

  it('is a GATE ERROR when the eslint baseline command is missing (exit 127)', async () => {
    await withEslintRepo(async ({ repo, tmpDir, scope }) => {
      const current = JSON.stringify([
        {
          filePath: path.join(repo, 'src/old.ts'),
          messages: [{ line: 1, ruleId: 'eqeqeq', message: 'use ===', severity: 2 }],
        },
      ]);
      const step = await eslintStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
          runCommand: async (...args: Parameters<StepContext['runCommand']>) => {
            const cwd = args[1];
            if (cwd.includes('merge-base')) {
              return result({ exitCode: 127, stderr: 'command not found' });
            }
            return result({ exitCode: 1, stdout: current });
          },
        }),
      );
      expect(step.kind).toBe('error');
      if (step.kind === 'error') {
        expect(step.reason).toMatch(
          /eslint: command not found \(exit 127\); install the tool or fix steps\.eslint\.command/,
        );
      }
    });
  });

  it('passes when a warning on an unchanged line already existed at the merge-base', async () => {
    await withEslintRepo(async ({ repo, tmpDir, scope }) => {
      const report = JSON.stringify([
        {
          filePath: path.join(repo, 'src/a.ts'),
          messages: [{ line: 1, ruleId: 'no-console', message: 'unexpected console', severity: 1 }],
        },
      ]);
      let calls = 0;
      const twoShot = eslintTwoShot(report, report, 0);
      const step = await eslintStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope: {
            ...scope,
            addedLines: new Map([['src/a.ts', new Set([3])]]),
          },
          config: cfg({ steps: { eslint: { command: 'npx eslint -f json', maxWarnings: 0 } } }),
          runCommand: async (...args: Parameters<StepContext['runCommand']>) => {
            calls += 1;
            return twoShot(...args);
          },
        }),
      );
      expect(step.kind).toBe('pass');
      expect(calls).toBe(2);
    });
  });

  it('is red when a new warning on an unchanged line exceeds maxWarnings', async () => {
    await withEslintRepo(async ({ repo, tmpDir, scope }) => {
      const file = path.join(repo, 'src/a.ts');
      const current = JSON.stringify([
        {
          filePath: file,
          messages: [{ line: 1, ruleId: 'no-console', message: 'unexpected console', severity: 1 }],
        },
      ]);
      const step = await eslintStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope: {
            ...scope,
            addedLines: new Map([['src/a.ts', new Set([3])]]),
          },
          config: cfg({ steps: { eslint: { command: 'npx eslint -f json', maxWarnings: 0 } } }),
          runCommand: eslintTwoShot(current, '[]', 0),
        }),
      );
      expect(step.kind).toBe('fail');
      if (step.kind === 'fail') {
        expect(step.findings.map(formatFinding)).toEqual([`${file}:1 [no-console] unexpected console`]);
      }
    });
  });

  it('passes a pre-existing error after a plain git mv', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'src/old.ts', 'export const old = 1;\n');
      commitAll(repo, 'base');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      git(repo, ['mv', 'src/old.ts', 'src/new.ts']);
      commitAll(repo, 'rename');
      const resolved = resolveBaseRef(repo, 'main');
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) {
        throw new Error(resolved.error);
      }
      const loaded = loadDiffScope(repo, resolved.value);
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) {
        throw new Error(loaded.error);
      }
      expect(loaded.value.renamedFrom.get('src/new.ts')).toBe('src/old.ts');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-eslint-rename-'));
      const current = JSON.stringify([
        {
          filePath: path.join(repo, 'src/new.ts'),
          messages: [{ line: 1, ruleId: 'eqeqeq', message: 'use ===', severity: 2 }],
        },
      ]);
      const base = JSON.stringify([
        {
          filePath: path.join(repo, 'src/old.ts'),
          messages: [{ line: 1, ruleId: 'eqeqeq', message: 'use ===', severity: 2 }],
        },
      ]);
      let calls = 0;
      const twoShot = eslintTwoShot(current, base);
      try {
        const step = await eslintStep.run(
          ctx({
            cwd: repo,
            tmpDir,
            scope: loaded.value,
            config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
            runCommand: async (...args: Parameters<StepContext['runCommand']>) => {
              calls += 1;
              return twoShot(...args);
            },
          }),
        );
        expect(step.kind).toBe('pass');
        expect(calls).toBe(2);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  it('passes a no-shadow finding whose line numbers drifted', async () => {
    await withEslintRepo(async ({ repo, tmpDir, scope }) => {
      const file = path.join(repo, 'src/old.ts');
      const current = JSON.stringify([
        {
          filePath: file,
          messages: [
            {
              line: 8,
              ruleId: 'no-shadow',
              messageId: 'noShadow',
              message: "'x' is already declared in the upper scope on line 8 column 2.",
              severity: 2,
            },
          ],
        },
      ]);
      const base = JSON.stringify([
        {
          filePath: file,
          messages: [
            {
              line: 4,
              ruleId: 'no-shadow',
              messageId: 'noShadow',
              message: "'x' is already declared in the upper scope on line 4 column 10.",
              severity: 2,
            },
          ],
        },
      ]);
      const step = await eslintStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
          runCommand: eslintTwoShot(current, base),
        }),
      );
      expect(step.kind).toBe('pass');
    });
  });

  it('fails a complexity finding whose measured value rose on an unchanged line', async () => {
    await withEslintRepo(async ({ repo, tmpDir, scope }) => {
      const file = path.join(repo, 'src/old.ts');
      const current = JSON.stringify([
        {
          filePath: file,
          messages: [
            {
              line: 1,
              ruleId: 'complexity',
              messageId: 'complex',
              message: 'Function has a complexity of 20. Maximum allowed is 10.',
              severity: 2,
            },
          ],
        },
      ]);
      const base = JSON.stringify([
        {
          filePath: file,
          messages: [
            {
              line: 1,
              ruleId: 'complexity',
              messageId: 'complex',
              message: 'Function has a complexity of 15. Maximum allowed is 10.',
              severity: 2,
            },
          ],
        },
      ]);
      const step = await eslintStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
          runCommand: eslintTwoShot(current, base),
        }),
      );
      expect(step.kind).toBe('fail');
      if (step.kind === 'fail') {
        expect(step.findings.map(formatFinding)).toEqual([
          `${file}:1 [complexity] Function has a complexity of 20. Maximum allowed is 10.`,
        ]);
      }
    });
  });

  it('passes a complexity finding whose measured value is unchanged', async () => {
    await withEslintRepo(async ({ repo, tmpDir, scope }) => {
      const file = path.join(repo, 'src/old.ts');
      const report = JSON.stringify([
        {
          filePath: file,
          messages: [
            {
              line: 1,
              ruleId: 'complexity',
              messageId: 'complex',
              message: 'Function has a complexity of 15. Maximum allowed is 10.',
              severity: 2,
            },
          ],
        },
      ]);
      const step = await eslintStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
          runCommand: eslintTwoShot(report, report),
        }),
      );
      expect(step.kind).toBe('pass');
    });
  });

  it('fails one of two same-key complexity leftovers when one measured value got worse', async () => {
    await withEslintRepo(async ({ repo, tmpDir, scope }) => {
      const file = path.join(repo, 'src/old.ts');
      const current = JSON.stringify([
        {
          filePath: file,
          messages: [
            {
              line: 1,
              ruleId: 'complexity',
              messageId: 'complex',
              message: 'Function has a complexity of 29. Maximum allowed is 10.',
              severity: 2,
            },
            {
              line: 2,
              ruleId: 'complexity',
              messageId: 'complex',
              message: 'Function has a complexity of 16. Maximum allowed is 10.',
              severity: 2,
            },
          ],
        },
      ]);
      const base = JSON.stringify([
        {
          filePath: file,
          messages: [
            {
              line: 1,
              ruleId: 'complexity',
              messageId: 'complex',
              message: 'Function has a complexity of 15. Maximum allowed is 10.',
              severity: 2,
            },
            {
              line: 2,
              ruleId: 'complexity',
              messageId: 'complex',
              message: 'Function has a complexity of 30. Maximum allowed is 10.',
              severity: 2,
            },
          ],
        },
      ]);
      const step = await eslintStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
          runCommand: eslintTwoShot(current, base),
        }),
      );
      expect(step.kind).toBe('fail');
      if (step.kind === 'fail') {
        expect(step.findings).toHaveLength(1);
        expect(step.findings[0]?.message).toBe('Function has a complexity of 16. Maximum allowed is 10.');
      }
    });
  });

  it('passes a complexity finding whose measured value dropped but stayed over the limit', async () => {
    await withEslintRepo(async ({ repo, tmpDir, scope }) => {
      const file = path.join(repo, 'src/old.ts');
      const current = JSON.stringify([
        {
          filePath: file,
          messages: [
            {
              line: 1,
              ruleId: 'complexity',
              messageId: 'complex',
              message: 'Function has a complexity of 12. Maximum allowed is 10.',
              severity: 2,
            },
          ],
        },
      ]);
      const base = JSON.stringify([
        {
          filePath: file,
          messages: [
            {
              line: 1,
              ruleId: 'complexity',
              messageId: 'complex',
              message: 'Function has a complexity of 15. Maximum allowed is 10.',
              severity: 2,
            },
          ],
        },
      ]);
      const step = await eslintStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
          runCommand: eslintTwoShot(current, base),
        }),
      );
      expect(step.kind).toBe('pass');
    });
  });

  it('passes a pre-existing finding whose message embeds the absolute root path (raw and realpath)', async () => {
    await withEslintRepo(async ({ repo, tmpDir, scope }) => {
      const codeFrame = (root: string): string =>
        [
          'Error: Calling setState synchronously within an effect can trigger cascading renders',
          '',
          `${path.join(root, 'src/old.ts')}:1:1`,
          '> 1 | export const old = 1;',
          '    | ^^^^^^^^^^^^^^^^^^^^^',
        ].join('\n');

      for (const useRealpathInBase of [false, true]) {
        const step = await eslintStep.run(
          ctx({
            cwd: repo,
            tmpDir,
            scope,
            config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
            runCommand: async (command, cwd) => {
              const embeddedRoot = cwd.includes('merge-base') && useRealpathInBase ? fs.realpathSync(cwd) : cwd;
              return result({
                exitCode: 1,
                stdout: JSON.stringify([
                  {
                    filePath: path.join(embeddedRoot, 'src/old.ts'),
                    messages: [
                      {
                        line: 1,
                        ruleId: 'react-hooks/set-state-in-effect',
                        message: codeFrame(embeddedRoot),
                        severity: 2,
                      },
                    ],
                  },
                ]),
              });
            },
          }),
        );
        expect(step.kind).toBe('pass');
      }
    });
  });

  it('fails when a finding embedding an absolute path has a new message, rule, or file', async () => {
    await withEslintRepo(async ({ repo, tmpDir, scope }) => {
      const reportFor = (root: string, relFile: string, ruleId: string, body: string): string =>
        JSON.stringify([
          {
            filePath: path.join(root, relFile),
            messages: [
              {
                line: 1,
                ruleId,
                message: `${body}\n\n${path.join(root, relFile)}:1:1`,
                severity: 2,
              },
            ],
          },
        ]);

      const cases = [
        { file: 'src/old.ts', rule: 'react-hooks/set-state-in-effect', body: 'Error: new problem' },
        { file: 'src/old.ts', rule: 'react-hooks/refs', body: 'Error: pre-existing problem' },
        { file: 'src/a.ts', rule: 'react-hooks/set-state-in-effect', body: 'Error: pre-existing problem' },
      ];

      for (const variant of cases) {
        const step = await eslintStep.run(
          ctx({
            cwd: repo,
            tmpDir,
            scope,
            config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
            runCommand: async (command, cwd) => {
              if (cwd.includes('merge-base')) {
                return result({
                  exitCode: 1,
                  stdout: reportFor(
                    fs.realpathSync(cwd),
                    'src/old.ts',
                    'react-hooks/set-state-in-effect',
                    'Error: pre-existing problem',
                  ),
                });
              }
              return result({
                exitCode: 1,
                stdout: reportFor(cwd, variant.file, variant.rule, variant.body),
              });
            },
          }),
        );
        expect(step.kind).toBe('fail');
        if (step.kind === 'fail') {
          expect(step.findings).toHaveLength(1);
          expect(step.findings[0]?.rule).toBe(variant.rule);
        }
      }
    });
  });
});

function eslintTwoShot(current: string, base: string, exitCode = 1): StepContext['runCommand'] {
  return async (...args: Parameters<StepContext['runCommand']>) => {
    const cwd = args[1];
    if (cwd.includes('merge-base')) {
      return result({ exitCode, stdout: base });
    }
    return result({ exitCode, stdout: current });
  };
}

async function withEslintRepo(
  fn: (args: { repo: string; tmpDir: string; mergeBaseSha: string; scope: DiffScope }) => Promise<void>,
): Promise<void> {
  await withTempRepo(async (repo) => {
    writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\nexport const leftover = 2;\n');
    writeRepoFile(repo, 'src/old.ts', 'export const old = 1;\n');
    commitAll(repo, 'base');
    const mergeBaseSha = git(repo, ['rev-parse', 'HEAD']).trim();
    git(repo, ['checkout', '-q', '-b', 'feat']);
    writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\nexport const leftover = 2;\nexport const added = 3;\n');
    commitAll(repo, 'feat');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-eslint-step-'));
    try {
      const scope: DiffScope = {
        baseRef: 'main',
        mergeBaseSha,
        changedFiles: new Set(['src/a.ts']),
        addedLines: new Map([['src/a.ts', new Set([3])]]),
        renamedFrom: new Map(),
      };
      await fn({ repo, tmpDir, mergeBaseSha, scope });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
}

const SECRETS_LEAK = 'ghp_LEAKEDSECRETVALUE_doNotPrint';

function secretsJson(filePath: string, line: number, ruleId = '@secretlint/secretlint-rule-github'): string {
  return JSON.stringify([
    {
      filePath,
      messages: [
        {
          ruleId,
          message: `found GitHub Token: ${SECRETS_LEAK}`,
          data: { ID: SECRETS_LEAK },
          loc: { start: { line, column: 1 }, end: { line, column: 40 } },
        },
      ],
    },
  ]);
}

describe('secretsStep', () => {
  it('is off unless the repo config enables it with a command', () => {
    expect(secretsStep.isEnabled(cfg({ steps: { tests: { command: 't' } } }))).toBe(false);
    expect(
      secretsStep.isEnabled(cfg({ steps: { tests: { command: 't' }, secrets: { enabled: false } } })),
    ).toBe(false);
    expect(secretsStep.isEnabled(cfg({ steps: { secrets: { command: 'secretlint --format json "**/*"' } } }))).toBe(
      true,
    );
  });

  it('is a GATE ERROR with no tool text when secrets output is unparseable', async () => {
    const step = await secretsStep.run(
      ctx({
        config: cfg({ steps: { secrets: { command: 'secretlint --format json "**/*"' } } }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: `{ "found": "${SECRETS_LEAK}"`,
            stderr: `secretlint: matched ${SECRETS_LEAK}`,
          }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toBe('secrets output is not JSON (exit 1)');
      expect(step.reason).not.toContain(SECRETS_LEAK);
      expect(JSON.stringify(step)).not.toContain(SECRETS_LEAK);
    }
  });

  it('surfaces parser not-JSON and wrong-shape reasons on the GATE ERROR', async () => {
    const config = cfg({ steps: { secrets: { command: 'secretlint --format json "**/*"' } } });
    const run = (stdout: string) =>
      secretsStep.run(
        ctx({
          config,
          runCommand: async () => result({ exitCode: 1, stdout }),
        }),
      );

    const notJson = await run('not-json');
    expect(notJson.kind).toBe('error');
    if (notJson.kind === 'error') {
      expect(notJson.reason).toBe('secrets output is not JSON (exit 1)');
    }

    const wrongShape = await run('{"filePath":"a.ts","messages":[]}');
    expect(wrongShape.kind).toBe('error');
    if (wrongShape.kind === 'error') {
      expect(wrongShape.reason).toBe('secrets JSON must be an array of file results (exit 1)');
    }
  });

  it('is a GATE ERROR with no tool text when secrets exits non-zero with empty findings', async () => {
    const step = await secretsStep.run(
      ctx({
        config: cfg({ steps: { secrets: { command: 'secretlint --format json "**/*"' } } }),
        runCommand: async () =>
          result({
            exitCode: 2,
            stdout: '[]',
            stderr: `matched ${SECRETS_LEAK}`,
          }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toMatch(/without parseable findings/);
      expect(step.reason).not.toContain(SECRETS_LEAK);
      expect(JSON.stringify(step)).not.toContain(SECRETS_LEAK);
    }
  });

  it('is a GATE ERROR when the command is missing (exit 127)', async () => {
    const step = await secretsStep.run(
      ctx({
        config: cfg({ steps: { secrets: { command: 'secretlint --format json "**/*"' } } }),
        runCommand: async () => result({ exitCode: 127, stderr: 'secretlint: command not found' }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toBe(
        'secrets: command not found (exit 127); install the tool or fix steps.secrets.command',
      );
    }
  });

  it('passes when the only findings are outside the diff', async () => {
    const step = await secretsStep.run(
      ctx({
        config: cfg({ steps: { secrets: { command: 'secretlint --format json "**/*"' } } }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: secretsJson(path.join(STEP_FILES, 'src/old.ts'), 1),
          }),
      }),
    );
    expect(step.kind).toBe('pass');
  });

  it('passes when a finding is in a changed file but not on an added line', async () => {
    const step = await secretsStep.run(
      ctx({
        config: cfg({ steps: { secrets: { command: 'secretlint --format json "**/*"' } } }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: secretsJson(path.join(STEP_FILES, 'src/a.ts'), 2),
          }),
      }),
    );
    expect(step.kind).toBe('pass');
  });

  it('is red for a finding on an added line and lists rule id plus file:line only', async () => {
    const file = path.join(STEP_FILES, 'src/a.ts');
    const step = await secretsStep.run(
      ctx({
        config: cfg({ steps: { secrets: { command: 'secretlint --format json "**/*"' } } }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: secretsJson(file, 1),
          }),
      }),
    );
    expect(step.kind).toBe('fail');
    if (step.kind === 'fail') {
      expect(step.findings).toHaveLength(1);
      expect(step.findings[0]?.rule).toBe('@secretlint/secretlint-rule-github');
      expect(step.findings[0]?.file).toBe(file);
      expect(step.findings[0]?.line).toBe(1);
      expect(step.findings[0]?.message).toBe('');
      expect(step.findings.map(formatFinding)).toEqual([`${file}:1 [@secretlint/secretlint-rule-github]`]);
      expect(JSON.stringify(step.findings)).not.toContain(SECRETS_LEAK);
      expect(step.findings.map(formatFinding).join('\n')).not.toContain(SECRETS_LEAK);
      expect(step.findings.map(formatFinding).join('\n')).not.toContain('found GitHub Token');
    }
  });
});

describe('testsStep', () => {
  it('is a GATE ERROR when tests fail with no parseable names', async () => {
    const step = await testsStep.run(
      ctx({
        config: cfg({ steps: { tests: { command: 'npx vitest run' } } }),
        runCommand: async () => result({ exitCode: 1, stdout: 'Boom' }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toBe('test runner exited 1 with no parseable failed tests: Boom');
    }
  });

  it('includes the trailing error with a leading ellipsis when test output is long and unparseable', async () => {
    const tailError = 'Error: database connection refused on port 5432';
    const stdout = `BANNER_START ${'p'.repeat(500)}\n`;
    const combined = `${stdout}\n${tailError}`;
    const expectedTail = combined.trim().slice(-400);
    const step = await testsStep.run(
      ctx({
        config: cfg({ steps: { tests: { command: 'npx vitest run' } } }),
        runCommand: async () => result({ exitCode: 1, stdout, stderr: `${tailError}\n` }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toBe(`test runner exited 1 with no parseable failed tests: ...${expectedTail}`);
      expect(step.reason).toContain(tailError);
      expect(step.reason).not.toContain('BANNER_START');
    }
  });

  it('is a GATE ERROR when the runner finds no test files', async () => {
    const step = await testsStep.run(
      ctx({
        config: cfg({ steps: { tests: { command: 'npx vitest run' } } }),
        runCommand: async () => result({ exitCode: 1, stdout: 'No test files found, exiting with code 1' }),
      }),
    );
    expect(step.kind).toBe('error');
  });

  it('is a GATE ERROR when the runner prints a config error', async () => {
    const step = await testsStep.run(
      ctx({
        config: cfg({ steps: { tests: { command: 'npx vitest run' } } }),
        runCommand: async () => result({ exitCode: 1, stderr: 'Error: Vitest config not found' }),
      }),
    );
    expect(step.kind).toBe('error');
  });

  it('is a GATE ERROR when the runner is not executable (exit 126)', async () => {
    const step = await testsStep.run(
      ctx({
        config: cfg({ steps: { tests: { command: './tests.sh' } } }),
        runCommand: async () => result({ exitCode: 126, stdout: '' }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toMatch(/not executable/);
    }
  });

  it('is a GATE ERROR when the runner is missing (exit 127)', async () => {
    const step = await testsStep.run(
      ctx({
        config: cfg({ steps: { tests: { command: 'missing-vitest' } } }),
        runCommand: async () => result({ exitCode: 127, stderr: 'command not found' }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toBe(
        'tests: command not found (exit 127); install the tool or fix steps.tests.command',
      );
    }
  });

  it('is a GATE ERROR when a real command is killed by SIGTERM', async () => {
    const step = await testsStep.run(
      ctx({
        cwd: process.cwd(),
        config: cfg({ steps: { tests: { command: 'kill -s TERM $$' } } }),
        runCommand,
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toMatch(/SIGTERM/);
    }
  });

  it('is a GATE ERROR when the runner is killed by a signal', async () => {
    const step = await testsStep.run(
      ctx({
        config: cfg({ steps: { tests: { command: 'npx vitest run' } } }),
        runCommand: async () => result({ exitCode: null, signal: 'SIGKILL', stdout: '' }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toMatch(/SIGKILL/);
    }
  });

  it('is a GATE ERROR when the runner exits null without a signal', async () => {
    const step = await testsStep.run(
      ctx({
        config: cfg({ steps: { tests: { command: 'npx vitest run' } } }),
        runCommand: async () => result({ exitCode: null, signal: null, stdout: 'ok' }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toMatch(/exited null/);
    }
  });

  it('is a GATE ERROR on timeout that names the step and budget', async () => {
    const step = await testsStep.run(
      ctx({
        config: cfg({ steps: { tests: { command: 'npx vitest run', timeoutMs: 250 } } }),
        runCommand: async () => result({ exitCode: null, signal: 'SIGKILL', timedOut: true }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toBe('tests timed out after 250ms');
    }
  });

  it('is red when the runner reports a parseable failed test', async () => {
    const step = await testsStep.run(
      ctx({
        config: cfg({ steps: { tests: { command: 'npx vitest run' } } }),
        runCommand: async () =>
          result({ exitCode: 1, stdout: ' FAIL  src/a.test.ts > suite > real regression\n' }),
      }),
    );
    expect(step.kind).toBe('fail');
  });

  it('passes only when every named failure is the listed file plus full title', async () => {
    const step = await testsStep.run(
      ctx({
        config: cfg({
          steps: { tests: { command: 'npx vitest run' } },
          flakes: ['src/bill.test.ts > suite > times out talking to billing'],
        }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: ' FAIL  src/bill.test.ts > suite > times out talking to billing\n',
          }),
      }),
    );
    expect(step.kind).toBe('pass');
  });

  it('is red when a listed flake fails alongside a file that does not load', async () => {
    const stdout = JSON.stringify({
      success: false,
      numFailedTests: 1,
      testResults: [
        {
          name: '/repo/src/load.test.ts',
          status: 'failed',
          message: 'cannot load this file',
          assertionResults: [],
        },
        {
          name: '/repo/src/bill.test.ts',
          status: 'failed',
          message: '',
          assertionResults: [
            {
              ancestorTitles: ['suite'],
              title: 'times out talking to billing',
              status: 'failed',
            },
          ],
        },
      ],
    });
    const step = await testsStep.run(
      ctx({
        config: cfg({
          steps: { tests: { command: 'npx vitest run --reporter=json' } },
          flakes: ['src/bill.test.ts > suite > times out talking to billing'],
        }),
        runCommand: async () => result({ exitCode: 1, stdout }),
      }),
    );
    expect(step.kind).toBe('fail');
    if (step.kind === 'fail') {
      expect(step.findings.some((hit) => hit.message === 'test file failed to load')).toBe(true);
    }
  });

  it('is red when a listed flake fails alongside an unhandled error', async () => {
    const json = JSON.stringify({
      success: false,
      numFailedTests: 1,
      testResults: [
        {
          name: '/repo/src/bill.test.ts',
          status: 'failed',
          message: '',
          assertionResults: [
            {
              ancestorTitles: ['suite'],
              title: 'times out talking to billing',
              status: 'failed',
            },
          ],
        },
      ],
    });
    const step = await testsStep.run(
      ctx({
        config: cfg({
          steps: { tests: { command: 'npx vitest run --reporter=json' } },
          flakes: ['src/bill.test.ts > suite > times out talking to billing'],
        }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: json,
            stderr: '⎯ Unhandled Errors ⎯\n     Errors  1 error\n',
          }),
      }),
    );
    expect(step.kind).toBe('fail');
    if (step.kind === 'fail') {
      expect(step.findings.some((hit) => hit.message === 'unhandled error')).toBe(true);
    }
  });

  it('is a GATE ERROR when JSON success is false with no named failures', async () => {
    const stdout = JSON.stringify({
      success: false,
      numFailedTests: 0,
      numFailedTestSuites: 0,
      testResults: [
        {
          name: '/repo/src/coverage.test.ts',
          status: 'passed',
          message: '',
          assertionResults: [{ ancestorTitles: ['coverage'], title: 'stays green', status: 'passed' }],
        },
      ],
    });
    const step = await testsStep.run(
      ctx({
        config: cfg({ steps: { tests: { command: 'npx jest --coverage --json' } } }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout,
            stderr: 'Jest: "global" coverage threshold for statements (80%) not met: 40%\n',
          }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toMatch(/test runner exited 1 with no parseable failed tests/);
      expect(step.reason).toMatch(/coverage threshold/);
      expect(step.reason).not.toMatch(/failure with no FAIL file > title line/);
    }
  });

  it('is a GATE ERROR when JSON reports success but the runner still exits non-zero', async () => {
    const stdout = JSON.stringify({
      success: true,
      numFailedTests: 0,
      testResults: [
        {
          name: '/repo/src/unhandled.test.ts',
          status: 'passed',
          message: '',
          assertionResults: [{ ancestorTitles: ['async'], title: 'passes but leaks', status: 'passed' }],
        },
      ],
    });
    const step = await testsStep.run(
      ctx({
        config: cfg({
          steps: { tests: { command: 'npx vitest run --reporter=json' } },
          flakes: ['src/unhandled.test.ts > async > passes but leaks'],
        }),
        runCommand: async () => result({ exitCode: 1, stdout }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toMatch(/test runner exited 1 with no parseable failed tests/);
    }
  });

  it('is red when a listed flake fails alongside a failing hook', async () => {
    const stdout = JSON.stringify({
      success: false,
      numFailedTests: 1,
      testResults: [
        {
          name: '/repo/src/hook.test.ts',
          status: 'failed',
          message: '',
          assertionResults: [{ ancestorTitles: ['hooks'], title: 'never runs', status: 'skipped' }],
        },
        {
          name: '/repo/src/bill.test.ts',
          status: 'failed',
          message: '',
          assertionResults: [
            {
              ancestorTitles: ['suite'],
              title: 'times out talking to billing',
              status: 'failed',
            },
          ],
        },
      ],
    });
    const step = await testsStep.run(
      ctx({
        config: cfg({
          steps: { tests: { command: 'npx vitest run --reporter=json' } },
          flakes: ['src/bill.test.ts > suite > times out talking to billing'],
        }),
        runCommand: async () => result({ exitCode: 1, stdout }),
      }),
    );
    expect(step.kind).toBe('fail');
    if (step.kind === 'fail') {
      expect(step.findings.some((hit) => hit.message === 'failing hook')).toBe(true);
    }
  });

  it('is red when a listed flake fails alongside a failure with no FAIL file > title line', async () => {
    const step = await testsStep.run(
      ctx({
        config: cfg({
          steps: { tests: { command: 'npx vitest run' } },
          flakes: ['src/bill.test.ts > suite > times out talking to billing'],
        }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: `
 FAIL  src/bill.test.ts > suite > times out talking to billing
      Tests  2 failed | 1 passed (3)
`,
          }),
      }),
    );
    expect(step.kind).toBe('fail');
    if (step.kind === 'fail') {
      expect(step.findings.some((hit) => hit.message === 'failure with no FAIL file > title line')).toBe(true);
    }
  });

  it('is red when the same title fails in a different file than the flake', async () => {
    const step = await testsStep.run(
      ctx({
        config: cfg({
          steps: { tests: { command: 'npx vitest run' } },
          flakes: ['src/bill.test.ts > suite > renders'],
        }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: ' FAIL  src/other.test.ts > suite > renders\n',
          }),
      }),
    );
    expect(step.kind).toBe('fail');
  });

  it('catches a load failure next to a listed flake with a real vitest run', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-vitest-step-'));
    try {
      writeRepoFile(dir, 'package.json', JSON.stringify({ name: 'fixture', type: 'module' }));
      fs.symlinkSync(path.join(GATE_ROOT, 'node_modules'), path.join(dir, 'node_modules'));
      writeRepoFile(
        dir,
        'src/named.test.ts',
        `import { describe, it, expect } from 'vitest';
describe('billing', () => {
  it('times out talking to billing', () => { expect(1).toBe(2); });
});
`,
      );
      writeRepoFile(dir, 'src/load.test.ts', "throw new Error('cannot load this file');\n");
      const step = await testsStep.run(
        ctx({
          cwd: dir,
          config: cfg({
            steps: {
              tests: {
                command: `${JSON.stringify(VITEST_BIN)} run --reporter=json`,
              },
            },
            flakes: ['src/named.test.ts > billing > times out talking to billing'],
          }),
          runCommand,
        }),
      );
      expect(step.kind).toBe('fail');
      if (step.kind === 'fail') {
        expect(step.findings.some((hit) => hit.message === 'test file failed to load')).toBe(true);
      }
    } finally {
      const linked = path.join(dir, 'node_modules');
      try {
        fs.unlinkSync(linked);
      } catch {
        // The symlink is removed first so recursive rm cannot walk the real install.
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips when disabled', () => {
    expect(testsStep.isEnabled(cfg({ steps: { 'line-checks': true, tests: { enabled: false, command: 't' } } }))).toBe(
      false,
    );
  });

  it('GUARD: excuses flake-only failures on exit 1 with no signal, no coverage failure, and an unchained command', async () => {
    const flake = 'src/bill.test.ts > suite > times out talking to billing';
    const step = await testsStep.run(
      ctx({
        config: cfg({
          steps: { tests: { command: 'npx vitest run' } },
          flakes: [flake],
        }),
        runCommand: async () =>
          result({
            exitCode: 1,
            signal: null,
            stdout: ` FAIL  ${flake}\n`,
          }),
      }),
    );
    expect(step).toEqual({
      kind: 'pass',
      name: 'tests',
      excused: [flake],
    });
  });

  it('GUARD: excuses flake-only failures for && chains and quoted ; or ||', async () => {
    const flake = 'src/bill.test.ts > suite > times out talking to billing';
    const allowedCommands = [
      'npm run build && npx vitest run',
      "npx vitest run -t 'a; b || c'",
      'npx vitest run -t "a; b || c"',
      'npx vitest run -t "a \\" ; b"',
      'npx vitest run -t a\\;b',
      'npx vitest run -t a\\|\\|b',
    ];
    for (const command of allowedCommands) {
      const step = await testsStep.run(
        ctx({
          config: cfg({
            steps: { tests: { command } },
            flakes: [flake],
          }),
          runCommand: async () =>
            result({
              exitCode: 1,
              signal: null,
              stdout: ` FAIL  ${flake}\n`,
            }),
        }),
      );
      expect(step, command).toEqual({
        kind: 'pass',
        name: 'tests',
        excused: [flake],
      });
    }
  });

  it('CONTRACT: refuses flake excusal and turns RED on exit 137, listing failed tests plus an exit finding', async () => {
    const flakeA = 'src/bill.test.ts > suite > times out talking to billing';
    const flakeB = 'src/pay.test.ts > suite > retries payment';
    const step = await testsStep.run(
      ctx({
        config: cfg({
          steps: { tests: { command: 'npx vitest run' } },
          flakes: [flakeA, flakeB],
        }),
        runCommand: async () =>
          result({
            exitCode: 137,
            signal: null,
            stdout: ` FAIL  ${flakeA}\n FAIL  ${flakeB}\n`,
          }),
      }),
    );
    expect(step.kind).toBe('fail');
    if (step.kind === 'fail') {
      expect(step.findings).toHaveLength(3);
      expect(step.findings.slice(0, 2)).toEqual([
        { step: 'tests', file: 'src/bill.test.ts', line: 0, rule: 'tests', message: 'suite > times out talking to billing' },
        { step: 'tests', file: 'src/pay.test.ts', line: 0, rule: 'tests', message: 'suite > retries payment' },
      ]);
      expect(step.findings[2]?.step).toBe('tests');
      expect(step.findings[2]?.rule).toBe('tests');
      expect(step.findings[2]?.message).toMatch(/137/);
    }
  });

  it('CONTRACT: refuses flake excusal and turns RED on exit 2, listing failed tests plus an exit finding', async () => {
    const flake = 'src/bill.test.ts > suite > times out talking to billing';
    const step = await testsStep.run(
      ctx({
        config: cfg({
          steps: { tests: { command: 'npx vitest run' } },
          flakes: [flake],
        }),
        runCommand: async () =>
          result({
            exitCode: 2,
            signal: null,
            stdout: ` FAIL  ${flake}\n`,
          }),
      }),
    );
    expect(step.kind).toBe('fail');
    if (step.kind === 'fail') {
      expect(step.findings).toHaveLength(2);
      expect(step.findings[0]).toEqual({
        step: 'tests',
        file: 'src/bill.test.ts',
        line: 0,
        rule: 'tests',
        message: 'suite > times out talking to billing',
      });
      expect(step.findings[1]?.step).toBe('tests');
      expect(step.findings[1]?.rule).toBe('tests');
      expect(step.findings[1]?.message).toMatch(/2/);
    }
  });

  it('GUARD: keeps crash and signal exits (134, 139, null/signal) as unexcused GATE ERRORs even on flake-only output', async () => {
    const flake = 'src/bill.test.ts > suite > times out talking to billing';
    const stdout = ` FAIL  ${flake}\n`;
    const cases = [
      { res: result({ exitCode: 134, signal: null, stdout }), pattern: /134|SIGABRT/ },
      { res: result({ exitCode: 139, signal: null, stdout }), pattern: /139|SIGSEGV/ },
      { res: result({ exitCode: null, signal: 'SIGKILL', stdout }), pattern: /SIGKILL/ },
      { res: result({ exitCode: null, signal: null, stdout }), pattern: /null/ },
    ];
    for (const { res, pattern } of cases) {
      const step = await testsStep.run(
        ctx({
          config: cfg({
            steps: { tests: { command: 'npx vitest run' } },
            flakes: [flake],
          }),
          runCommand: async () => res,
        }),
      );
      expect(step.kind).toBe('error');
      if (step.kind === 'error') {
        expect(step.reason).toMatch(pattern);
      }
    }
  });

  it('CONTRACT: refuses flake excusal and turns RED when output reports a Vitest coverage-threshold failure', async () => {
    const flake = 'src/bill.test.ts > suite > times out talking to billing';
    const messages = [
      'ERROR: Coverage for lines (50%) does not meet global threshold (80%)\n',
      '\x1b[31mERROR: Coverage for branches (40%) does not meet "src/**" threshold (80%)\x1b[39m\n',
      'statements (70%) does not meet minimum threshold (80%)\n',
    ];
    for (const stderr of messages) {
      const step = await testsStep.run(
        ctx({
          config: cfg({
            steps: { tests: { command: 'npx vitest run --coverage' } },
            flakes: [flake],
          }),
          runCommand: async () =>
            result({
              exitCode: 1,
              signal: null,
              stdout: ` FAIL  ${flake}\n`,
              stderr,
            }),
        }),
      );
      expect(step.kind, stderr).toBe('fail');
      if (step.kind === 'fail') {
        expect(step.findings).toHaveLength(2);
        expect(step.findings[0]).toEqual({
          step: 'tests',
          file: 'src/bill.test.ts',
          line: 0,
          rule: 'tests',
          message: 'suite > times out talking to billing',
        });
        expect(step.findings[1]?.step).toBe('tests');
        expect(step.findings[1]?.rule).toBe('tests');
        expect(step.findings[1]?.message).toMatch(/coverage/i);
      }
    }
  });

  it('CONTRACT: refuses flake excusal and turns RED when output reports a Jest coverage-threshold failure', async () => {
    const flake = 'src/bill.test.ts > suite > times out talking to billing';
    const stdout = JSON.stringify({
      success: false,
      numFailedTests: 1,
      testResults: [
        {
          name: '/repo/src/bill.test.ts',
          status: 'failed',
          message: '',
          assertionResults: [
            {
              ancestorTitles: ['suite'],
              title: 'times out talking to billing',
              status: 'failed',
            },
          ],
        },
      ],
    });
    const step = await testsStep.run(
      ctx({
        config: cfg({
          steps: { tests: { command: 'npx jest --coverage --json' } },
          flakes: [flake],
        }),
        runCommand: async () =>
          result({
            exitCode: 1,
            signal: null,
            stdout,
            stderr: 'Jest: "global" coverage threshold for statements (80%) not met: 40%\n',
          }),
      }),
    );
    expect(step.kind).toBe('fail');
    if (step.kind === 'fail') {
      expect(step.findings).toHaveLength(2);
      expect(step.findings[0]).toEqual({
        step: 'tests',
        file: '/repo/src/bill.test.ts',
        line: 0,
        rule: 'tests',
        message: 'suite > times out talking to billing',
      });
      expect(step.findings[1]?.step).toBe('tests');
      expect(step.findings[1]?.rule).toBe('tests');
      expect(step.findings[1]?.message).toMatch(/coverage/i);
    }
  });

  it('CONTRACT: refuses flake excusal and turns RED when tests command chains with ; outside quotes', async () => {
    const flake = 'src/bill.test.ts > suite > times out talking to billing';
    const chainedCommands = [
      'npx vitest run; echo after',
      'npx vitest run -t "a\\\\"; echo after',
    ];
    for (const command of chainedCommands) {
      const step = await testsStep.run(
        ctx({
          config: cfg({
            steps: { tests: { command } },
            flakes: [flake],
          }),
          runCommand: async () =>
            result({
              exitCode: 1,
              signal: null,
              stdout: ` FAIL  ${flake}\n`,
            }),
        }),
      );
      expect(step.kind, command).toBe('fail');
      if (step.kind === 'fail') {
        expect(step.findings).toHaveLength(2);
        expect(step.findings[0]).toEqual({
          step: 'tests',
          file: 'src/bill.test.ts',
          line: 0,
          rule: 'tests',
          message: 'suite > times out talking to billing',
        });
        expect(step.findings[1]?.step).toBe('tests');
        expect(step.findings[1]?.rule).toBe('tests');
        expect(step.findings[1]?.message).toContain(';');
      }
    }
  });

  it('CONTRACT: refuses flake excusal and turns RED when tests command chains with || outside quotes', async () => {
    const flake = 'src/bill.test.ts > suite > times out talking to billing';
    const step = await testsStep.run(
      ctx({
        config: cfg({
          steps: { tests: { command: 'npx vitest run || npm run fallback' } },
          flakes: [flake],
        }),
        runCommand: async () =>
          result({
            exitCode: 1,
            signal: null,
            stdout: ` FAIL  ${flake}\n`,
          }),
      }),
    );
    expect(step.kind).toBe('fail');
    if (step.kind === 'fail') {
      expect(step.findings).toHaveLength(2);
      expect(step.findings[0]).toEqual({
        step: 'tests',
        file: 'src/bill.test.ts',
        line: 0,
        rule: 'tests',
        message: 'suite > times out talking to billing',
      });
      expect(step.findings[1]?.step).toBe('tests');
      expect(step.findings[1]?.rule).toBe('tests');
      expect(step.findings[1]?.message).toContain('||');
    }
  });

  it('CONTRACT: refuses flake excusal and turns RED when tests command chains with newline outside quotes', async () => {
    const flake = 'src/bill.test.ts > suite > times out talking to billing';
    const chainedCommands = [
      'vitest run\nnpm run other',
      'vitest run\r\nnpm run other',
      'vitest run\n   \nnpm run other',
      'vitest run -t "a\\\\"\nnpm run other',
      'vitest run -t a\\\\\nnpm run other',
    ];
    for (const command of chainedCommands) {
      const step = await testsStep.run(
        ctx({
          config: cfg({
            steps: { tests: { command } },
            flakes: [flake],
          }),
          runCommand: async () =>
            result({
              exitCode: 1,
              signal: null,
              stdout: ` FAIL  ${flake}\n`,
            }),
        }),
      );
      expect(step.kind, command).toBe('fail');
      if (step.kind === 'fail') {
        expect(step.findings).toEqual([
          {
            step: 'tests',
            file: 'src/bill.test.ts',
            line: 0,
            rule: 'tests',
            message: 'suite > times out talking to billing',
          },
          {
            step: 'tests',
            file: 'tests',
            line: 0,
            rule: 'tests',
            message: 'flakes not excused: tests command chains with "newline" outside quotes',
          },
        ]);
      }
    }
  });

  it('GUARD: excuses flake-only failures for trailing newlines, quoted newlines, backslash-continued lines, && chains, and newlines continuing after && or |', async () => {
    const flake = 'src/bill.test.ts > suite > times out talking to billing';
    const allowedCommands = [
      'vitest run\n',
      'vitest run\r\n',
      'vitest run\n   \t\r\n  ',
      "vitest run -t 'line1\nline2'",
      'vitest run -t "line1\nline2"',
      'vitest run -t "line1\r\nline2"',
      'vitest run \\\n--reporter verbose',
      'vitest run \\\r\n--reporter verbose',
      'npm run build && vitest run\n',
      'npm run build && vitest run',
      'npm run build &&\nvitest run',
      'npm run build &&  \t\r\n  vitest run',
      'npm run build &&\n\nvitest run',
      'npm run build |\nvitest run',
      'npm run build | \r\n vitest run',
    ];
    for (const command of allowedCommands) {
      const step = await testsStep.run(
        ctx({
          config: cfg({
            steps: { tests: { command } },
            flakes: [flake],
          }),
          runCommand: async () =>
            result({
              exitCode: 1,
              signal: null,
              stdout: ` FAIL  ${flake}\n`,
            }),
        }),
      );
      expect(step, command).toEqual({
        kind: 'pass',
        name: 'tests',
        excused: [flake],
      });
    }
  });

  it('GUARD: a newline after || still reports ||, and a real newline after a continued line still reports newline', async () => {
    const flake = 'src/bill.test.ts > suite > times out talking to billing';
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['npm run build ||\nvitest run', '||'],
      ['npm run build ||  \r\n vitest run', '||'],
      ['npm run build &&\nvitest run\nnpm run other', 'newline'],
      ['npm run build |\nvitest run\nnpm run other', 'newline'],
    ];
    for (const [command, operator] of cases) {
      const step = await testsStep.run(
        ctx({
          config: cfg({ steps: { tests: { command } }, flakes: [flake] }),
          runCommand: async () => result({ exitCode: 1, signal: null, stdout: ` FAIL  ${flake}\n` }),
        }),
      );
      expect(step.kind, command).toBe('fail');
      if (step.kind === 'fail') {
        expect(step.findings[1]?.message, command).toBe(
          `flakes not excused: tests command chains with "${operator}" outside quotes`,
        );
      }
    }
  });

  it('GUARD: keeps real non-flake failures, error paths, and excused report format unchanged', async () => {
    const flake = 'src/bill.test.ts > suite > times out talking to billing';
    const real = await testsStep.run(
      ctx({
        config: cfg({
          steps: { tests: { command: 'npx vitest run' } },
          flakes: [flake],
        }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: ` FAIL  ${flake}\n FAIL  src/a.test.ts > suite > real bug\n`,
          }),
      }),
    );
    expect(real).toEqual({
      kind: 'fail',
      name: 'tests',
      findings: [{ step: 'tests', file: 'src/a.test.ts', line: 0, rule: 'tests', message: 'suite > real bug' }],
    });

    const unparseable = await testsStep.run(
      ctx({
        config: cfg({
          steps: { tests: { command: 'npx vitest run' } },
          flakes: [flake],
        }),
        runCommand: async () => result({ exitCode: 1, stdout: 'fatal runner crash' }),
      }),
    );
    expect(unparseable.kind).toBe('error');

    const excused = await testsStep.run(
      ctx({
        config: cfg({
          steps: { tests: { command: 'npx vitest run' } },
          flakes: [flake],
        }),
        runCommand: async () => result({ exitCode: 1, stdout: ` FAIL  ${flake}\n` }),
      }),
    );
    expect(excused.kind).toBe('pass');
    const report = formatReport({
      kind: 'green',
      exitCode: EXIT_GREEN,
      baseRef: 'main',
      mergeBaseSha: 'abc1234',
      headSha: 'def5678',
      warnings: [],
      steps: [excused],
    });
    expect(report).toContain(`tests           pass  (excused 1: ${flake})`);
  });
});

function knipReport(body: Record<string, unknown>): string {
  return JSON.stringify(body);
}

function knipTwoShot(
  current: string,
  base: string,
  baseDir = 'merge-base',
): StepContext['runCommand'] {
  return async (...args: Parameters<StepContext['runCommand']>) => {
    const cwd = args[1];
    if (cwd.includes(baseDir)) {
      return result({ exitCode: 1, stdout: base });
    }
    return result({ exitCode: 1, stdout: current });
  };
}

async function withKnipRepo(
  fn: (args: { repo: string; tmpDir: string; mergeBaseSha: string; scope: DiffScope }) => Promise<void>,
): Promise<void> {
  await withTempRepo(async (repo) => {
    writeRepoFile(repo, 'package.json', JSON.stringify({ name: 'app', type: 'module', dependencies: { leftover: '1.0.0' } }));
    writeRepoFile(
      repo,
      'knip.json',
      JSON.stringify({ entry: ['src/index.ts'], project: ['src/**/*.ts'] }),
    );
    writeRepoFile(
      repo,
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'Node16', moduleResolution: 'Node16', noEmit: true },
        include: ['src/**/*.ts'],
      }),
    );
    writeRepoFile(repo, 'src/lib.ts', 'export function helper() { return 1; }\nexport function used() { return 2; }\n');
    writeRepoFile(repo, 'src/index.ts', "import { helper, used } from './lib.js';\nexport const n = helper() + used();\n");
    writeRepoFile(repo, 'src/legacy.ts', 'export const leftover = 1;\n');
    commitAll(repo, 'base');
    const mergeBaseSha = git(repo, ['rev-parse', 'HEAD']).trim();
    git(repo, ['checkout', '-q', '-b', 'feat']);
    writeRepoFile(repo, 'src/index.ts', "import { used } from './lib.js';\nexport const n = used();\n");
    commitAll(repo, 'feat');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-knip-step-'));
    try {
      const scope: DiffScope = {
        baseRef: 'main',
        mergeBaseSha,
        changedFiles: new Set(['src/index.ts']),
        addedLines: new Map([['src/index.ts', new Set([1, 2])]]),
        renamedFrom: new Map(),
      };
      await fn({ repo, tmpDir, mergeBaseSha, scope });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
}

describe('knipStep', () => {
  it('is a GATE ERROR when knip exits 0 with unparseable output', async () => {
    const step = await knipStep.run(
      ctx({
        config: cfg({ steps: { knip: { command: 'npx knip --reporter json' } } }),
        runCommand: async () => result({ exitCode: 0, stdout: 'knip done' }),
      }),
    );
    expect(step.kind).toBe('error');
  });

  it('fails on a helper left unused after its last caller is deleted', async () => {
    await withKnipRepo(async ({ repo, tmpDir, scope }) => {
      const current = knipReport({
        files: [],
        issues: [
          { file: 'src/lib.ts', exports: [{ name: 'helper', line: 1 }] },
          { file: 'src/legacy.ts', exports: [{ name: 'leftover', line: 1 }] },
        ],
      });
      const base = knipReport({
        files: [],
        issues: [{ file: 'src/legacy.ts', exports: [{ name: 'leftover', line: 1 }] }],
      });
      const step = await knipStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { knip: { command: 'npx knip --reporter json' } } }),
          runCommand: knipTwoShot(current, base),
        }),
      );
      expect(step.kind).toBe('fail');
      if (step.kind === 'fail') {
        expect(step.findings.some((hit) => hit.message === 'helper')).toBe(true);
        expect(step.findings.some((hit) => hit.message === 'leftover')).toBe(false);
      }
    });
  });

  it('passes when the only knip findings already existed at the merge-base', async () => {
    await withKnipRepo(async ({ repo, tmpDir, scope }) => {
      const report = knipReport({
        files: ['src/legacy.ts'],
        issues: [{ file: 'src/legacy.ts', exports: [{ name: 'leftover', line: 1 }] }],
      });
      const step = await knipStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { knip: { command: 'npx knip --reporter json' } } }),
          runCommand: knipTwoShot(report, report),
        }),
      );
      expect(step.kind).toBe('pass');
    });
  });

  it('is a GATE ERROR with stderr when the merge-base tree cannot be materialized', async () => {
    await withKnipRepo(async ({ repo, tmpDir, scope }) => {
      const current = knipReport({
        files: [],
        issues: [{ file: 'src/lib.ts', exports: [{ name: 'helper', line: 1 }] }],
      });
      const step = await knipStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope: { ...scope, mergeBaseSha: 'not-a-real-sha' },
          config: cfg({ steps: { knip: { command: 'npx knip --reporter json' } } }),
          runCommand: knipTwoShot(current, knipReport({ files: [], issues: [] })),
        }),
      );
      expect(step.kind).toBe('error');
      if (step.kind === 'error') {
        expect(step.reason).toMatch(/cannot compute knip baseline/);
        expect(step.reason).toMatch(/fatal:|not a valid object|unknown revision|ambiguous argument/i);
      }
    });
  });

  it('deletes the knip baseline tree after a materialize failure', async () => {
    await withKnipRepo(async ({ repo, tmpDir, scope }) => {
      const current = knipReport({
        files: [],
        issues: [{ file: 'src/lib.ts', exports: [{ name: 'helper', line: 1 }] }],
      });
      const dest = path.join(tmpDir, 'merge-base');
      const step = await knipStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope: { ...scope, mergeBaseSha: 'not-a-real-sha' },
          config: cfg({ steps: { knip: { command: 'npx knip --reporter json' } } }),
          runCommand: knipTwoShot(current, knipReport({ files: [], issues: [] })),
        }),
      );
      expect(step.kind).toBe('error');
      expect(fs.existsSync(dest)).toBe(false);
    });
  });

  it('shares third-party packages from the live checkout into the knip baseline', async () => {
    await withKnipRepo(async ({ repo, tmpDir, scope }) => {
      writeRepoFile(repo, '.gitignore', 'node_modules\n');
      fs.mkdirSync(path.join(repo, 'node_modules', 'root-dep'), { recursive: true });
      writeRepoFile(repo, 'node_modules/root-dep/id.txt', 'live-dep\n');
      const current = knipReport({
        files: [],
        issues: [{ file: 'src/lib.ts', exports: [{ name: 'helper', line: 1 }] }],
      });
      const base = knipReport({ files: [], issues: [] });
      let sawShare = false;
      const step = await knipStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { knip: { command: 'npx knip --reporter json' } } }),
          runCommand: async (...args: Parameters<StepContext['runCommand']>) => {
            const cwd = args[1];
            if (cwd.includes('merge-base')) {
              const destDep = path.join(cwd, 'node_modules', 'root-dep');
              expect(fs.lstatSync(destDep).isSymbolicLink()).toBe(true);
              expect(fs.realpathSync(destDep)).toBe(
                fs.realpathSync(path.join(repo, 'node_modules', 'root-dep')),
              );
              sawShare = true;
              return result({ exitCode: 1, stdout: base });
            }
            return result({ exitCode: 1, stdout: current });
          },
        }),
      );
      expect(sawShare).toBe(true);
      expect(step.kind).toBe('fail');
    });
  });

  it('sets pnpm_config_verify_deps_before_run=false only on the knip baseline run when node_modules is shared', async () => {
    await withKnipRepo(async ({ repo, tmpDir, scope }) => {
      writeRepoFile(repo, '.gitignore', 'node_modules\n');
      fs.mkdirSync(path.join(repo, 'node_modules', 'root-dep'), { recursive: true });
      writeRepoFile(repo, 'node_modules/root-dep/id.txt', 'live-dep\n');
      const current = knipReport({
        files: [],
        issues: [{ file: 'src/lib.ts', exports: [{ name: 'helper', line: 1 }] }],
      });
      const base = knipReport({ files: [], issues: [] });
      const stepEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH, CUSTOM_VAR: 'keep' };
      let liveEnv: NodeJS.ProcessEnv | undefined;
      let baseEnv: NodeJS.ProcessEnv | undefined;
      const step = await knipStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          env: stepEnv,
          config: cfg({ steps: { knip: { command: 'npx knip --reporter json' } } }),
          runCommand: async (...args: Parameters<StepContext['runCommand']>) => {
            const cwd = args[1];
            const env = args[2];
            if (cwd.includes('merge-base')) {
              baseEnv = env;
              return result({ exitCode: 1, stdout: base });
            }
            liveEnv = env;
            return result({ exitCode: 1, stdout: current });
          },
        }),
      );
      expect(step.kind).toBe('fail');
      expect(liveEnv?.pnpm_config_verify_deps_before_run).toBeUndefined();
      expect(baseEnv?.pnpm_config_verify_deps_before_run).toBe('false');
      expect(baseEnv?.CUSTOM_VAR).toBe('keep');
      expect(stepEnv.pnpm_config_verify_deps_before_run).toBeUndefined();
    });
  });

  it('is a GATE ERROR when the knip baseline command is missing (exit 127)', async () => {
    await withKnipRepo(async ({ repo, tmpDir, scope }) => {
      const current = knipReport({
        files: [],
        issues: [{ file: 'src/lib.ts', exports: [{ name: 'helper', line: 1 }] }],
      });
      const step = await knipStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { knip: { command: 'npx knip --reporter json' } } }),
          runCommand: async (...args: Parameters<StepContext['runCommand']>) => {
            const cwd = args[1];
            if (cwd.includes('merge-base')) {
              return result({ exitCode: 127, stderr: 'command not found' });
            }
            return result({ exitCode: 1, stdout: current });
          },
        }),
      );
      expect(step.kind).toBe('error');
      if (step.kind === 'error') {
        expect(step.reason).toMatch(
          /knip: command not found \(exit 127\); install the tool or fix steps\.knip\.command/,
        );
      }
    });
  });

  it('is a GATE ERROR when baseline knip output is unparseable', async () => {
    await withKnipRepo(async ({ repo, tmpDir, scope }) => {
      const current = knipReport({
        files: [],
        issues: [{ file: 'src/lib.ts', exports: [{ name: 'helper', line: 1 }] }],
      });
      const step = await knipStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { knip: { command: 'npx knip --reporter json' } } }),
          runCommand: async (...args: Parameters<StepContext['runCommand']>) => {
            const cwd = args[1];
            if (cwd.includes('merge-base')) {
              return result({ exitCode: 0, stdout: 'knip baseline garbage' });
            }
            return result({ exitCode: 1, stdout: current });
          },
        }),
      );
      expect(step.kind).toBe('error');
      if (step.kind === 'error') {
        expect(step.reason).toMatch(/knip baseline/);
      }
    });
  });

  it('fails when a dependency becomes unused after its last importer is deleted', async () => {
    await withKnipRepo(async ({ repo, tmpDir, scope }) => {
      const current = knipReport({
        files: [],
        issues: [{ file: 'package.json', dependencies: [{ name: 'leftover', line: 10 }] }],
      });
      const base = knipReport({ files: [], issues: [] });
      const step = await knipStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { knip: { command: 'npx knip --reporter json' } } }),
          runCommand: knipTwoShot(current, base),
        }),
      );
      expect(step.kind).toBe('fail');
      if (step.kind === 'fail') {
        expect(step.findings.some((hit) => hit.rule === 'dependencies' && hit.message === 'leftover')).toBe(true);
      }
    });
  });

  it('does not fail on a version bump of a pre-existing unused dependency', async () => {
    await withKnipRepo(async ({ repo, tmpDir, mergeBaseSha, scope }) => {
      writeRepoFile(
        repo,
        'package.json',
        JSON.stringify({ name: 'app', dependencies: { leftover: '2.0.0' } }),
      );
      const current = knipReport({
        files: [],
        issues: [{ file: 'package.json', dependencies: [{ name: 'leftover', line: 10 }] }],
      });
      const step = await knipStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope: {
            ...scope,
            changedFiles: new Set(['package.json']),
            addedLines: new Map([['package.json', new Set([10])]]),
          },
          config: cfg({ steps: { knip: { command: 'npx knip --reporter json' } } }),
          runCommand: knipTwoShot(current, current),
        }),
      );
      expect(mergeBaseSha).toBeTruthy();
      expect(step.kind).toBe('pass');
    });
  });

  it('does not fail on a pre-existing unused dep in a touched workspace package.json', async () => {
    await withKnipRepo(async ({ repo, tmpDir, mergeBaseSha, scope }) => {
      writeRepoFile(
        repo,
        'packages/x/package.json',
        JSON.stringify({ name: 'x', dependencies: { leftover: '1.0.0' } }),
      );
      git(repo, ['add', 'packages/x/package.json']);
      const current = knipReport({
        files: [],
        issues: [{ file: 'packages/x/package.json', dependencies: [{ name: 'leftover', line: 8 }] }],
      });
      const step = await knipStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope: {
            ...scope,
            mergeBaseSha,
            changedFiles: new Set(['packages/x/package.json']),
            addedLines: new Map([['packages/x/package.json', new Set([8])]]),
          },
          config: cfg({ steps: { knip: { command: 'npx knip --reporter json' } } }),
          runCommand: knipTwoShot(current, current),
        }),
      );
      expect(step.kind).toBe('pass');
    });
  });

  it('fails on a newly added unused dependency', async () => {
    await withKnipRepo(async ({ repo, tmpDir, mergeBaseSha, scope }) => {
      writeRepoFile(
        repo,
        'package.json',
        JSON.stringify({ name: 'app', dependencies: { leftover: '1.0.0', extra: '1.0.0' } }),
      );
      const current = knipReport({
        files: [],
        issues: [{ file: 'package.json', dependencies: [{ name: 'extra', line: 10 }] }],
      });
      const base = knipReport({ files: [], issues: [] });
      const step = await knipStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope: {
            ...scope,
            mergeBaseSha,
            changedFiles: new Set(['package.json']),
            addedLines: new Map([['package.json', new Set([10])]]),
          },
          config: cfg({ steps: { knip: { command: 'npx knip --reporter json' } } }),
          runCommand: knipTwoShot(current, base),
        }),
      );
      expect(step.kind).toBe('fail');
      if (step.kind === 'fail') {
        expect(step.findings.some((hit) => hit.message === 'extra')).toBe(true);
      }
    });
  });

  it('catches a leftover unused helper with a real knip run', async () => {
    await withKnipRepo(async ({ repo, tmpDir, mergeBaseSha, scope }) => {
      const step = await knipStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope: { ...scope, mergeBaseSha },
          config: cfg({
            steps: {
              knip: { command: `${JSON.stringify(KNIP_BIN)} --reporter json --no-progress` },
            },
          }),
          runCommand,
        }),
      );
      expect(step.kind).toBe('fail');
      if (step.kind === 'fail') {
        expect(
          step.findings.some((hit) => hit.rule === 'exports' && hit.message === 'helper' && hit.file.includes('lib')),
        ).toBe(true);
        expect(step.findings.some((hit) => hit.message === 'leftover')).toBe(false);
      }
    });
  });

  it('passes a pre-existing unused export after a plain git mv', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'src/old.ts', 'export const leftover = 1;\n');
      commitAll(repo, 'base');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      git(repo, ['mv', 'src/old.ts', 'src/new.ts']);
      commitAll(repo, 'rename');
      const resolved = resolveBaseRef(repo, 'main');
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) {
        throw new Error(resolved.error);
      }
      const loaded = loadDiffScope(repo, resolved.value);
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) {
        throw new Error(loaded.error);
      }
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-knip-rename-'));
      const current = knipReport({
        files: [],
        issues: [{ file: 'src/new.ts', exports: [{ name: 'leftover', line: 1 }] }],
      });
      const base = knipReport({
        files: [],
        issues: [{ file: 'src/old.ts', exports: [{ name: 'leftover', line: 1 }] }],
      });
      try {
        const step = await knipStep.run(
          ctx({
            cwd: repo,
            tmpDir,
            scope: loaded.value,
            config: cfg({ steps: { knip: { command: 'npx knip --reporter json' } } }),
            runCommand: knipTwoShot(current, base),
          }),
        );
        expect(step.kind).toBe('pass');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});

function knipProductionStepFromSteps(): (typeof STEPS)[number] {
  const step = STEPS.find((entry) => entry.name === 'knip-production');
  if (!step) {
    throw new Error('knip-production step missing from STEPS');
  }
  return step;
}

const KNIP_PRODUCTION_COMMAND = 'npx knip --production --reporter json --no-progress';

describe('knip-production step', () => {
  it('runs right after knip in STEPS', () => {
    const names = STEPS.map((step) => step.name);
    const knipIndex = names.indexOf('knip');
    expect(knipIndex).toBeGreaterThanOrEqual(0);
    expect(names[knipIndex + 1]).toBe('knip-production');
  });

  it('is disabled and skipped when absent from config', async () => {
    const step = knipProductionStepFromSteps();
    const withoutStep = cfg({ steps: { tests: { command: 't' } } });
    expect(step.isEnabled(withoutStep)).toBe(false);
    expect(
      step.isEnabled(cfg({ steps: { tests: { command: 't' }, 'knip-production': { enabled: false } } })),
    ).toBe(false);
    expect(step.isEnabled(cfg({ steps: { 'knip-production': { command: KNIP_PRODUCTION_COMMAND } } }))).toBe(true);

    const ran = await step.run(
      ctx({
        config: withoutStep,
        runCommand: async () => {
          throw new Error('should not run when absent');
        },
      }),
    );
    expect(ran).toEqual({ kind: 'skipped', name: 'knip-production', reason: 'disabled' });
  });

  it('fails only on findings new versus the merge-base, tags step knip-production, and runs in the shared baseline dir', async () => {
    const step = knipProductionStepFromSteps();
    await withKnipRepo(async ({ repo, tmpDir, scope }) => {
      const current = knipReport({
        files: ['src/only-tests.ts'],
        issues: [
          {
            file: 'src/lib.ts',
            exports: [{ name: 'testOnlyHelper', line: 1 }],
            enumMembers: { Color: [{ name: 'Unused', line: 5 }] },
            duplicates: [[{ name: 'dup', line: 9 }, { name: 'default', line: 10 }]],
          },
          { file: 'src/legacy.ts', exports: [{ name: 'leftover', line: 1 }] },
        ],
      });
      const base = knipReport({
        files: [],
        issues: [{ file: 'src/legacy.ts', exports: [{ name: 'leftover', line: 1 }] }],
      });
      const seenCwds: string[] = [];
      const res = await step.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { 'knip-production': { command: KNIP_PRODUCTION_COMMAND } } }),
          runCommand: async (...args) => {
            seenCwds.push(args[1]);
            return knipTwoShot(current, base)(...args);
          },
        }),
      );
      expect(seenCwds).toEqual([repo, path.join(tmpDir, 'merge-base')]);
      expect(res.kind).toBe('fail');
      if (res.kind === 'fail') {
        expect(res.name).toBe('knip-production');
        expect(res.findings.every((hit) => hit.step === 'knip-production')).toBe(true);
        expect(res.findings.map((hit) => `${hit.rule}:${hit.message}`)).toEqual([
          'files:src/only-tests.ts',
          'exports:testOnlyHelper',
          'enumMembers:Color.Unused',
          'duplicates:dup|default',
        ]);
        expect(res.findings.some((hit) => hit.message === 'leftover')).toBe(false);
      }
    });
  });

  it('passes when the same finding also exists at the merge-base', async () => {
    const step = knipProductionStepFromSteps();
    await withKnipRepo(async ({ repo, tmpDir, scope }) => {
      const report = knipReport({
        files: [],
        issues: [{ file: 'src/legacy.ts', exports: [{ name: 'leftover', line: 1 }] }],
      });
      const res = await step.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { 'knip-production': { command: KNIP_PRODUCTION_COMMAND } } }),
          runCommand: knipTwoShot(report, report),
        }),
      );
      expect(res).toEqual({ kind: 'pass', name: 'knip-production' });
    });
  });

  it('catches an export unused in production even when plain knip passes', async () => {
    const prodStep = knipProductionStepFromSteps();
    await withKnipRepo(async ({ repo, tmpDir, scope }) => {
      const config = cfg({
        steps: {
          knip: { command: 'npx knip --reporter json --no-progress' },
          'knip-production': { command: KNIP_PRODUCTION_COMMAND },
        },
      });
      const runCommand: StepContext['runCommand'] = async (command, cwd) => {
        if (command === config.steps.knip?.command) {
          return result({ exitCode: 0, stdout: knipReport({ files: [], issues: [] }) });
        }
        if (cwd.includes('merge-base')) {
          return result({ exitCode: 0, stdout: knipReport({ files: [], issues: [] }) });
        }
        return result({
          exitCode: 1,
          stdout: knipReport({
            files: [],
            issues: [{ file: 'src/lib.ts', exports: [{ name: 'onlyUsedInTests', line: 3 }] }],
          }),
        });
      };

      const plain = await knipStep.run(ctx({ cwd: repo, tmpDir, scope, config, runCommand }));
      const prod = await prodStep.run(ctx({ cwd: repo, tmpDir, scope, config, runCommand }));

      expect(plain).toEqual({ kind: 'pass', name: 'knip' });
      expect(prod.kind).toBe('fail');
      if (prod.kind === 'fail') {
        expect(prod.name).toBe('knip-production');
        expect(prod.findings).toEqual([
          {
            step: 'knip-production',
            file: 'src/lib.ts',
            line: 3,
            rule: 'exports',
            message: 'onlyUsedInTests',
          },
        ]);
      }
    });
  });
});

const ARCHITECTURE_COMMAND = 'depcruise src --output-type json';

function architectureViolation(
  from: string,
  to: string,
  rule: string,
  severity: 'error' | 'warn' | 'info',
  cycle?: readonly unknown[],
): Record<string, unknown> {
  if (cycle === undefined) {
    return { from, to, rule: { name: rule, severity } };
  }
  return { from, to, rule: { name: rule, severity }, cycle };
}

function architectureReport(violations: readonly unknown[]): string {
  return JSON.stringify({ summary: { violations } });
}

function architectureTwoShot(current: string, base: string): StepContext['runCommand'] {
  return async (...args: Parameters<StepContext['runCommand']>) => {
    const cwd = args[1];
    if (cwd.includes('merge-base')) {
      return result({ exitCode: 1, stdout: base });
    }
    return result({ exitCode: 1, stdout: current });
  };
}

async function withArchitectureRepo(
  fn: (args: { repo: string; tmpDir: string; mergeBaseSha: string; scope: DiffScope }) => Promise<void>,
): Promise<void> {
  await withTempRepo(async (repo) => {
    writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
    commitAll(repo, 'base');
    const mergeBaseSha = git(repo, ['rev-parse', 'HEAD']).trim();
    git(repo, ['checkout', '-q', '-b', 'feat']);
    writeRepoFile(repo, 'src/b.ts', "import { a } from './a.js';\nexport const b = a;\n");
    commitAll(repo, 'feat');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-architecture-step-'));
    try {
      const scope: DiffScope = {
        baseRef: 'main',
        mergeBaseSha,
        changedFiles: new Set(['src/b.ts']),
        addedLines: new Map([['src/b.ts', new Set([1, 2])]]),
        renamedFrom: new Map(),
      };
      await fn({ repo, tmpDir, mergeBaseSha, scope });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
}

describe('architectureStep', () => {
  it('is off unless the repo config enables it with a command', () => {
    expect(architectureStep.isEnabled(cfg({ steps: { tests: { command: 't' } } }))).toBe(false);
    expect(
      architectureStep.isEnabled(cfg({ steps: { tests: { command: 't' }, architecture: { enabled: false } } })),
    ).toBe(false);
    expect(
      architectureStep.isEnabled(cfg({ steps: { architecture: { command: ARCHITECTURE_COMMAND } } })),
    ).toBe(true);
  });

  it('is a GATE ERROR when output is not JSON', async () => {
    const step = await architectureStep.run(
      ctx({
        config: cfg({ steps: { architecture: { command: ARCHITECTURE_COMMAND } } }),
        runCommand: async () => result({ exitCode: 1, stdout: "ERROR: Can't open .dependency-cruiser.js" }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toMatch(/not JSON/);
    }
  });

  it('is a GATE ERROR when the command is missing (exit 127)', async () => {
    const step = await architectureStep.run(
      ctx({
        config: cfg({ steps: { architecture: { command: ARCHITECTURE_COMMAND } } }),
        runCommand: async () => result({ exitCode: 127, stderr: 'command not found' }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toBe(
        'architecture: command not found (exit 127); install the tool or fix steps.architecture.command',
      );
    }
  });

  it('is a GATE ERROR when dependency-cruiser errors out with no error violations', async () => {
    const step = await architectureStep.run(
      ctx({
        config: cfg({ steps: { architecture: { command: ARCHITECTURE_COMMAND } } }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: architectureReport([]),
            stderr: "ERROR: The rules file '.dependency-cruiser.js' is empty",
          }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toMatch(/without parseable findings/);
    }
  });

  it('skips the baseline run when the branch has no error violations', async () => {
    let calls = 0;
    const step = await architectureStep.run(
      ctx({
        config: cfg({ steps: { architecture: { command: ARCHITECTURE_COMMAND } } }),
        runCommand: async () => {
          calls += 1;
          return result({
            exitCode: 0,
            stdout: architectureReport([
              architectureViolation('src/a.ts', 'src/legacy.ts', 'no-legacy', 'warn'),
            ]),
          });
        },
      }),
    );
    expect(step.kind).toBe('pass');
    expect(calls).toBe(1);
  });

  it('fails on a new error-severity violation', async () => {
    await withArchitectureRepo(async ({ repo, tmpDir, scope }) => {
      const current = architectureReport([
        architectureViolation('src/a.ts', 'src/forbidden.ts', 'not-to-unallowed', 'error'),
        architectureViolation('src/legacy.ts', 'src/old.ts', 'not-to-unallowed', 'error'),
      ]);
      const base = architectureReport([
        architectureViolation('src/legacy.ts', 'src/old.ts', 'not-to-unallowed', 'error'),
      ]);
      const step = await architectureStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { architecture: { command: ARCHITECTURE_COMMAND } } }),
          runCommand: architectureTwoShot(current, base),
        }),
      );
      expect(step.kind).toBe('fail');
      if (step.kind === 'fail') {
        expect(step.findings.map(formatFinding)).toEqual([
          '[not-to-unallowed] src/a.ts -> src/forbidden.ts',
        ]);
      }
    });
  });

  it('passes when the only error violations already existed at the merge-base', async () => {
    await withArchitectureRepo(async ({ repo, tmpDir, scope }) => {
      const report = architectureReport([
        architectureViolation('src/legacy.ts', 'src/old.ts', 'not-to-unallowed', 'error'),
      ]);
      const step = await architectureStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { architecture: { command: ARCHITECTURE_COMMAND } } }),
          runCommand: architectureTwoShot(report, report),
        }),
      );
      expect(step.kind).toBe('pass');
    });
  });

  it('fails on a new circular dependency and reports the cycle path', async () => {
    await withArchitectureRepo(async ({ repo, tmpDir, scope }) => {
      const current = architectureReport([
        architectureViolation('src/a.ts', 'src/b.ts', 'no-circular', 'error', [
          { name: 'src/b.ts', dependencyTypes: ['local'] },
          { name: 'src/a.ts', dependencyTypes: ['local'] },
        ]),
      ]);
      const base = architectureReport([]);
      const step = await architectureStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { architecture: { command: ARCHITECTURE_COMMAND } } }),
          runCommand: architectureTwoShot(current, base),
        }),
      );
      expect(step.kind).toBe('fail');
      if (step.kind === 'fail') {
        expect(step.findings).toEqual([
          {
            step: 'architecture',
            file: 'src/a.ts',
            line: 0,
            rule: 'no-circular',
            message: 'src/a.ts -> src/b.ts -> src/a.ts',
          },
        ]);
        expect(step.findings.map(formatFinding)).toEqual([
          '[no-circular] src/a.ts -> src/b.ts -> src/a.ts',
        ]);
      }
    });
  });

  it('is a GATE ERROR when the architecture baseline command is missing (exit 127)', async () => {
    await withArchitectureRepo(async ({ repo, tmpDir, scope }) => {
      const current = architectureReport([
        architectureViolation('src/a.ts', 'src/forbidden.ts', 'not-to-unallowed', 'error'),
      ]);
      const step = await architectureStep.run(
        ctx({
          cwd: repo,
          tmpDir,
          scope,
          config: cfg({ steps: { architecture: { command: ARCHITECTURE_COMMAND } } }),
          runCommand: async (...args: Parameters<StepContext['runCommand']>) => {
            const cwd = args[1];
            if (cwd.includes('merge-base')) {
              return result({ exitCode: 127, stderr: 'command not found' });
            }
            return result({ exitCode: 1, stdout: current });
          },
        }),
      );
      expect(step.kind).toBe('error');
      if (step.kind === 'error') {
        expect(step.reason).toMatch(
          /architecture: command not found \(exit 127\); install the tool or fix steps\.architecture\.command/,
        );
      }
    });
  });

  it('passes a pre-existing error-severity violation after a plain git mv', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'src/old.ts', 'export const old = 1;\n');
      commitAll(repo, 'base');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      git(repo, ['mv', 'src/old.ts', 'src/new.ts']);
      commitAll(repo, 'rename');
      const resolved = resolveBaseRef(repo, 'main');
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) {
        throw new Error(resolved.error);
      }
      const loaded = loadDiffScope(repo, resolved.value);
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) {
        throw new Error(loaded.error);
      }
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-architecture-rename-'));
      const current = architectureReport([
        architectureViolation('src/new.ts', 'src/forbidden.ts', 'not-to-unallowed', 'error'),
      ]);
      const base = architectureReport([
        architectureViolation('src/old.ts', 'src/forbidden.ts', 'not-to-unallowed', 'error'),
      ]);
      try {
        const step = await architectureStep.run(
          ctx({
            cwd: repo,
            tmpDir,
            scope: loaded.value,
            config: cfg({ steps: { architecture: { command: ARCHITECTURE_COMMAND } } }),
            runCommand: architectureTwoShot(current, base),
          }),
        );
        expect(step.kind).toBe('pass');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});

function symlinkRel(fromAbs: string, toAbs: string): void {
  fs.mkdirSync(path.dirname(fromAbs), { recursive: true });
  fs.symlinkSync(path.relative(path.dirname(fromAbs), toAbs), fromAbs);
}

function parseFakeTsv(output: string): Result<Finding[]> {
  const findings: Finding[] = [];
  for (const line of output.split('\n')) {
    if (line === '') {
      continue;
    }
    const parts = line.split('\t');
    if (parts.length !== 4) {
      return err('fake output is not file\\trule\\tmessage\\tline TSV');
    }
    const [file, rule, message, lineText] = parts;
    const lineNo = Number(lineText);
    if (file === undefined || rule === undefined || message === undefined || !Number.isInteger(lineNo)) {
      return err('fake output is not file\\trule\\tmessage\\tline TSV');
    }
    findings.push({ step: 'jscpd', file, line: lineNo, rule, message });
  }
  return ok(findings);
}

describe('findingsAtMergeBase', () => {
  it('runs the supplied command on a merge-base copy and parses with the caller parser', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'base');
      const mergeBaseSha = git(repo, ['rev-parse', 'HEAD']).trim();
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 2;\n');
      commitAll(repo, 'feat');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-base-findings-'));
      try {
        const dest = path.join(tmpDir, 'merge-base');
        const stepCtx = ctx({
          cwd: repo,
          tmpDir,
          scope: { ...emptyScope, mergeBaseSha },
          config: cfg({ steps: { jscpd: { command: 'fake-jscpd' } } }),
          runCommand: async (command, cwd) => {
            expect(command).toBe('fake-jscpd');
            expect(cwd).toBe(dest);
            expect(fs.readFileSync(path.join(cwd, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
            return result({ exitCode: 0, stdout: 'src/a.ts\tduplicate\tclone\t1\n' });
          },
        });
        const parsed = await findingsAtMergeBase(
          stepCtx,
          'jscpd',
          'fake-jscpd',
          parseFakeTsv,
          relativizeFindingPaths,
        );
        expect(parsed).toEqual([{ step: 'jscpd', file: 'src/a.ts', line: 1, rule: 'duplicate', message: 'clone' }]);
        // Owned by the session/runner; kept alive across steps until dispose().
        expect(fs.existsSync(dest)).toBe(true);
        stepCtx.mergeBase.dispose();
        expect(fs.existsSync(dest)).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  it('is a GATE ERROR that names the step when the merge-base cannot be materialized', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'base');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-base-findings-'));
      try {
        const dest = path.join(tmpDir, 'merge-base');
        const step = await findingsAtMergeBase(
          ctx({
            cwd: repo,
            tmpDir,
            scope: { ...emptyScope, mergeBaseSha: 'not-a-real-sha' },
            config: cfg({ steps: { jscpd: { command: 'fake-jscpd' } } }),
            runCommand: async () => result({ exitCode: 0, stdout: '' }),
          }),
          'jscpd',
          'fake-jscpd',
          parseFakeTsv,
          relativizeFindingPaths,
        );
        expect(Array.isArray(step)).toBe(false);
        if (!Array.isArray(step)) {
          expect(step.kind).toBe('error');
          if (step.kind === 'error') {
            expect(step.reason).toMatch(/cannot compute jscpd baseline at not-a-real-sha/);
          }
        }
        expect(fs.existsSync(dest)).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  it('is a GATE ERROR when the baseline command is missing (exit 127)', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'base');
      const mergeBaseSha = git(repo, ['rev-parse', 'HEAD']).trim();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-base-findings-'));
      try {
        const step = await findingsAtMergeBase(
          ctx({
            cwd: repo,
            tmpDir,
            scope: { ...emptyScope, mergeBaseSha },
            config: cfg({ steps: { jscpd: { command: 'fake-jscpd' } } }),
            runCommand: async () => result({ exitCode: 127, stderr: 'command not found' }),
          }),
          'jscpd',
          'fake-jscpd',
          parseFakeTsv,
          relativizeFindingPaths,
        );
        expect(Array.isArray(step)).toBe(false);
        if (!Array.isArray(step)) {
          expect(step.kind).toBe('error');
          if (step.kind === 'error') {
            expect(step.reason).toBe(
              'jscpd baseline: jscpd: command not found (exit 127); install the tool or fix steps.jscpd.command',
            );
          }
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  it('resolves workspace packages in the baseline copy to merge-base source, not the live checkout', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, '.gitignore', 'node_modules\n');
      writeRepoFile(repo, 'packages/pkg/index.js', "export const v = 'base';\n");
      writeRepoFile(repo, 'packages/app/index.js', "export const app = 'base';\n");
      commitAll(repo, 'base');
      const mergeBaseSha = git(repo, ['rev-parse', 'HEAD']).trim();
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'packages/pkg/index.js', "export const v = 'branch';\n");
      writeRepoFile(repo, 'packages/added/index.js', "export const v = 'added';\n");
      commitAll(repo, 'feat');

      symlinkRel(path.join(repo, 'node_modules', '@scope', 'pkg'), path.join(repo, 'packages', 'pkg'));
      symlinkRel(path.join(repo, 'node_modules', '@scope', 'added'), path.join(repo, 'packages', 'added'));
      symlinkRel(
        path.join(repo, 'packages', 'app', 'node_modules', '@scope', 'pkg'),
        path.join(repo, 'packages', 'pkg'),
      );
      fs.mkdirSync(path.join(repo, 'node_modules', '@scope', 'other'), { recursive: true });
      writeRepoFile(repo, 'node_modules/@scope/other/id.txt', 'third-party\n');
      fs.mkdirSync(path.join(repo, 'node_modules', 'loose-dep'), { recursive: true });
      writeRepoFile(repo, 'node_modules/loose-dep/id.txt', 'loose\n');
      const livePkgLink = fs.readlinkSync(path.join(repo, 'node_modules', '@scope', 'pkg'));
      const liveAddedLink = fs.readlinkSync(path.join(repo, 'node_modules', '@scope', 'added'));
      const liveOtherStat = fs.statSync(path.join(repo, 'node_modules', '@scope', 'other', 'id.txt'));

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-base-findings-'));
      try {
        const dest = path.join(tmpDir, 'merge-base');
        let sawBaseCopy = false;
        const parsed = await findingsAtMergeBase(
          ctx({
            cwd: repo,
            tmpDir,
            scope: { ...emptyScope, mergeBaseSha },
            config: cfg({ steps: { jscpd: { command: 'fake-jscpd' } } }),
            runCommand: async (command, cwd) => {
              expect(command).toBe('fake-jscpd');
              expect(cwd).toBe(dest);
              expect(fs.readFileSync(path.join(cwd, 'packages', 'pkg', 'index.js'), 'utf8')).toBe(
                "export const v = 'base';\n",
              );
              expect(fs.readFileSync(path.join(cwd, 'node_modules', '@scope', 'pkg', 'index.js'), 'utf8')).toBe(
                "export const v = 'base';\n",
              );
              expect(fs.realpathSync(path.join(cwd, 'node_modules', '@scope', 'pkg'))).toBe(
                fs.realpathSync(path.join(cwd, 'packages', 'pkg')),
              );
              expect(
                fs.readFileSync(path.join(cwd, 'packages', 'app', 'node_modules', '@scope', 'pkg', 'index.js'), 'utf8'),
              ).toBe("export const v = 'base';\n");
              expect(fs.existsSync(path.join(cwd, 'node_modules', '@scope', 'added'))).toBe(false);
              expect(fs.lstatSync(path.join(cwd, 'node_modules', 'loose-dep')).isSymbolicLink()).toBe(true);
              expect(fs.realpathSync(path.join(cwd, 'node_modules', 'loose-dep'))).toBe(
                fs.realpathSync(path.join(repo, 'node_modules', 'loose-dep')),
              );
              expect(fs.lstatSync(path.join(cwd, 'node_modules', '@scope', 'other')).isSymbolicLink()).toBe(true);
              expect(fs.realpathSync(path.join(cwd, 'node_modules', '@scope', 'other'))).toBe(
                fs.realpathSync(path.join(repo, 'node_modules', '@scope', 'other')),
              );
              expect(fs.lstatSync(path.join(cwd, 'node_modules')).isSymbolicLink()).toBe(false);
              fs.writeFileSync(path.join(cwd, 'node_modules', 'probe.txt'), 'dest-only\n');
              expect(fs.existsSync(path.join(repo, 'node_modules', 'probe.txt'))).toBe(false);
              sawBaseCopy = true;
              return result({ exitCode: 0, stdout: 'src/a.ts\tduplicate\tclone\t1\n' });
            },
          }),
          'jscpd',
          'fake-jscpd',
          parseFakeTsv,
          relativizeFindingPaths,
        );
        expect(sawBaseCopy).toBe(true);
        expect(parsed).toEqual([{ step: 'jscpd', file: 'src/a.ts', line: 1, rule: 'duplicate', message: 'clone' }]);
        expect(fs.readFileSync(path.join(repo, 'packages', 'pkg', 'index.js'), 'utf8')).toBe(
          "export const v = 'branch';\n",
        );
        expect(fs.readlinkSync(path.join(repo, 'node_modules', '@scope', 'pkg'))).toBe(livePkgLink);
        expect(fs.readlinkSync(path.join(repo, 'node_modules', '@scope', 'added'))).toBe(liveAddedLink);
        expect(fs.readFileSync(path.join(repo, 'node_modules', '@scope', 'other', 'id.txt'), 'utf8')).toBe(
          'third-party\n',
        );
        expect(fs.statSync(path.join(repo, 'node_modules', '@scope', 'other', 'id.txt')).mtimeMs).toBe(
          liveOtherStat.mtimeMs,
        );
        expect(fs.existsSync(path.join(repo, 'node_modules', 'probe.txt'))).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  async function captureBaselineEnv(
    repo: string,
    mergeBaseSha: string,
    stepEnv: NodeJS.ProcessEnv,
  ): Promise<NodeJS.ProcessEnv | undefined> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-base-findings-'));
    try {
      let capturedEnv: NodeJS.ProcessEnv | undefined;
      const parsed = await findingsAtMergeBase(
        ctx({
          cwd: repo,
          tmpDir,
          scope: { ...emptyScope, mergeBaseSha },
          env: stepEnv,
          config: cfg({ steps: { jscpd: { command: 'fake-jscpd' } } }),
          runCommand: async (command, cwd, env) => {
            expect(command).toBe('fake-jscpd');
            expect(cwd).toBe(path.join(tmpDir, 'merge-base'));
            capturedEnv = env;
            return result({ exitCode: 0, stdout: '' });
          },
        }),
        'jscpd',
        'fake-jscpd',
        parseFakeTsv,
        relativizeFindingPaths,
      );
      expect(parsed).toEqual([]);
      return capturedEnv;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it('sets pnpm_config_verify_deps_before_run=false in baseline env when node_modules is linked', async () => {
    for (const nmRel of ['node_modules', path.join('packages', 'app', 'node_modules')]) {
      await withTempRepo(async (repo) => {
        writeRepoFile(repo, '.gitignore', 'node_modules\n');
        writeRepoFile(repo, 'packages/app/index.js', 'export const app = 1;\n');
        commitAll(repo, 'base');
        const mergeBaseSha = git(repo, ['rev-parse', 'HEAD']).trim();
        fs.mkdirSync(path.join(repo, nmRel, 'dep'), { recursive: true });
        writeRepoFile(repo, path.join(nmRel, 'dep', 'id.txt'), 'live\n');

        const stepEnv: NodeJS.ProcessEnv = { EXISTING_FLAG: 'keep' };
        const capturedEnv = await captureBaselineEnv(repo, mergeBaseSha, stepEnv);
        expect(capturedEnv?.pnpm_config_verify_deps_before_run).toBe('false');
        expect(capturedEnv?.EXISTING_FLAG).toBe('keep');
        expect(stepEnv.pnpm_config_verify_deps_before_run).toBeUndefined();
      });
    }
  });

  it('preserves an existing pnpm_config_verify_deps_before_run value from ctx.env', async () => {
    for (const existing of ['install', '']) {
      await withTempRepo(async (repo) => {
        writeRepoFile(repo, '.gitignore', 'node_modules\n');
        writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
        commitAll(repo, 'base');
        const mergeBaseSha = git(repo, ['rev-parse', 'HEAD']).trim();
        fs.mkdirSync(path.join(repo, 'node_modules', 'dep'), { recursive: true });

        const stepEnv: NodeJS.ProcessEnv = {
          EXISTING_FLAG: 'keep',
          pnpm_config_verify_deps_before_run: existing,
        };
        const capturedEnv = await captureBaselineEnv(repo, mergeBaseSha, stepEnv);
        expect(capturedEnv?.pnpm_config_verify_deps_before_run).toBe(existing);
        expect(capturedEnv?.EXISTING_FLAG).toBe('keep');
      });
    }
  });

  it('leaves baseline env unchanged when no node_modules is linked', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, '.gitignore', 'node_modules\n');
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'base');
      const mergeBaseSha = git(repo, ['rev-parse', 'HEAD']).trim();
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'packages/branch-only/index.js', 'export const x = 1;\n');
      commitAll(repo, 'feat');

      const withoutNm = await captureBaselineEnv(repo, mergeBaseSha, { EXISTING_FLAG: 'keep' });
      expect(withoutNm).toEqual({ EXISTING_FLAG: 'keep' });
      expect('pnpm_config_verify_deps_before_run' in (withoutNm ?? {})).toBe(false);

      fs.mkdirSync(path.join(repo, 'packages', 'branch-only', 'node_modules', 'dep'), { recursive: true });
      const withUnlinkedBranchNm = await captureBaselineEnv(repo, mergeBaseSha, { EXISTING_FLAG: 'keep' });
      expect(withUnlinkedBranchNm).toEqual({ EXISTING_FLAG: 'keep' });
      expect('pnpm_config_verify_deps_before_run' in (withUnlinkedBranchNm ?? {})).toBe(false);
    });
  });

  it('CONTRACT: skips git-ignored directories when walking for node_modules while still linking ignored node_modules dirs', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, '.gitignore', 'node_modules\ndist/\ncache/\n');
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      writeRepoFile(repo, 'packages/app/index.js', 'export const app = 1;\n');
      // Track dist/keep.txt at merge-base so dest/dist exists in the baseline copy.
      writeRepoFile(repo, 'dist/keep.txt', 'base\n');
      git(repo, ['add', '-f', 'dist/keep.txt']);
      commitAll(repo, 'base');
      const mergeBaseSha = git(repo, ['rev-parse', 'HEAD']).trim();

      git(repo, ['checkout', '-q', '-b', 'feat']);
      // Remove tracked dist/keep.txt so dist/ is now a git-ignored directory in live checkout.
      git(repo, ['rm', '-q', 'dist/keep.txt']);
      commitAll(repo, 'feat');

      // Ignored node_modules dirs (root + workspace) must still be recorded and linked.
      fs.mkdirSync(path.join(repo, 'node_modules', 'root-dep'), { recursive: true });
      writeRepoFile(repo, 'node_modules/root-dep/id.txt', 'root\n');
      fs.mkdirSync(path.join(repo, 'packages', 'app', 'node_modules', 'app-dep'), { recursive: true });
      writeRepoFile(repo, 'packages/app/node_modules/app-dep/id.txt', 'app\n');

      // Nested node_modules inside ignored dist/ must NOT be walked or linked.
      fs.mkdirSync(path.join(repo, 'dist', 'node_modules', 'dist-dep'), { recursive: true });
      writeRepoFile(repo, 'dist/node_modules/dist-dep/id.txt', 'dist\n');
      fs.mkdirSync(path.join(repo, 'cache', 'deep'), { recursive: true });
      writeRepoFile(repo, 'cache/deep/data.txt', 'cached\n');

      const repoReal = fs.realpathSync(repo);
      const distReal = path.join(repoReal, 'dist');
      const cacheReal = path.join(repoReal, 'cache');
      const walkedDirs: string[] = [];
      const realReaddirSync = fs.readdirSync.bind(fs);
      const spy = vi.spyOn(fs, 'readdirSync').mockImplementation((...args: Parameters<typeof fs.readdirSync>) => {
        walkedDirs.push(path.resolve(String(args[0])));
        return realReaddirSync(...args);
      });

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-base-ignored-'));
      try {
        let verified = false;
        const parsed = await findingsAtMergeBase(
          ctx({
            cwd: repo,
            tmpDir,
            scope: { ...emptyScope, mergeBaseSha },
            config: cfg({ steps: { jscpd: { command: 'fake-jscpd' } } }),
            runCommand: async (command, cwd) => {
              expect(command).toBe('fake-jscpd');
              expect(fs.lstatSync(path.join(cwd, 'node_modules', 'root-dep')).isSymbolicLink()).toBe(true);
              expect(fs.realpathSync(path.join(cwd, 'node_modules', 'root-dep'))).toBe(
                fs.realpathSync(path.join(repo, 'node_modules', 'root-dep')),
              );
              expect(
                fs.lstatSync(path.join(cwd, 'packages', 'app', 'node_modules', 'app-dep')).isSymbolicLink(),
              ).toBe(true);
              expect(fs.existsSync(path.join(cwd, 'dist'))).toBe(true);
              expect(fs.existsSync(path.join(cwd, 'dist', 'node_modules'))).toBe(false);
              verified = true;
              return result({ exitCode: 0, stdout: '' });
            },
          }),
          'jscpd',
          'fake-jscpd',
          parseFakeTsv,
          relativizeFindingPaths,
        );
        expect(parsed).toEqual([]);
        expect(verified).toBe(true);
        expect(walkedDirs.some((dir) => dir === distReal || dir.startsWith(`${distReal}${path.sep}`))).toBe(false);
        expect(walkedDirs.some((dir) => dir === cacheReal || dir.startsWith(`${cacheReal}${path.sep}`))).toBe(false);
      } finally {
        spy.mockRestore();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});

describe('jscpdStep', () => {
  it('is a GATE ERROR when jscpd exits 0 with unparseable output', async () => {
    const step = await jscpdStep.run(
      ctx({
        config: cfg({ steps: { jscpd: { command: 'npx jscpd --reporters json' } } }),
        runCommand: async () => result({ exitCode: 0, stdout: 'jscpd finished' }),
      }),
    );
    expect(step.kind).toBe('error');
  });

  it('is red when jscpd reports duplicates even though it exits 0', async () => {
    const step = await jscpdStep.run(
      ctx({
        config: cfg({ steps: { jscpd: { command: 'npx jscpd --reporters json' } } }),
        runCommand: async () =>
          result({
            exitCode: 0,
            stdout: JSON.stringify({
              duplicates: [
                {
                  lines: 8,
                  firstFile: { name: 'src/a.ts', start: 1, end: 8 },
                  secondFile: { name: 'src/old.ts', start: 1, end: 8 },
                },
              ],
            }),
            stderr: NODE_STDERR_WARNING,
          }),
      }),
    );
    expect(step.kind).toBe('fail');
  });

  it('keeps a jscpd clone that overlaps added lines', async () => {
    const step = await jscpdStep.run(
      ctx({
        config: cfg({ steps: { jscpd: { command: 'npx jscpd --reporters json' } } }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: JSON.stringify({
              duplicates: [
                {
                  lines: 8,
                  firstFile: { name: 'src/a.ts', start: 1, end: 8 },
                  secondFile: { name: 'src/old.ts', start: 1, end: 8 },
                },
              ],
            }),
          }),
      }),
    );
    expect(step.kind).toBe('fail');
  });

  it('is a GATE ERROR when a clone path cannot be mapped to a repo file', async () => {
    const step = await jscpdStep.run(
      ctx({
        config: cfg({ steps: { jscpd: { command: 'npx jscpd --reporters json' } } }),
        runCommand: async () =>
          result({
            exitCode: 0,
            stdout: JSON.stringify({
              duplicates: [
                {
                  lines: 8,
                  firstFile: { name: '/elsewhere/src/a.ts', start: 1, end: 8 },
                  secondFile: { name: '/elsewhere/src/b.ts', start: 1, end: 8 },
                },
              ],
            }),
          }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.reason).toMatch(/cannot map finding to a file in the repo/);
    }
  });

  it('passes jscpd when clones are only in unchanged files', async () => {
    const step = await jscpdStep.run(
      ctx({
        config: cfg({ steps: { jscpd: { command: 'npx jscpd --reporters json' } } }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: JSON.stringify({
              duplicates: [
                {
                  lines: 8,
                  firstFile: { name: 'src/old.ts', start: 1, end: 8 },
                  secondFile: { name: 'src/legacy.ts', start: 1, end: 8 },
                },
              ],
            }),
          }),
      }),
    );
    expect(step.kind).toBe('pass');
  });
});

describe('lineChecksStep', () => {
  it('is enabled from config', () => {
    expect(lineChecksStep.isEnabled(cfg({ steps: { 'line-checks': true } }))).toBe(true);
  });

  it('is enabled when omitted so no-silencing still runs', () => {
    expect(lineChecksStep.isEnabled(cfg({ steps: { tests: { command: 't' } } }))).toBe(true);
  });

  it('is disabled only when enabled is false', () => {
    expect(
      lineChecksStep.isEnabled(cfg({ steps: { tests: { command: 't' }, 'line-checks': false } })),
    ).toBe(false);
  });

  it('flags a new secretlint-disable only when secrets is enabled', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-lines-secrets-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'));
      fs.writeFileSync(path.join(dir, 'src/a.ts'), "const token = 'leaked-value'; // secretlint-disable-line\n");
      const scope: DiffScope = {
        baseRef: 'main',
        mergeBaseSha: 'a',
        changedFiles: new Set(['src/a.ts']),
        addedLines: new Map([['src/a.ts', new Set([1])]]),
        renamedFrom: new Map(),
      };
      const secretsOn = await lineChecksStep.run(
        ctx({
          cwd: dir,
          config: cfg({ steps: { secrets: { command: 'secretlint --format json "**/*"' } } }),
          scope,
          runCommand: async () => result({ exitCode: 0 }),
        }),
      );
      expect(secretsOn.kind).toBe('fail');
      if (secretsOn.kind === 'fail') {
        expect(secretsOn.findings).toEqual([
          {
            step: 'line-checks',
            file: 'src/a.ts',
            line: 1,
            rule: 'no-silencing',
            message: 'secretlint-disable',
          },
        ]);
        const finding = secretsOn.findings[0];
        expect(finding).toBeDefined();
        if (finding !== undefined) {
          expect(formatFinding(finding)).toBe('src/a.ts:1 [no-silencing] secretlint-disable');
        }
      }
      const secretsOff = await lineChecksStep.run(
        ctx({
          cwd: dir,
          config: cfg({ steps: { tests: { command: 't' } } }),
          scope,
          runCommand: async () => result({ exitCode: 0 }),
        }),
      );
      expect(secretsOff.kind).toBe('pass');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is a GATE ERROR when a changed source file cannot be read', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-lines-step-'));
    try {
      const step = await lineChecksStep.run(
        ctx({
          cwd: dir,
          config: cfg({ steps: { 'line-checks': true } }),
          scope: {
            baseRef: 'main',
            mergeBaseSha: 'a',
            changedFiles: new Set(['src/missing.ts']),
            addedLines: new Map([['src/missing.ts', new Set([1])]]),
            renamedFrom: new Map(),
          },
          runCommand: async () => result({ exitCode: 0 }),
        }),
      );
      expect(step.kind).toBe('error');
      if (step.kind === 'error') {
        expect(step.reason).toMatch(/cannot read src\/missing\.ts/);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('crash classification across steps', () => {
  it('classifies eslint exit 134 with empty or non-JSON stdout as a crash GATE ERROR, not non-JSON output', async () => {
    for (const stdout of ['', 'partial { not json']) {
      const step = await eslintStep.run(
        ctx({
          config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
          runCommand: async () => result({ exitCode: 134, stdout }),
        }),
      );
      expect(step.kind).toBe('error');
      if (step.kind === 'error') {
        expect(step.reason).toBe('eslint crashed (exit 134 / SIGABRT); try --node-heap 8192');
        expect(step.reason).not.toContain('output is not JSON');
        expect(step.crash).toEqual({
          signal: null,
          exitCode: 134,
          heapMb: null,
          nodeVersion: process.version,
          repo: path.basename(STEP_FILES),
        });
      }
    }
  });

  it('classifies other JSON steps exiting 134 as crash GATE ERRORs instead of non-JSON output', async () => {
    const cases = [
      { step: knipStep, config: cfg({ steps: { knip: { command: 'npx knip --reporter json' } } }) },
      { step: jscpdStep, config: cfg({ steps: { jscpd: { command: 'npx jscpd --reporters json' } } }) },
      { step: secretsStep, config: cfg({ steps: { secrets: { command: 'npx secretlint --format json' } } }) },
      { step: architectureStep, config: cfg({ steps: { architecture: { command: 'npx depcruise --output-type json' } } }) },
    ] as const;

    for (const { step, config } of cases) {
      const res = await step.run(
        ctx({
          config,
          runCommand: async () => result({ exitCode: 134, stdout: '' }),
        }),
      );
      expect(res.kind).toBe('error');
      if (res.kind === 'error') {
        expect(res.reason).toBe(`${step.name} crashed (exit 134 / SIGABRT); try --node-heap 8192`);
        expect(res.reason).not.toContain('output is not JSON');
        expect(res.crash).toEqual({
          signal: null,
          exitCode: 134,
          heapMb: null,
          nodeVersion: process.version,
          repo: path.basename(STEP_FILES),
        });
      }
    }
  });

  it('does not treat exit 137 as a crash on JSON steps', async () => {
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
        runCommand: async () => result({ exitCode: 137, stdout: '' }),
      }),
    );
    expect(step.kind).toBe('error');
    if (step.kind === 'error') {
      expect(step.crash).toBeUndefined();
      expect(step.reason).toContain('eslint output is not JSON');
    }
  });

  it('does not false-positive when eslint JSON stdout contains OOM strings on exit 1', async () => {
    const step = await eslintStep.run(
      ctx({
        config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: JSON.stringify([
              {
                filePath: path.join(STEP_FILES, 'src/a.ts'),
                source: "const marker = 'JavaScript heap out of memory';\n",
                messages: [{ line: 1, ruleId: 'no-unused-vars', message: 'marker is unused', severity: 2 }],
              },
            ]),
          }),
      }),
    );
    expect(step.kind).toBe('fail');
  });

  it('attaches crash details with the repo folder name when a merge-base baseline rerun crashes', async () => {
    await withTempRepo(async (repo) => {
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
      commitAll(repo, 'base');
      git(repo, ['checkout', '-q', '-b', 'feat']);
      writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\nexport const b = 2;\n');
      commitAll(repo, 'feat');

      const base = resolveBaseRef(repo, 'main', undefined);
      expect(base.ok).toBe(true);
      if (!base.ok) return;
      const scope = loadDiffScope(repo, base.value);
      expect(scope.ok).toBe(true);
      if (!scope.ok) return;

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-base-crash-'));
      try {
        const res = await findingsAtMergeBase(
          ctx({
            cwd: repo,
            tmpDir,
            scope: scope.value,
            config: cfg({ steps: { eslint: { command: 'npx eslint -f json' } } }),
            nodeHeap: { kind: 'configured', mb: 8192, source: 'cli' },
            runCommand: async () =>
              result({ exitCode: 134, stdout: '', stderr: 'FATAL ERROR: Reached heap limit' }),
          }),
          'eslint',
          'npx eslint -f json',
          () => err('should not parse'),
          relativizeFindingPaths,
        );
        expect('kind' in res && res.kind === 'error').toBe(true);
        if ('kind' in res && res.kind === 'error') {
          expect(res.reason).toBe(
            'eslint baseline: eslint crashed (OOM, exit 134 / SIGABRT); node-heap was 8192 MB (from --node-heap)',
          );
          expect(res.crash).toEqual({
            signal: null,
            exitCode: 134,
            heapMb: 8192,
            nodeVersion: process.version,
            repo: path.basename(repo),
          });
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});

describe('customCheckStep', () => {
  it('GUARD: keeps built-in STEPS list and built-in step execution unchanged', async () => {
    expect(STEPS.map((step) => step.name)).toEqual([
      'typecheck',
      'tests',
      'eslint',
      'knip',
      'knip-production',
      'jscpd',
      'secrets',
      'architecture',
      'line-checks',
    ]);
    expect(STEPS.some((step) => step.name.startsWith('custom:'))).toBe(false);

    const passed = await typecheckStep.run(
      ctx({
        config: cfg({ steps: { typecheck: { command: 'npx tsc --noEmit' } } }),
        runCommand: async () => result({ exitCode: 0 }),
      }),
    );
    expect(passed).toEqual({ kind: 'pass', name: 'typecheck' });

    const missing = await typecheckStep.run(
      ctx({
        config: cfg({ steps: { typecheck: { command: 'npx tsc --noEmit' } } }),
        runCommand: async () => result({ exitCode: 127 }),
      }),
    );
    expect(missing).toEqual({
      kind: 'error',
      name: 'typecheck',
      reason: 'typecheck: command not found (exit 127); install the tool or fix steps.typecheck.command',
    });
  });

  it('CONTRACT: runs command at repo root with ctx.env, timeoutMs, and abortSignal, passes on exit 0, and skips when disabled', async () => {
    const check = {
      name: 'port-check',
      command: 'node scripts/check-ports.js',
      timeoutMs: 12_500,
      enabled: true,
    } as const;
    const step = customCheckStep(check);
    const config = cfg({ steps: { custom: [check] } });

    expect(step.name).toBe('custom:port-check');
    expect(step.scopeToDiff).toBe(false);
    expect(step.isEnabled(config)).toBe(true);

    const abortController = new AbortController();
    const env: NodeJS.ProcessEnv = { ...process.env, CUSTOM_MARKER: 'ok' };
    let seenCall:
      | {
          command: string;
          cwd: string;
          env: NodeJS.ProcessEnv;
          timeoutMs: number | undefined;
          signal: AbortSignal | undefined;
        }
      | undefined;

    const outcome = await step.run(
      ctx({
        cwd: STEP_FILES,
        env,
        config,
        abortSignal: abortController.signal,
        runCommand: async (command, cwd, passedEnv, options) => {
          seenCall = {
            command,
            cwd,
            env: passedEnv,
            timeoutMs: options?.timeoutMs,
            signal: options?.signal,
          };
          return result({ exitCode: 0, stdout: 'all good\n' });
        },
      }),
    );

    expect(outcome).toEqual({ kind: 'pass', name: 'custom:port-check' });
    expect(seenCall).toEqual({
      command: 'node scripts/check-ports.js',
      cwd: STEP_FILES,
      env,
      timeoutMs: 12_500,
      signal: abortController.signal,
    });

    const disabledCheck = {
      name: 'disabled-check',
      command: 'echo should-not-run',
      timeoutMs: 5_000,
      enabled: false,
    } as const;
    const disabledStep = customCheckStep(disabledCheck);
    const runSpy = vi.fn(async () => result({ exitCode: 0 }));
    expect(disabledStep.isEnabled(config)).toBe(false);
    const skipped = await disabledStep.run(ctx({ config, runCommand: runSpy }));
    expect(skipped).toEqual({ kind: 'skipped', name: 'custom:disabled-check', reason: 'disabled' });
    expect(runSpy).not.toHaveBeenCalled();
  });

  it('CONTRACT: returns RED with one custom finding for combined, stdout-only, stderr-only, and empty failures', async () => {
    const check = {
      name: 'ports',
      command: './check-ports.sh',
      timeoutMs: 30_000,
      enabled: true,
    } as const;
    const step = customCheckStep(check);
    const config = cfg({ steps: { custom: [check] } });

    const combined = await step.run(
      ctx({
        config,
        runCommand: async () => result({ exitCode: 2, stdout: 'checking listeners', stderr: 'port 4179 busy' }),
      }),
    );
    expect(combined.kind).toBe('fail');
    if (combined.kind === 'fail') {
      expect(combined.name).toBe('custom:ports');
      expect(combined.findings).toHaveLength(1);
      expect(combined.findings[0]?.step).toBe('custom');
      expect(combined.findings[0]?.rule).toBe('custom:ports');
      expect(combined.findings.map(formatFinding)).toEqual([
        '[custom:ports] exit 2: ./check-ports.sh\n  checking listeners\n  port 4179 busy',
      ]);
    }

    const stdoutOnly = await step.run(
      ctx({
        config,
        runCommand: async () => result({ exitCode: 1, stdout: 'stdout failure line\n', stderr: '' }),
      }),
    );
    expect(stdoutOnly.kind).toBe('fail');
    if (stdoutOnly.kind === 'fail') {
      expect(stdoutOnly.findings).toHaveLength(1);
      expect(stdoutOnly.findings.map(formatFinding)).toEqual([
        '[custom:ports] exit 1: ./check-ports.sh\n  stdout failure line',
      ]);
    }

    const stderrOnly = await step.run(
      ctx({
        config,
        runCommand: async () => result({ exitCode: 1, stdout: '', stderr: 'stderr failure line\n' }),
      }),
    );
    expect(stderrOnly.kind).toBe('fail');
    if (stderrOnly.kind === 'fail') {
      expect(stderrOnly.findings).toHaveLength(1);
      expect(stderrOnly.findings.map(formatFinding)).toEqual([
        '[custom:ports] exit 1: ./check-ports.sh\n  stderr failure line',
      ]);
    }

    const empty = await step.run(
      ctx({
        config,
        runCommand: async () => result({ exitCode: 1, stdout: '', stderr: '' }),
      }),
    );
    expect(empty.kind).toBe('fail');
    if (empty.kind === 'fail') {
      expect(empty.findings.map(formatFinding)).toEqual(['[custom:ports] exit 1: ./check-ports.sh\n  (no output)']);
    }

    const ansiBlank = await step.run(
      ctx({
        config,
        runCommand: async () => result({ exitCode: 1, stdout: '\u001b[31m   \u001b[0m\r\n\r\n', stderr: '' }),
      }),
    );
    expect(ansiBlank.kind).toBe('fail');
    if (ansiBlank.kind === 'fail') {
      expect(ansiBlank.findings.map(formatFinding)).toEqual([
        '[custom:ports] exit 1: ./check-ports.sh\n  (no output)',
      ]);
    }
  });

  it('CONTRACT: strips ANSI, normalizes CRLF, drops trailing blank lines, cuts lines at 400 chars, and trims to last 40 lines or 4000 chars', async () => {
    const check = {
      name: 'schema-sync',
      command: 'npm run check:schema',
      timeoutMs: 30_000,
      enabled: true,
    } as const;
    const step = customCheckStep(check);
    const config = cfg({ steps: { custom: [check] } });

    const ansiAndCrlf = await step.run(
      ctx({
        config,
        runCommand: async () =>
          result({
            exitCode: 1,
            stdout: '\u001b[31mERROR\u001b[0m: mismatch\r\n\r\n  details\r\n   \r\n\r\n',
          }),
      }),
    );
    expect(ansiAndCrlf.kind).toBe('fail');
    if (ansiAndCrlf.kind === 'fail') {
      expect(ansiAndCrlf.findings.map(formatFinding)).toEqual([
        '[custom:schema-sync] exit 1: npm run check:schema\n  ERROR: mismatch\n\n    details',
      ]);
    }

    const exact400 = 'x'.repeat(400);
    const long450 = `${'a'.repeat(397)}TAIL_SHOULD_BE_CUT${'b'.repeat(40)}`;
    const lineCut = await step.run(
      ctx({
        config,
        runCommand: async () => result({ exitCode: 1, stdout: `${exact400}\n${long450}\n` }),
      }),
    );
    expect(lineCut.kind).toBe('fail');
    if (lineCut.kind === 'fail') {
      const rendered = lineCut.findings.map(formatFinding)[0] ?? '';
      const renderedLines = rendered.split('\n');
      expect(renderedLines).toEqual([
        '[custom:schema-sync] exit 1: npm run check:schema',
        `  ${exact400}`,
        `  ${'a'.repeat(397)}...`,
      ]);
      expect(renderedLines[1]?.slice(2).length).toBe(400);
      expect(renderedLines[2]?.slice(2).length).toBe(400);
      expect(rendered).not.toContain('TAIL_SHOULD_BE_CUT');
      expect(rendered).not.toContain('(showing last');
    }

    const numberedLines = (count: number, render: (lineNumber: number) => string): string => {
      const out: string[] = [];
      for (let lineNumber = 1; lineNumber <= count; lineNumber += 1) {
        out.push(render(lineNumber));
      }
      return out.join('\n');
    };

    const fiftyLines = numberedLines(50, (lineNumber) => `line-${lineNumber}`);
    const trimmedByLines = await step.run(
      ctx({
        config,
        runCommand: async () => result({ exitCode: 1, stdout: `${fiftyLines}\n\n` }),
      }),
    );
    expect(trimmedByLines.kind).toBe('fail');
    if (trimmedByLines.kind === 'fail') {
      const rendered = trimmedByLines.findings.map(formatFinding)[0] ?? '';
      const renderedLines = rendered.split('\n');
      expect(renderedLines[0]).toBe('[custom:schema-sync] exit 1: npm run check:schema');
      expect(renderedLines[1]).toBe('  (showing last 40 of 50 lines)');
      expect(renderedLines).toHaveLength(42);
      expect(renderedLines[2]).toBe('  line-11');
      expect(renderedLines[41]).toBe('  line-50');
      expect(rendered).not.toContain('  line-10\n');
    }

    const exact40Lines = numberedLines(40, (lineNumber) => `row-${lineNumber}`);
    const notTrimmedAt40 = await step.run(
      ctx({
        config,
        runCommand: async () => result({ exitCode: 1, stdout: exact40Lines }),
      }),
    );
    expect(notTrimmedAt40.kind).toBe('fail');
    if (notTrimmedAt40.kind === 'fail') {
      const rendered = notTrimmedAt40.findings.map(formatFinding)[0] ?? '';
      expect(rendered).not.toContain('(showing last');
      expect(rendered.split('\n')).toHaveLength(41);
    }

    // 30 lines * 200 chars each = 6,029 chars (> 4,000), so char cap keeps 19 lines (19*200 + 18 = 3,818 <= 4,000).
    const thirtyWideLines = numberedLines(30, (lineNumber) => {
      const prefix = `L${String(lineNumber).padStart(2, '0')}:`;
      return `${prefix}${'z'.repeat(200 - prefix.length)}`;
    });
    const trimmedByChars = await step.run(
      ctx({
        config,
        runCommand: async () => result({ exitCode: 1, stdout: thirtyWideLines }),
      }),
    );
    expect(trimmedByChars.kind).toBe('fail');
    if (trimmedByChars.kind === 'fail') {
      const rendered = trimmedByChars.findings.map(formatFinding)[0] ?? '';
      const renderedLines = rendered.split('\n');
      expect(renderedLines[1]).toBe('  (showing last 19 of 30 lines)');
      expect(renderedLines).toHaveLength(21);
      expect(renderedLines[2]?.startsWith('  L12:')).toBe(true);
      expect(renderedLines[20]?.startsWith('  L30:')).toBe(true);
      const bodyChars = renderedLines
        .slice(2)
        .map((line) => line.slice(2))
        .join('\n').length;
      expect(bodyChars).toBeLessThanOrEqual(4_000);
    }

    // 50 wide lines: total is 50 (not 40) even when the 4,000-char cap trims to 19 lines.
    const fiftyWideLines = numberedLines(50, (lineNumber) => {
      const prefix = `W${String(lineNumber).padStart(2, '0')}:`;
      return `${prefix}${'w'.repeat(200 - prefix.length)}`;
    });
    const trimmedByBoth = await step.run(
      ctx({
        config,
        runCommand: async () => result({ exitCode: 1, stdout: fiftyWideLines }),
      }),
    );
    expect(trimmedByBoth.kind).toBe('fail');
    if (trimmedByBoth.kind === 'fail') {
      const rendered = trimmedByBoth.findings.map(formatFinding)[0] ?? '';
      expect(rendered.split('\n')[1]).toBe('  (showing last 19 of 50 lines)');
    }
  });

  it('CONTRACT: classifies timeout, abort, exit 127, exit 126, signal, and spawn error as GATE ERROR via classifyCommandFailure', async () => {
    const check = {
      name: 'ports',
      command: './check-ports.sh',
      timeoutMs: 12_000,
      enabled: true,
    } as const;
    const step = customCheckStep(check);
    const config = cfg({ steps: { custom: [check] } });

    const timedOut = await step.run(
      ctx({
        config,
        runCommand: async () => result({ exitCode: null, signal: 'SIGTERM', timedOut: true }),
      }),
    );
    expect(timedOut).toEqual({
      kind: 'error',
      name: 'custom:ports',
      reason: 'custom:ports timed out after 12000ms',
    });

    const abortController = new AbortController();
    abortController.abort('SIGINT');
    const aborted = await step.run(
      ctx({
        config,
        abortSignal: abortController.signal,
        runCommand: async () => result({ exitCode: null }),
      }),
    );
    expect(aborted).toEqual({
      kind: 'error',
      name: 'custom:ports',
      reason: 'heimdall interrupted (SIGINT)',
    });

    const missing = await step.run(
      ctx({
        config,
        runCommand: async () => result({ exitCode: 127, stderr: 'sh: ./check-ports.sh: command not found' }),
      }),
    );
    expect(missing).toEqual({
      kind: 'error',
      name: 'custom:ports',
      reason: 'custom:ports: command not found (exit 127); install the tool or fix steps.custom[ports].command',
    });

    const notExecutable = await step.run(
      ctx({
        config,
        runCommand: async () => result({ exitCode: 126, stderr: 'Permission denied' }),
      }),
    );
    expect(notExecutable).toEqual({
      kind: 'error',
      name: 'custom:ports',
      reason: 'command "./check-ports.sh" is not executable (exit 126)',
    });

    const signaled = await step.run(
      ctx({
        config,
        runCommand: async () => result({ exitCode: null, signal: 'SIGTERM' }),
      }),
    );
    expect(signaled).toEqual({
      kind: 'error',
      name: 'custom:ports',
      reason: 'command "./check-ports.sh" killed by signal SIGTERM',
    });

    const spawnErr = await step.run(
      ctx({
        config,
        runCommand: async () => result({ exitCode: null, spawnError: 'spawn /bin/sh ENOENT' }),
      }),
    );
    expect(spawnErr).toEqual({
      kind: 'error',
      name: 'custom:ports',
      reason: 'failed to start "./check-ports.sh": spawn /bin/sh ENOENT (missing cwd or shell)',
    });
  });

  it('CONTRACT: never excuses flakes and never runs a merge-base baseline comparison', async () => {
    const check = {
      name: 'ports',
      command: './check-ports.sh',
      timeoutMs: 30_000,
      enabled: true,
    } as const;
    const step = customCheckStep(check);
    const config = cfg({
      steps: { custom: [check] },
      flakes: ['src/a.test.ts > flaky test'],
    });
    const ensureSpy = vi.fn(async () => {
      throw new Error('merge-base should never be called for custom checks');
    });
    const runSpy = vi.fn(async () =>
      result({
        exitCode: 1,
        stdout: JSON.stringify({
          testResults: [
            {
              name: path.join(STEP_FILES, 'src/a.test.ts'),
              assertionResults: [{ fullName: 'flaky test', status: 'failed' }],
            },
          ],
        }),
      }),
    );

    const outcome = await step.run(
      ctx({
        config,
        runCommand: runSpy,
        mergeBase: {
          ensure: ensureSpy,
          dispose: () => undefined,
        },
      }),
    );

    expect(outcome.kind).toBe('fail');
    if (outcome.kind === 'fail') {
      expect(outcome.name).toBe('custom:ports');
      expect(outcome.findings).toHaveLength(1);
    }
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(ensureSpy).not.toHaveBeenCalled();
  });
});

