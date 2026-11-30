/**
 * Modular gate steps share this interface so later stories can add more.
 */
import fs from 'node:fs';
import path from 'node:path';
import { stripAnsi } from './ansi.js';
import {
  classifyCommandFailure,
  combinedOutput,
  commandFailureStep,
  type ClassifyCommandOptions,
  type RunCommandFn,
} from './command.js';
import {
  eslintMetricValue,
  filterFindingsToScope,
  findingKeyBuilder,
  findingsNotInBase,
  identityMessage,
  mapArchitectureRenameMessage,
  noMetric,
  partitionFindingsByScope,
  relativizeFindingPaths,
  stableEslintMessage,
} from './diff.js';
import { listIgnoredDirs, materializeCommit } from './git.js';
import { classifyFailedTests, parseTestRun, type TestFailure } from './flakes.js';
import { extractJson } from './json.js';
import { runLineChecks } from './line-checks.js';
import {
  parseArchitectureOutput,
  parseEslintOutput,
  parseJscpdOutput,
  parseKnipOutput,
  parseSecretsOutput,
  parseTypecheckOutput,
  type EslintParsed,
} from './parsers.js';
import {
  DEFAULT_STEP_TIMEOUT_MS,
  err,
  errorMessage,
  isRecord,
  ok,
  type CommandResult,
  type CommandStepName,
  type CustomCheckConfig,
  type CustomStepName,
  type DiffScope,
  type Finding,
  type GateConfig,
  type NodeHeap,
  type Result,
  type StepName,
  type StepResult,
} from './types.js';

type MergeBaseCopy = {
  readonly dir: string;
  readonly linkedNodeModules: boolean;
};

type MergeBaseOutcome =
  | { readonly ok: true; readonly value: MergeBaseCopy }
  | { readonly ok: false; readonly stage: 'materialize' | 'share-node-modules'; readonly error: string };

type MergeBaseSessionOptions = {
  readonly cwd: string;
  readonly mergeBaseSha: string;
  readonly tmpDir: string;
  readonly abortSignal?: AbortSignal;
  readonly onNotes?: (notes: readonly string[]) => void;
};

/**
 * Lazy, memoized merge-base checkout shared across baseline steps in one run.
 * Owned by runner.ts, which disposes it in its finally block.
 */
type MergeBaseSession = {
  ensure(timeoutMs: number): Promise<MergeBaseOutcome>;
  dispose(): void;
};

export type StepContext = {
  readonly cwd: string;
  readonly tmpDir: string;
  readonly config: GateConfig;
  readonly scope: DiffScope;
  readonly runCommand: RunCommandFn;
  readonly env: NodeJS.ProcessEnv;
  readonly mergeBase: MergeBaseSession;
  readonly abortSignal?: AbortSignal;
  readonly nodeHeap?: NodeHeap;
};

export type GateStep = {
  readonly name: StepName | CustomStepName;
  readonly scopeToDiff: boolean;
  isEnabled(config: GateConfig): boolean;
  run(ctx: StepContext): Promise<StepResult>;
};

function commandFor(config: GateConfig, name: Exclude<StepName, 'line-checks'>): string | undefined {
  const step = config.steps[name];
  if (!step || !step.enabled) {
    return undefined;
  }
  return step.command;
}

function stepTimeoutMs(config: GateConfig, name: Exclude<StepName, 'line-checks'>): number {
  return config.steps[name]?.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
}

function runCommandOptions(ctx: StepContext, timeoutMs: number): { timeoutMs: number; signal?: AbortSignal } {
  if (ctx.abortSignal !== undefined) {
    return { timeoutMs, signal: ctx.abortSignal };
  }
  return { timeoutMs };
}

function classifyOptions(ctx: StepContext): ClassifyCommandOptions {
  return {
    cwd: ctx.cwd,
    ...(ctx.nodeHeap !== undefined ? { nodeHeap: ctx.nodeHeap } : {}),
    ...(ctx.abortSignal !== undefined ? { abortSignal: ctx.abortSignal } : {}),
  };
}

async function runStepCommand(
  ctx: StepContext,
  name: StepName | CustomStepName,
  command: string,
  timeoutMs: number,
  commandKey?: string,
): Promise<{ command: string; result: CommandResult } | StepResult> {
  const result = await ctx.runCommand(command, ctx.cwd, ctx.env, runCommandOptions(ctx, timeoutMs));
  const options: ClassifyCommandOptions = {
    ...classifyOptions(ctx),
    ...(commandKey !== undefined ? { commandKey } : {}),
  };
  const failure = classifyCommandFailure(name, command, result, timeoutMs, options);
  if (failure) {
    return commandFailureStep(name, failure);
  }
  return { command, result };
}

async function runConfigured(
  ctx: StepContext,
  name: Exclude<StepName, 'line-checks'>,
): Promise<{ command: string; result: CommandResult } | StepResult> {
  const command = commandFor(ctx.config, name);
  if (!command) {
    return { kind: 'skipped', name, reason: 'disabled' };
  }
  return runStepCommand(ctx, name, command, stepTimeoutMs(ctx.config, name));
}

type ParseFailureFn = (error: string, result: CommandResult) => string;

/**
 * Parse a tool's findings. Stderr (Node deprecation lines, `[DEP0040]`) is
 * attached to GATE ERROR messages by default, never to the parse. Unparseable
 * output is always GATE ERROR, including when the tool exits 0. Pass
 * `parseFailure` to choose the GATE ERROR text (for example to omit stderr).
 */
function parseOrError<T>(
  name: StepName,
  parsed: Result<T>,
  result: CommandResult,
  parseFailure: ParseFailureFn = parseFailureWithStderr,
): T | StepResult {
  if (!parsed.ok) {
    return { kind: 'error', name, reason: parseFailure(parsed.error, result) };
  }
  return parsed.value;
}

const STEP_RESULT_KINDS = new Set(['pass', 'fail', 'error', 'skipped']);

function isStepResult(value: unknown): value is StepResult {
  return (
    isRecord(value) &&
    typeof value.kind === 'string' &&
    STEP_RESULT_KINDS.has(value.kind) &&
    typeof value.name === 'string'
  );
}

const ERROR_SNIPPET_LENGTH = 400;

function tailSnippet(text: string, maxLength = ERROR_SNIPPET_LENGTH): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLength) {
    return trimmed;
  }
  return `...${trimmed.slice(-maxLength)}`;
}

function parseFailureWithStderr(error: string, result: CommandResult): string {
  const stderr = tailSnippet(result.stderr);
  return stderr ? `${error} (stderr: ${stderr})` : error;
}

function jsonStdout(result: CommandResult, reportFile: string | undefined): string {
  if (extractJson(result.stdout).ok) {
    return result.stdout;
  }
  if (reportFile !== undefined && fs.existsSync(reportFile)) {
    return fs.readFileSync(reportFile, 'utf8');
  }
  return result.stdout;
}

function scopedOrPass(step: GateStep, findings: readonly Finding[], ctx: StepContext): StepResult {
  if (!step.scopeToDiff) {
    if (findings.length === 0) {
      return { kind: 'pass', name: step.name };
    }
    return { kind: 'fail', name: step.name, findings: [...findings] };
  }
  const kept = filterFindingsToScope(findings, ctx.scope, ctx.cwd);
  if (!kept.ok) {
    return { kind: 'error', name: step.name, reason: kept.error };
  }
  if (kept.value.length === 0) {
    return { kind: 'pass', name: step.name };
  }
  return { kind: 'fail', name: step.name, findings: kept.value };
}

function toolFailedWithoutFindings(
  name: StepName,
  command: string,
  result: CommandResult,
): StepResult {
  const snippet = tailSnippet(combinedOutput(result));
  return {
    kind: 'error',
    name,
    reason: `${name} command ${JSON.stringify(command)} exited ${result.exitCode ?? 'null'} without parseable findings${
      snippet ? `: ${snippet}` : ''
    }`,
  };
}

/**
 * Run a configured command and parse findings. Callers decide how to read
 * stdout (knip uses stdout; jscpd may fall back to a report file) and how
 * to format a parse failure.
 */
async function runAndParseFindings(
  ctx: StepContext,
  name: CommandStepName,
  parse: (output: string) => Result<Finding[]>,
  options: {
    readonly stdoutOf?: (result: CommandResult) => string;
    readonly parseFailure?: ParseFailureFn;
  } = {},
): Promise<{ command: string; result: CommandResult; findings: Finding[] } | StepResult> {
  const stdoutOf = options.stdoutOf ?? ((result: CommandResult) => result.stdout);
  const ran = await runConfigured(ctx, name);
  if (!('result' in ran)) {
    return ran;
  }
  const parsed = parseOrError(name, parse(stdoutOf(ran.result)), ran.result, options.parseFailure);
  if (!Array.isArray(parsed)) {
    return parsed;
  }
  return { command: ran.command, result: ran.result, findings: parsed };
}

function jsonToolStep(
  name: Extract<CommandStepName, 'jscpd'>,
  parse: (output: string) => Result<Finding[]>,
  reportFileName?: string,
): GateStep {
  const step: GateStep = {
    name,
    scopeToDiff: true,
    isEnabled: (config) => config.steps[name]?.enabled === true,
    async run(ctx) {
      const reportFile = reportFileName === undefined ? undefined : path.join(ctx.tmpDir, reportFileName);
      const ran = await runAndParseFindings(ctx, name, parse, {
        stdoutOf: (result) => jsonStdout(result, reportFile),
      });
      if (!('command' in ran)) {
        return ran;
      }
      const scoped = scopedOrPass(step, ran.findings, ctx);
      if (scoped.kind !== 'pass') {
        return scoped;
      }
      if (ran.result.exitCode === 0 || ran.findings.length > 0) {
        return { kind: 'pass', name };
      }
      return toolFailedWithoutFindings(name, ran.command, ran.result);
    },
  };
  return step;
}

export const typecheckStep: GateStep = {
  name: 'typecheck',
  scopeToDiff: false,
  isEnabled(config) {
    return config.steps.typecheck?.enabled === true;
  },
  async run(ctx) {
    const ran = await runConfigured(ctx, 'typecheck');
    if (!('result' in ran)) {
      return ran;
    }
    const parsed = parseOrError('typecheck', parseTypecheckOutput(combinedOutput(ran.result)), ran.result);
    if (!Array.isArray(parsed)) {
      return parsed;
    }
    if (parsed.length > 0) {
      return scopedOrPass(typecheckStep, parsed, ctx);
    }
    if (ran.result.exitCode === 0) {
      return { kind: 'pass', name: 'typecheck' };
    }
    return toolFailedWithoutFindings('typecheck', ran.command, ran.result);
  },
};

const COVERAGE_FAILURE_PATTERNS: readonly RegExp[] = [
  /\bcoverage\s+for\s+[^\n]*?\bdoes\s+not\s+meet\b/i,
  /\bdoes\s+not\s+meet\b[^\n]*?\bthreshold\b/i,
  /\bcoverage\s+threshold\b[^\n]*?\bnot\s+met\b/i,
  /\buncovered\s+count\s+for\b[^\n]*?\bexceeds\b[^\n]*?\bthreshold\b/i,
];

function unquotedChainOperator(command: string): ';' | '||' | 'newline' | undefined {
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = undefined;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = undefined;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      i += command[i + 1] === '\r' && command[i + 2] === '\n' ? 2 : 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ';') {
      return ';';
    }
    if (ch === '|' && command[i + 1] === '|') {
      return '||';
    }
    if (ch === '\n' || (ch === '\r' && command[i + 1] === '\n')) {
      const nextIndex = ch === '\r' ? i + 2 : i + 1;
      // A newline right after `&&` or `|` (ignoring trailing whitespace) continues the
      // same command line; `||` was already reported above.
      const before = command.slice(0, i).trimEnd();
      if (before.endsWith('&&') || before.endsWith('|')) {
        i = nextIndex - 1;
        continue;
      }
      return /\S/.test(command.slice(nextIndex)) ? 'newline' : undefined;
    }
  }
  return undefined;
}

/**
 * Flakes may excuse a run only when the runner exited 1 cleanly with no
 * coverage-threshold failure and no unquoted `;`, `||`, or newline command
 * chain that could fail independently of the parsed test failure.
 */
function flakeExcusalBlocker(command: string, result: CommandResult, output: string): string | undefined {
  if (result.signal !== null) {
    return `flakes not excused: test runner terminated by signal ${result.signal}`;
  }
  if (result.exitCode !== 1) {
    return `flakes not excused: test runner exited ${result.exitCode ?? 'null'} (expected 1)`;
  }
  const cleanOutput = stripAnsi(output);
  if (COVERAGE_FAILURE_PATTERNS.some((pattern) => pattern.test(cleanOutput))) {
    return 'flakes not excused: output reported a coverage threshold failure';
  }
  const chainOp = unquotedChainOperator(command);
  if (chainOp !== undefined) {
    return `flakes not excused: tests command chains with "${chainOp}" outside quotes`;
  }
  return undefined;
}

function testFailureFinding(test: TestFailure): Finding {
  return {
    step: 'tests',
    file: test.file || 'tests',
    line: 0,
    rule: 'tests',
    message: test.name,
  };
}

export const testsStep: GateStep = {
  name: 'tests',
  scopeToDiff: false,
  isEnabled(config) {
    return config.steps.tests?.enabled === true;
  },
  async run(ctx) {
    const ran = await runConfigured(ctx, 'tests');
    if (!('result' in ran)) {
      return ran;
    }
    if (ran.result.exitCode === 0) {
      return { kind: 'pass', name: 'tests' };
    }
    const combined = combinedOutput(ran.result);
    const failures = parseTestRun(ran.result.stdout, combined);
    if (!failures || failures.length === 0) {
      const snippet = tailSnippet(combined);
      return {
        kind: 'error',
        name: 'tests',
        reason: `test runner exited ${ran.result.exitCode ?? 'null'} with no parseable failed tests${
          snippet ? `: ${snippet}` : ''
        }`,
      };
    }
    const classified = classifyFailedTests(failures, ctx.config.flakes);
    if (classified.unknown.length === 0) {
      const blocker = flakeExcusalBlocker(ran.command, ran.result, combined);
      if (blocker !== undefined) {
        return {
          kind: 'fail',
          name: 'tests',
          findings: [
            ...failures.map(testFailureFinding),
            { step: 'tests', file: 'tests', line: 0, rule: 'tests', message: blocker },
          ],
        };
      }
      if (classified.matched.length === 0) {
        return { kind: 'pass', name: 'tests' };
      }
      return {
        kind: 'pass',
        name: 'tests',
        excused: classified.matched.map((test) => `${test.file} > ${test.name}`),
      };
    }
    return {
      kind: 'fail',
      name: 'tests',
      findings: classified.unknown.map(testFailureFinding),
    };
  },
};

function relativizeEslintParsed(parsed: EslintParsed, baseRoot: string): EslintParsed {
  return {
    errors: relativizeFindingPaths(parsed.errors, baseRoot),
    warnings: relativizeFindingPaths(parsed.warnings, baseRoot),
  };
}

function eslintMatchKey(ctx: StepContext): (finding: Finding) => string {
  return findingKeyBuilder(ctx.scope, ctx.cwd, stableEslintMessage);
}

/**
 * Added-line hits always count. Findings on untouched lines count only when
 * they are new versus the merge-base. Skips that second run when every
 * finding is already on an added line.
 */
async function inScopeOrNewVersusBase(
  ctx: StepContext,
  command: string,
  parsed: EslintParsed,
): Promise<{ errors: Finding[]; warnings: Finding[] } | StepResult> {
  const errors = partitionFindingsByScope(parsed.errors, ctx.scope, ctx.cwd);
  if (!errors.ok) {
    return { kind: 'error', name: 'eslint', reason: errors.error };
  }
  const includeWarnings = ctx.config.steps.eslint?.maxWarnings !== undefined;
  let warningIn: readonly Finding[] = [];
  let warningOut: readonly Finding[] = [];
  if (includeWarnings) {
    const warnings = partitionFindingsByScope(parsed.warnings, ctx.scope, ctx.cwd);
    if (!warnings.ok) {
      return { kind: 'error', name: 'eslint', reason: warnings.error };
    }
    warningIn = warnings.value.inScope;
    warningOut = warnings.value.outOfScope;
  }
  if (errors.value.outOfScope.length === 0 && warningOut.length === 0) {
    return { errors: [...errors.value.inScope], warnings: [...warningIn] };
  }

  const base = await findingsAtMergeBase(ctx, 'eslint', command, parseEslintOutput, relativizeEslintParsed);
  if (isStepResult(base)) {
    return base;
  }
  const keyOf = eslintMatchKey(ctx);
  return {
    errors: [
      ...errors.value.inScope,
      ...findingsNotInBase(errors.value.outOfScope, base.errors, keyOf, eslintMetricValue),
    ],
    warnings: [...warningIn, ...findingsNotInBase(warningOut, base.warnings, keyOf, eslintMetricValue)],
  };
}

/**
 * Errors (severity 2+) fail the step when they are on an added line or new
 * versus the merge-base. Warnings (severity 1) are ignored unless
 * `maxWarnings` is set; then the same added-line-or-new rule applies, and
 * more than that cap is RED.
 */
export const eslintStep: GateStep = {
  name: 'eslint',
  scopeToDiff: true,
  isEnabled(config) {
    return config.steps.eslint?.enabled === true;
  },
  async run(ctx) {
    const ran = await runConfigured(ctx, 'eslint');
    if (!('result' in ran)) {
      return ran;
    }
    const parsed = parseOrError('eslint', parseEslintOutput(jsonStdout(ran.result, undefined)), ran.result);
    if (isStepResult(parsed)) {
      return parsed;
    }
    const scoped = await inScopeOrNewVersusBase(ctx, ran.command, parsed);
    if (isStepResult(scoped)) {
      return scoped;
    }
    const findings: Finding[] = [...scoped.errors];
    const maxWarnings = ctx.config.steps.eslint?.maxWarnings;
    if (maxWarnings !== undefined && scoped.warnings.length > maxWarnings) {
      findings.push(...scoped.warnings);
    }
    if (findings.length > 0) {
      return { kind: 'fail', name: 'eslint', findings };
    }
    const parsedAnything =
      parsed.errors.length > 0 || (maxWarnings !== undefined && parsed.warnings.length > 0);
    if (ran.result.exitCode === 0 || parsedAnything) {
      return { kind: 'pass', name: 'eslint' };
    }
    return toolFailedWithoutFindings('eslint', ran.command, ran.result);
  },
};

/**
 * Whole-project JSON tools that fail only on findings new versus the merge-base.
 * Skip the baseline run when the branch result is empty (knip, knip-production, architecture).
 */
function newVsBaseCommandStep(
  name: CommandStepName,
  parse: (output: string) => Result<Finding[]>,
  messageOf: (message: string, renamedFrom: ReadonlyMap<string, string>) => string,
  metricOf: (finding: Finding) => number | undefined,
): GateStep {
  return {
    name,
    scopeToDiff: false,
    isEnabled: (config) => config.steps[name]?.enabled === true,
    async run(ctx) {
      const ran = await runAndParseFindings(ctx, name, parse);
      if (!('command' in ran)) {
        return ran;
      }
      if (ran.findings.length === 0) {
        if (ran.result.exitCode === 0) {
          return { kind: 'pass', name };
        }
        return toolFailedWithoutFindings(name, ran.command, ran.result);
      }

      const baseFindings = await findingsAtMergeBase(ctx, name, ran.command, parse, relativizeFindingPaths);
      if (isStepResult(baseFindings)) {
        return baseFindings;
      }
      const currentFindings = new Set(ran.findings);
      const keyOf = findingKeyBuilder(ctx.scope, ctx.cwd, (message, finding) =>
        currentFindings.has(finding) ? messageOf(message, ctx.scope.renamedFrom) : message,
      );
      const findings = findingsNotInBase(ran.findings, baseFindings, keyOf, metricOf);
      if (findings.length === 0) {
        return { kind: 'pass', name };
      }
      return { kind: 'fail', name, findings };
    },
  };
}

export const knipStep: GateStep = newVsBaseCommandStep('knip', parseKnipOutput, identityMessage, noMetric);

const knipProductionStep: GateStep = newVsBaseCommandStep(
  'knip-production',
  (output) => parseKnipOutput(output, 'knip-production'),
  identityMessage,
  noMetric,
);

/**
 * Create the per-run shared merge-base copy handle under `tmpDir/merge-base`.
 * Materialization and `node_modules` sharing run lazily on first `ensure()`
 * call and are memoized (success or failure) for every subsequent step.
 * `runner.ts` owns the copy and calls `dispose()` in its `finally` block.
 */
export function createMergeBaseSession(options: MergeBaseSessionOptions): MergeBaseSession {
  const dest = path.join(options.tmpDir, 'merge-base');
  // Steps run sequentially in runner.ts, so a cached outcome needs no locking.
  let cached: MergeBaseOutcome | undefined;

  return {
    async ensure(timeoutMs: number): Promise<MergeBaseOutcome> {
      if (cached !== undefined) {
        return cached;
      }
      const materialized = await materializeCommit(options.cwd, options.mergeBaseSha, dest, {
        timeoutMs,
        ...(options.abortSignal !== undefined ? { abortSignal: options.abortSignal } : {}),
      });
      if (!materialized.ok) {
        fs.rmSync(dest, { recursive: true, force: true });
        cached = { ok: false, stage: 'materialize', error: materialized.error };
        return cached;
      }
      if (materialized.value.notes.length > 0) {
        options.onNotes?.(materialized.value.notes);
      }
      const linked = shareNodeModules(options.cwd, dest);
      if (!linked.ok) {
        fs.rmSync(dest, { recursive: true, force: true });
        cached = { ok: false, stage: 'share-node-modules', error: linked.error };
        return cached;
      }
      cached = { ok: true, value: { dir: dest, linkedNodeModules: linked.value } };
      return cached;
    },
    dispose(): void {
      fs.rmSync(dest, { recursive: true, force: true });
    },
  };
}

/**
 * Run `command` inside the run's shared merge-base copy (`ctx.mergeBase`) and
 * parse findings. The copy is owned by `runner.ts` and removed in its `finally`
 * block; individual steps never delete it.
 *
 * Step-agnostic on purpose: knip, knip-production, architecture, and eslint
 * pass their name and parser. Pair with findingsNotInBase to keep only findings
 * that are new versus base. `mapParsed` rewrites absolute tool paths against
 * the shared `baseRoot` before returning.
 */
export async function findingsAtMergeBase<T>(
  ctx: StepContext,
  stepName: CommandStepName,
  command: string,
  parse: (output: string) => Result<T>,
  mapParsed: (value: T, baseRoot: string) => T,
): Promise<T | StepResult> {
  const timeoutMs = stepTimeoutMs(ctx.config, stepName);
  const base = await ctx.mergeBase.ensure(timeoutMs);
  if (!base.ok) {
    if (base.stage === 'materialize') {
      return {
        kind: 'error',
        name: stepName,
        reason: `cannot compute ${stepName} baseline at ${ctx.scope.mergeBaseSha}: ${base.error}`,
      };
    }
    return { kind: 'error', name: stepName, reason: base.error };
  }
  const baseEnv = baselineEnv(ctx.env, base.value.linkedNodeModules);
  const baseRan = await ctx.runCommand(command, base.value.dir, baseEnv, runCommandOptions(ctx, timeoutMs));
  const failure = classifyCommandFailure(stepName, command, baseRan, timeoutMs, classifyOptions(ctx));
  if (failure) {
    return commandFailureStep(stepName, failure, `${stepName} baseline`);
  }
  const parsed = parseOrError(stepName, parse(baseRan.stdout), baseRan);
  if (isStepResult(parsed)) {
    if (parsed.kind === 'error') {
      return { kind: 'error', name: stepName, reason: `${stepName} baseline: ${parsed.reason}` };
    }
    return parsed;
  }
  return mapParsed(parsed, base.value.dir);
}

const PNPM_VERIFY_DEPS_ENV = 'pnpm_config_verify_deps_before_run';

/**
 * Keep pnpm 11/12 from running its pre-command dependency check/install inside
 * a baseline copy whose node_modules entries symlink into the live install.
 */
function baselineEnv(env: NodeJS.ProcessEnv, linkedNodeModules: boolean): NodeJS.ProcessEnv {
  if (!linkedNodeModules || env[PNPM_VERIFY_DEPS_ENV] !== undefined) {
    return env;
  }
  return { ...env, [PNPM_VERIFY_DEPS_ENV]: 'false' };
}

function isDirectoryLike(entry: fs.Dirent, full: string): boolean {
  if (entry.isDirectory()) {
    return true;
  }
  if (!entry.isSymbolicLink()) {
    return false;
  }
  try {
    return fs.statSync(full).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Every node_modules in the live checkout, including workspace packages.
 * Contents of node_modules, .git, and git-ignored directories are not walked,
 * except that an ignored directory literally named `node_modules` is recorded.
 */
function checkoutNodeModulesDirs(fromRepo: string, ignoredDirs: ReadonlySet<string>): string[] {
  const found: string[] = [];
  const walk = (dir: string, relPrefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git') {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.name === 'node_modules') {
        if (isDirectoryLike(entry, full)) {
          found.push(full);
        }
        continue;
      }
      if (entry.isDirectory()) {
        const rel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`;
        if (ignoredDirs.has(rel)) {
          continue;
        }
        walk(full, rel);
      }
    }
  };
  walk(fromRepo, '');
  return found;
}

function realpathOrResolve(abs: string): string {
  try {
    return fs.realpathSync(abs);
  } catch {
    return path.resolve(abs);
  }
}

/** Relative path from `parent` to `target` when `target` is inside `parent` (including `parent` itself). */
function pathInside(parent: string, target: string): string | undefined {
  const rel = path.relative(parent, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return undefined;
  }
  return rel;
}

function shareNodeModulesError(cause: unknown): Result<never> {
  return err(`cannot share node_modules with the baseline copy: ${errorMessage(cause)}`);
}

/**
 * Repo-relative source of a workspace package: the entry's real path is inside
 * the live checkout but not under a node_modules directory. Third-party
 * installs resolve inside node_modules (or outside the repo) and return
 * undefined so they can be shared as-is.
 */
function workspaceSourceRel(fromRoot: string, entryPath: string): string | undefined {
  let real: string;
  try {
    real = fs.realpathSync(entryPath);
  } catch {
    return undefined;
  }
  const rel = pathInside(fromRoot, real);
  if (rel === undefined || rel.split(path.sep).includes('node_modules')) {
    return undefined;
  }
  return rel;
}

/**
 * Overlay each live node_modules onto the materialized copy. Third-party
 * entries stay symlinks into the live install (not copied). Workspace
 * packages whose real target is inside the live checkout are retargeted at
 * the matching path in `dest`, so tools in the copy see merge-base source.
 * Live node_modules is never written. Returns true when at least one
 * node_modules directory was linked into `dest`.
 */
function shareNodeModules(fromRepo: string, dest: string): Result<boolean> {
  const fromRoot = realpathOrResolve(fromRepo);
  const destRoot = realpathOrResolve(dest);

  const populate = (srcDir: string, destDir: string): Result<void> => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(srcDir, { withFileTypes: true });
      fs.mkdirSync(destDir, { recursive: true });
    } catch (cause) {
      return shareNodeModulesError(cause);
    }
    for (const entry of entries) {
      const srcEntry = path.join(srcDir, entry.name);
      const destEntry = path.join(destDir, entry.name);
      if (fs.existsSync(destEntry)) {
        continue;
      }
      const workspaceRel = workspaceSourceRel(fromRoot, srcEntry);
      if (workspaceRel !== undefined) {
        const destTarget = path.join(destRoot, workspaceRel);
        if (!fs.existsSync(destTarget)) {
          continue;
        }
        try {
          fs.symlinkSync(destTarget, destEntry);
        } catch (cause) {
          return shareNodeModulesError(cause);
        }
        continue;
      }
      if (entry.name.startsWith('@') && isDirectoryLike(entry, srcEntry)) {
        const nested = populate(srcEntry, destEntry);
        if (!nested.ok) {
          return nested;
        }
        continue;
      }
      try {
        fs.symlinkSync(srcEntry, destEntry);
      } catch (cause) {
        return shareNodeModulesError(cause);
      }
    }
    return ok(undefined);
  };

  const ignored = listIgnoredDirs(fromRoot);
  if (!ignored.ok) {
    return shareNodeModulesError(ignored.error);
  }
  let linked = false;
  for (const src of checkoutNodeModulesDirs(fromRoot, ignored.value)) {
    const rel = pathInside(fromRoot, src);
    if (rel === undefined) {
      continue;
    }
    const destNm = path.join(destRoot, rel);
    if (fs.existsSync(destNm)) {
      continue;
    }
    if (!fs.existsSync(path.dirname(destNm))) {
      continue;
    }
    const populated = populate(src, destNm);
    if (!populated.ok) {
      return populated;
    }
    linked = true;
  }
  return ok(linked);
}

export const jscpdStep: GateStep = jsonToolStep('jscpd', parseJscpdOutput, 'jscpd-report.json');

/**
 * dependency-cruiser JSON (`--output-type json`, 18.x). Fails only on
 * error-severity violations that are new versus the merge-base. Off unless a
 * repo enables it with a command — no default command, rules file, or tool
 * path. Skip the baseline run when the branch has no error violations.
 */
export const architectureStep: GateStep = newVsBaseCommandStep(
  'architecture',
  parseArchitectureOutput,
  mapArchitectureRenameMessage,
  noMetric,
);

/** Parser message plus exit code; never tool stdout or stderr. */
function secretsParseFailure(error: string, result: CommandResult): string {
  return `${error} (exit ${result.exitCode ?? 'null'})`;
}

/**
 * secretlint JSON, scoped to added lines the same way eslint is. Findings
 * carry rule id, file, and line only — never secretlint's message text.
 */
export const secretsStep: GateStep = {
  name: 'secrets',
  scopeToDiff: true,
  isEnabled(config) {
    return config.steps.secrets?.enabled === true;
  },
  async run(ctx) {
    const ran = await runAndParseFindings(ctx, 'secrets', parseSecretsOutput, {
      parseFailure: secretsParseFailure,
    });
    if (!('command' in ran)) {
      return ran;
    }
    const scoped = scopedOrPass(secretsStep, ran.findings, ctx);
    if (scoped.kind !== 'pass') {
      return scoped;
    }
    if (ran.result.exitCode === 0 || ran.findings.length > 0) {
      return { kind: 'pass', name: 'secrets' };
    }
    // Do not attach stdout/stderr: they may contain secretlint message text or matched secrets.
    return {
      kind: 'error',
      name: 'secrets',
      reason: `secrets command ${JSON.stringify(ran.command)} exited ${ran.result.exitCode ?? 'null'} without parseable findings`,
    };
  },
};

export const lineChecksStep: GateStep = {
  name: 'line-checks',
  scopeToDiff: true,
  isEnabled(config) {
    // Omitted means no-silencing, test-import, and test-env still run; `"enabled": false` turns the step off.
    return config.steps['line-checks']?.enabled !== false;
  },
  async run(ctx) {
    try {
      const lineChecks = ctx.config.steps['line-checks'];
      const findings = runLineChecks(ctx.cwd, ctx.scope, {
        extras: lineChecks?.enabled === true,
        allowSilencing: lineChecks?.allowSilencing ?? [],
        allowTestImports: lineChecks?.allowTestImports ?? [],
        testEnvNames: lineChecks?.testEnvNames ?? [],
        testGlobs: ctx.config.testGlobs,
        secrets: ctx.config.steps.secrets?.enabled === true,
        commentPatterns: lineChecks?.commentPatterns ?? [],
      });
      if (!findings.ok) {
        return { kind: 'error', name: 'line-checks', reason: findings.error };
      }
      return scopedOrPass(lineChecksStep, findings.value, ctx);
    } catch (cause) {
      return { kind: 'error', name: 'line-checks', reason: `line-checks crashed: ${errorMessage(cause)}` };
    }
  },
};

const CUSTOM_OUTPUT_MAX_LINES = 40;
const CUSTOM_OUTPUT_MAX_CHARS = 4_000;
const CUSTOM_OUTPUT_MAX_LINE_CHARS = 400;

function truncateCustomLine(line: string): string {
  if (line.length <= CUSTOM_OUTPUT_MAX_LINE_CHARS) {
    return line;
  }
  return `${line.slice(0, CUSTOM_OUTPUT_MAX_LINE_CHARS - 3)}...`;
}

function formatCustomOutputTail(result: CommandResult): string {
  const cleaned = stripAnsi(combinedOutput(result)).replace(/\r\n?/g, '\n');
  const lines = cleaned.split('\n');
  while (lines.length > 0 && (lines[lines.length - 1]?.trim() ?? '') === '') {
    lines.pop();
  }
  if (lines.length === 0) {
    return '(no output)';
  }
  const totalLines = lines.length;
  const recent = lines.slice(-CUSTOM_OUTPUT_MAX_LINES).map(truncateCustomLine);
  const keptReversed: string[] = [];
  let charCount = 0;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const line = recent[i];
    if (line === undefined) {
      continue;
    }
    const added = keptReversed.length === 0 ? line.length : line.length + 1;
    if (charCount + added > CUSTOM_OUTPUT_MAX_CHARS) {
      break;
    }
    keptReversed.push(line);
    charCount += added;
  }
  const kept = keptReversed.reverse();
  if (kept.length < totalLines) {
    return `(showing last ${kept.length} of ${totalLines} lines)\n${kept.join('\n')}`;
  }
  return kept.join('\n');
}

/**
 * Build a repo-defined pass/fail command step from one `steps.custom` entry.
 * Exit 0 passes; plain non-zero exits are RED with one finding containing the
 * trimmed combined output tail. No flake excusal and no merge-base comparison.
 */
export function customCheckStep(check: CustomCheckConfig): GateStep {
  const name: CustomStepName = `custom:${check.name}`;
  const commandKey = `steps.custom[${check.name}].command`;
  return {
    name,
    scopeToDiff: false,
    isEnabled() {
      return check.enabled;
    },
    async run(ctx) {
      if (!check.enabled) {
        return { kind: 'skipped', name, reason: 'disabled' };
      }
      const ran = await runStepCommand(ctx, name, check.command, check.timeoutMs, commandKey);
      if (!('result' in ran)) {
        return ran;
      }
      if (ran.result.exitCode === 0) {
        return { kind: 'pass', name };
      }
      const body = formatCustomOutputTail(ran.result);
      return {
        kind: 'fail',
        name,
        findings: [
          {
            step: 'custom',
            file: '',
            line: 0,
            rule: name,
            message: `exit ${ran.result.exitCode ?? 'null'}: ${ran.command}\n${body}`,
          },
        ],
      };
    },
  };
}

export const STEPS: readonly GateStep[] = [
  typecheckStep,
  testsStep,
  eslintStep,
  knipStep,
  knipProductionStep,
  jscpdStep,
  secretsStep,
  architectureStep,
  lineChecksStep,
];
