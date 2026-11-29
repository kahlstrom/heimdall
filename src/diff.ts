/**
 * Diff scoping: secrets/jscpd fail only on NEW problems in files and lines
 * changed versus the merge-base of the configured base ref (plus untracked files).
 * ESLint keeps those added-line hits and also uses findingsNotInBase for leftovers
 * on untouched lines. Knip and architecture run on the whole project and keep
 * findings that do not exist at the merge-base. Git renames (`-M`) are paired in
 * `renamedFrom` so a finding in the new path matches the merge-base under the old.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  listChangedPaths,
  listUntrackedPaths,
  unifiedDiff,
  type DiffPathEntry,
  type ResolvedBaseRef,
} from './git.js';
import { err, errorMessage, ok, type DiffScope, type Finding, type Result } from './types.js';

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DIFF_GIT_PREFIX = 'diff --git ';
const OCTAL_ESCAPE = /^[0-3][0-7]{2}$/;
const SIMPLE_GIT_ESCAPES: Readonly<Record<string, number>> = {
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
  '\\': 0x5c,
  '"': 0x22,
};

type DiffSection = {
  readonly srcPath: string;
  readonly dstPath: string;
  readonly kind: 'change' | 'rename' | 'copy';
  readonly deletedFile: boolean;
  readonly newFile: boolean;
  readonly binary: boolean;
  readonly plusPath: string | undefined;
  readonly hunks: string;
};

/**
 * 1-based line count. A trailing newline does not create an extra line, so the
 * last line of a file (with or without a final newline) is numbered exactly.
 */
function lineCount(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  const parts = text.split('\n');
  return text.endsWith('\n') ? parts.length - 1 : parts.length;
}

/**
 * Parse `git diff -U0` hunks into 1-based line numbers on the post-image side.
 * `\` markers are not lines. New-side lines are counted from the hunk header's
 * `+start,count` (omitted count = 1), not by sniffing `+++`/`---` prefixes.
 */
export function parseChangedNewLines(diffText: string): Result<Set<number>> {
  const lines = new Set<number>();
  let newLine = 0;
  let remainingNew = 0;
  let inHunk = false;

  const finishHunk = (): Result<void> => {
    if (inHunk && remainingNew !== 0) {
      return err(`unified diff hunk ended with ${remainingNew} new-side line(s) still expected`);
    }
    inHunk = false;
    remainingNew = 0;
    return ok(undefined);
  };

  for (const raw of diffText.split('\n')) {
    const hunk = HUNK_HEADER.exec(raw);
    if (hunk) {
      const done = finishHunk();
      if (!done.ok) {
        return err(done.error);
      }
      newLine = Number.parseInt(hunk[3] ?? '0', 10);
      remainingNew = hunk[4] === undefined ? 1 : Number.parseInt(hunk[4], 10);
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      continue;
    }
    if (raw.startsWith('\\')) {
      continue;
    }
    const prefix = raw.charAt(0);
    if (prefix === '-') {
      continue;
    }
    if (prefix === '+' || prefix === ' ') {
      if (remainingNew <= 0) {
        return err('unified diff hunk has more new-side lines than the header count');
      }
      if (prefix === '+') {
        lines.add(newLine);
      }
      newLine += 1;
      remainingNew -= 1;
      continue;
    }
    const done = finishHunk();
    if (!done.ok) {
      return err(done.error);
    }
  }
  const done = finishHunk();
  if (!done.ok) {
    return err(done.error);
  }
  return ok(lines);
}

function readQuotedGitToken(
  text: string,
  start: number,
): Result<{ readonly value: string; readonly next: number }> {
  const bytes: number[] = [];
  let index = start + 1;
  while (index < text.length) {
    const ch = text.charAt(index);
    if (ch === '"') {
      return ok({ value: Buffer.from(bytes).toString('utf8'), next: index + 1 });
    }
    if (ch === '\\') {
      const escaped = text.charAt(index + 1);
      if (escaped === '') {
        return err(`unterminated escape in git path ${JSON.stringify(text)}`);
      }
      const simple = SIMPLE_GIT_ESCAPES[escaped];
      if (simple !== undefined) {
        bytes.push(simple);
        index += 2;
        continue;
      }
      const octal = text.slice(index + 1, index + 4);
      if (OCTAL_ESCAPE.test(octal)) {
        bytes.push(Number.parseInt(octal, 8));
        index += 4;
        continue;
      }
      return err(`unsupported escape \\${escaped} in git path ${JSON.stringify(text)}`);
    }
    const codePoint = text.codePointAt(index);
    if (codePoint === undefined) {
      break;
    }
    const charStr = String.fromCodePoint(codePoint);
    for (const byte of Buffer.from(charStr, 'utf8')) {
      bytes.push(byte);
    }
    index += charStr.length;
  }
  return err(`unterminated quoted git path ${JSON.stringify(text)}`);
}

function unquoteGitPath(token: string): Result<string> {
  if (!token.startsWith('"')) {
    return ok(token);
  }
  const parsed = readQuotedGitToken(token, 0);
  if (!parsed.ok) {
    return parsed;
  }
  if (parsed.value.next !== token.length) {
    return err(`trailing characters after quoted git path ${JSON.stringify(token)}`);
  }
  return ok(parsed.value.value);
}

/**
 * Destination path from a `+++ ` line, or undefined for `/dev/null` / missing.
 * A `+++` line that is not `b/`-prefixed is a GATE ERROR: user git config
 * (noprefix, mnemonicPrefix) leaked into the parse.
 */
function parsePlusPath(raw: string): Result<string | undefined> {
  const afterPrefix = raw.startsWith('+++ ') ? raw.slice('+++ '.length) : raw;
  const trimmedTab = afterPrefix.endsWith('\t') ? afterPrefix.slice(0, -1) : afterPrefix;
  if (trimmedTab === '/dev/null' || trimmedTab === '') {
    return ok(undefined);
  }
  const unquoted = unquoteGitPath(trimmedTab);
  if (!unquoted.ok) {
    return err(`invalid git diff +++ path: ${unquoted.error}`);
  }
  if (unquoted.value === '/dev/null' || unquoted.value === '') {
    return ok(undefined);
  }
  if (!unquoted.value.startsWith('b/')) {
    return err(`git diff +++ line did not use dst prefix b/: ${raw}`);
  }
  return ok(unquoted.value.slice(2));
}

function sameExistingPath(left: string, right: string): boolean {
  try {
    return fs.realpathSync(left) === fs.realpathSync(right);
  } catch {
    return false;
  }
}

function existingRealpath(abs: string): string | undefined {
  try {
    return fs.realpathSync(abs);
  } catch {
    return undefined;
  }
}

/**
 * Resolve a path through the first existing ancestor's realpath so `/var`
 * vs `/private/var` (and other symlinked roots) still match, even when the
 * leaf file does not exist yet.
 */
function normalizePath(filePath: string): string {
  const abs = path.resolve(filePath);
  const real = existingRealpath(abs);
  if (real) {
    return real;
  }
  const tail: string[] = [];
  let current = abs;
  while (true) {
    const parent = path.dirname(current);
    if (parent === current) {
      return abs;
    }
    tail.push(path.basename(current));
    const parentReal = existingRealpath(parent);
    if (parentReal) {
      return path.join(parentReal, ...tail.reverse());
    }
    current = parent;
  }
}

function relativeToRoot(abs: string, root: string): string | undefined {
  if (abs === root) {
    return '.';
  }
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (abs.startsWith(prefix)) {
    return abs.slice(prefix.length).split(path.sep).join('/');
  }
  return undefined;
}

/**
 * Repo-relative path of the Heimdall config if this story's diff includes it.
 * Used to stop an agent loosening Heimdall from the story it is gating.
 * Realpath both sides so a `/var` vs `/private/var` cwd still matches.
 */
export function configFileInDiff(scope: DiffScope, configPath: string, repoRoot: string): string | undefined {
  const repoPath = toRepoPath(configPath, repoRoot);
  // A config outside the repo is never in the target git diff, so this guard
  // cannot treat `$HEIMDALL_HOME` or an external `--config` as a story change.
  // Uncommitted files in that outside directory are checked separately.
  if (repoPath === undefined) {
    return undefined;
  }
  if (scope.changedFiles.has(repoPath)) {
    return repoPath;
  }
  const configAbs = path.resolve(configPath);
  for (const changed of scope.changedFiles) {
    const changedAbs = path.resolve(repoRoot, changed);
    if (sameExistingPath(configAbs, changedAbs)) {
      return changed;
    }
  }
  return undefined;
}

function locatedRepoPath(
  filePath: string,
  repoRoot: string,
  normalizedRoot: string = normalizePath(repoRoot),
): { readonly abs: string; readonly repoPath: string } | undefined {
  const abs = path.isAbsolute(filePath) ? normalizePath(filePath) : normalizePath(path.join(repoRoot, filePath));
  const repoPath = relativeToRoot(abs, normalizedRoot);
  if (repoPath === undefined) {
    return undefined;
  }
  return { abs, repoPath };
}

/**
 * Repo-relative POSIX path, or `undefined` when `filePath` is not under
 * `repoRoot`. Relative paths resolve against `repoRoot` (the step cwd), never
 * `process.cwd()`. Both sides are realpath'd so symlink/`/var` aliases match.
 */
export function toRepoPath(filePath: string, repoRoot: string): string | undefined {
  return locatedRepoPath(filePath, repoRoot)?.repoPath;
}

function allLineNumbers(filePath: string, repoRoot: string): Result<Set<number>> {
  const abs = path.join(repoRoot, filePath);
  try {
    const text = fs.readFileSync(abs, 'utf8');
    const count = lineCount(text);
    const lines = new Set<number>();
    for (let line = 1; line <= count; line += 1) {
      lines.add(line);
    }
    return ok(lines);
  } catch (cause) {
    return err(`cannot read untracked file ${JSON.stringify(filePath)}: ${errorMessage(cause)}`);
  }
}

function parseDiffGitHeader(
  raw: string,
  paired?: { readonly src: string; readonly dst: string },
): Result<{ readonly srcPath: string; readonly dstPath: string }> {
  const rest = raw.slice(DIFF_GIT_PREFIX.length);
  let rawSrc: string;
  let rawDst: string;

  if (rest.startsWith('"')) {
    const first = readQuotedGitToken(rest, 0);
    if (!first.ok) {
      return err(`invalid git diff header ${JSON.stringify(raw)}: ${first.error}`);
    }
    if (rest.charAt(first.value.next) !== ' ') {
      return err(`git diff header missing separator space: ${raw}`);
    }
    const second = unquoteGitPath(rest.slice(first.value.next + 1));
    if (!second.ok) {
      return err(`invalid git diff header ${JSON.stringify(raw)}: ${second.error}`);
    }
    rawSrc = first.value.value;
    rawDst = second.value;
  } else if (rest.endsWith('"')) {
    const firstQuote = rest.indexOf('"');
    if (firstQuote < 2 || rest.charAt(firstQuote - 1) !== ' ') {
      return err(`git diff header missing separator space before quoted path: ${raw}`);
    }
    const second = unquoteGitPath(rest.slice(firstQuote));
    if (!second.ok) {
      return err(`invalid git diff header ${JSON.stringify(raw)}: ${second.error}`);
    }
    rawSrc = rest.slice(0, firstQuote - 1);
    rawDst = second.value;
  } else if (paired !== undefined) {
    if (rest !== `a/${paired.src} b/${paired.dst}`) {
      return err(
        `git diff header ${JSON.stringify(raw)} does not match ${JSON.stringify(paired.src)} -> ${JSON.stringify(paired.dst)}`,
      );
    }
    return ok({ srcPath: paired.src, dstPath: paired.dst });
  } else {
    if (rest.length >= 5 && rest.length % 2 === 1) {
      const mid = (rest.length - 1) / 2;
      const left = rest.slice(0, mid);
      const right = rest.slice(mid + 1);
      if (rest.charAt(mid) === ' ' && left.startsWith('a/') && right.startsWith('b/') && left.slice(2) === right.slice(2)) {
        const filePath = left.slice(2);
        return ok({ srcPath: filePath, dstPath: filePath });
      }
    }
    return err(`git diff header did not use a/ and b/ prefixes for a matching path: ${raw}`);
  }

  if (!rawSrc.startsWith('a/') || !rawDst.startsWith('b/')) {
    return err(`git diff header did not use a/ and b/ prefixes: ${raw}`);
  }
  const srcPath = rawSrc.slice(2);
  const dstPath = rawDst.slice(2);
  if (paired !== undefined && (srcPath !== paired.src || dstPath !== paired.dst)) {
    return err(
      `git diff header ${JSON.stringify(raw)} does not match ${JSON.stringify(paired.src)} -> ${JSON.stringify(paired.dst)}`,
    );
  }
  if (paired === undefined && srcPath !== dstPath) {
    return err(`git diff header ${JSON.stringify(raw)} has different paths without rename/copy metadata`);
  }
  return ok({ srcPath, dstPath });
}

function parseDiffSection(sectionLines: readonly string[]): Result<DiffSection> {
  const headerLine = sectionLines[0];
  if (headerLine === undefined || !headerLine.startsWith(DIFF_GIT_PREFIX)) {
    return err(`expected git diff file header, got ${JSON.stringify(headerLine ?? '')}`);
  }

  let renameFrom: string | undefined;
  let renameTo: string | undefined;
  let copyFrom: string | undefined;
  let copyTo: string | undefined;
  let deletedFile = false;
  let newFile = false;
  let binary = false;
  let plusPath: string | undefined;
  let sawPlus = false;
  let hunkStart = -1;

  for (let index = 1; index < sectionLines.length; index += 1) {
    const line = sectionLines[index];
    if (line === undefined) {
      continue;
    }
    if (HUNK_HEADER.test(line)) {
      hunkStart = index;
      break;
    }
    if (line.startsWith('rename from ')) {
      const parsed = unquoteGitPath(line.slice('rename from '.length));
      if (!parsed.ok) {
        return err(`invalid rename from path: ${parsed.error}`);
      }
      renameFrom = parsed.value;
    } else if (line.startsWith('rename to ')) {
      const parsed = unquoteGitPath(line.slice('rename to '.length));
      if (!parsed.ok) {
        return err(`invalid rename to path: ${parsed.error}`);
      }
      renameTo = parsed.value;
    } else if (line.startsWith('copy from ')) {
      const parsed = unquoteGitPath(line.slice('copy from '.length));
      if (!parsed.ok) {
        return err(`invalid copy from path: ${parsed.error}`);
      }
      copyFrom = parsed.value;
    } else if (line.startsWith('copy to ')) {
      const parsed = unquoteGitPath(line.slice('copy to '.length));
      if (!parsed.ok) {
        return err(`invalid copy to path: ${parsed.error}`);
      }
      copyTo = parsed.value;
    } else if (line.startsWith('deleted file mode ')) {
      deletedFile = true;
    } else if (line.startsWith('new file mode ')) {
      newFile = true;
    } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      binary = true;
    } else if (line.startsWith('+++ ')) {
      if (sawPlus) {
        return err(`duplicate +++ header in git diff section ${JSON.stringify(headerLine)}`);
      }
      const parsed = parsePlusPath(line);
      if (!parsed.ok) {
        return err(parsed.error);
      }
      plusPath = parsed.value;
      sawPlus = true;
    }
  }

  let kind: DiffSection['kind'] = 'change';
  let paired: { readonly src: string; readonly dst: string } | undefined;
  const hasRename = renameFrom !== undefined || renameTo !== undefined;
  const hasCopy = copyFrom !== undefined || copyTo !== undefined;
  if (hasRename && hasCopy) {
    return err(`git diff section has both rename and copy headers: ${headerLine}`);
  }
  if (hasRename) {
    if (renameFrom === undefined || renameTo === undefined) {
      return err(`incomplete rename headers in git diff section: ${headerLine}`);
    }
    kind = 'rename';
    paired = { src: renameFrom, dst: renameTo };
  } else if (hasCopy) {
    if (copyFrom === undefined || copyTo === undefined) {
      return err(`incomplete copy headers in git diff section: ${headerLine}`);
    }
    kind = 'copy';
    paired = { src: copyFrom, dst: copyTo };
  }

  const paths = parseDiffGitHeader(headerLine, paired);
  if (!paths.ok) {
    return paths;
  }

  return ok({
    srcPath: paths.value.srcPath,
    dstPath: paths.value.dstPath,
    kind,
    deletedFile,
    newFile,
    binary,
    plusPath,
    hunks: hunkStart === -1 ? '' : sectionLines.slice(hunkStart).join('\n'),
  });
}

function splitUnifiedDiff(diffText: string): Result<readonly DiffSection[]> {
  if (diffText === '') {
    return ok([]);
  }
  const rawSections: string[][] = [];
  let current: string[] | undefined;
  for (const line of diffText.split('\n')) {
    if (line.startsWith(DIFF_GIT_PREFIX)) {
      current = [line];
      rawSections.push(current);
      continue;
    }
    if (current !== undefined) {
      current.push(line);
      continue;
    }
    if (line !== '') {
      return err(`unexpected git diff line before first file header: ${line}`);
    }
  }

  const sections: DiffSection[] = [];
  for (const rawSection of rawSections) {
    const parsed = parseDiffSection(rawSection);
    if (!parsed.ok) {
      return parsed;
    }
    sections.push(parsed.value);
  }
  return ok(sections);
}

function describeSection(section: DiffSection): string {
  if (section.kind === 'rename') {
    return `rename ${JSON.stringify(section.srcPath)} -> ${JSON.stringify(section.dstPath)}`;
  }
  if (section.kind === 'copy') {
    return `copy ${JSON.stringify(section.srcPath)} -> ${JSON.stringify(section.dstPath)}`;
  }
  if (section.deletedFile) {
    return `delete ${JSON.stringify(section.dstPath)}`;
  }
  if (section.newFile) {
    return `add ${JSON.stringify(section.dstPath)}`;
  }
  return `modify ${JSON.stringify(section.dstPath)}`;
}

function validateSectionsForEntry(
  entry: DiffPathEntry,
  matched: readonly DiffSection[],
): Result<void> {
  if (entry.status === 'T') {
    const validTypechange =
      matched.length === 2 &&
      matched.every((section) => section.kind === 'change' && section.srcPath === entry.path) &&
      matched.some((section) => section.deletedFile) &&
      matched.some((section) => section.newFile);
    if (!validTypechange) {
      return err(
        `git diff typechange mismatch for ${JSON.stringify(entry.path)}: expected delete + add sections, got ${matched.map(describeSection).join(', ')}`,
      );
    }
  } else {
    const [section] = matched;
    if (section === undefined || matched.length !== 1) {
      return err(
        `git diff returned ${matched.length} sections for ${JSON.stringify(entry.path)}, expected 1`,
      );
    }
    if (entry.status === 'R') {
      if (section.kind !== 'rename' || section.srcPath !== entry.origPath) {
        return err(
          `git diff rename mismatch for ${JSON.stringify(entry.path)}: expected rename from ${JSON.stringify(entry.origPath)}, got ${describeSection(section)}`,
        );
      }
    } else if (entry.status === 'C') {
      if (section.kind !== 'copy' || section.srcPath !== entry.origPath) {
        return err(
          `git diff copy mismatch for ${JSON.stringify(entry.path)}: expected copy from ${JSON.stringify(entry.origPath)}, got ${describeSection(section)}`,
        );
      }
    } else if (entry.status === 'D') {
      if (section.kind !== 'change' || section.srcPath !== entry.path || !section.deletedFile) {
        return err(
          `git diff status mismatch for deleted path ${JSON.stringify(entry.path)}: got ${describeSection(section)}`,
        );
      }
    } else if (entry.status === 'A') {
      if (section.kind !== 'change' || section.srcPath !== entry.path || !section.newFile) {
        return err(
          `git diff status mismatch for added path ${JSON.stringify(entry.path)}: got ${describeSection(section)}`,
        );
      }
    } else if (entry.status === 'M') {
      if (section.kind !== 'change' || section.srcPath !== entry.path || section.deletedFile || section.newFile) {
        return err(
          `git diff status mismatch for modified path ${JSON.stringify(entry.path)}: got ${describeSection(section)}`,
        );
      }
    } else {
      return err(`unexpected git name-status ${JSON.stringify(entry.status)} for ${JSON.stringify(entry.path)}`);
    }
  }

  for (const section of matched) {
    if (section.plusPath !== undefined && section.plusPath !== entry.path) {
      return err(
        `git diff +++ path ${JSON.stringify(section.plusPath)} does not match ${JSON.stringify(entry.path)}`,
      );
    }
  }
  return ok(undefined);
}

function addedLinesFromSections(
  entry: DiffPathEntry,
  matched: readonly DiffSection[],
): Result<Set<number> | undefined> {
  if (entry.status === 'D') {
    return ok(new Set());
  }
  if (matched.some((section) => section.binary)) {
    // Unknown line map: omit from addedLines so findings on this file stay.
    return ok(undefined);
  }
  const combined = new Set<number>();
  for (const section of matched) {
    if (section.hunks === '') {
      continue;
    }
    const added = parseChangedNewLines(section.hunks);
    if (!added.ok) {
      return err(`failed to parse diff for ${JSON.stringify(entry.path)}: ${added.error}`);
    }
    for (const line of added.value) {
      combined.add(line);
    }
  }
  return ok(combined);
}

export function loadDiffScope(repoRoot: string, base: ResolvedBaseRef): Result<DiffScope> {
  const changed = listChangedPaths(repoRoot, base.mergeBaseSha);
  if (!changed.ok) {
    return err(`failed to diff against ${base.spec}: ${changed.error}`);
  }

  const diff = unifiedDiff(repoRoot, base.mergeBaseSha);
  if (!diff.ok) {
    return err(`failed to diff against ${base.spec}: ${diff.error}`);
  }
  const sections = splitUnifiedDiff(diff.value);
  if (!sections.ok) {
    return err(`failed to parse diff against ${base.spec}: ${sections.error}`);
  }

  const sectionsByDst = new Map<string, DiffSection[]>();
  for (const section of sections.value) {
    const group = sectionsByDst.get(section.dstPath);
    if (group === undefined) {
      sectionsByDst.set(section.dstPath, [section]);
    } else {
      group.push(section);
    }
  }

  const addedByFile = new Map<string, Set<number>>();
  const changedFiles = new Set<string>();
  const renamedFrom = new Map<string, string>();
  for (const entry of changed.value) {
    changedFiles.add(entry.path);
    if (entry.origPath !== undefined) {
      changedFiles.add(entry.origPath);
    }
    if (entry.status === 'R' && entry.origPath !== undefined && entry.origPath !== entry.path) {
      renamedFrom.set(entry.path, entry.origPath);
    }
    const matched = sectionsByDst.get(entry.path);
    if (matched === undefined || matched.length === 0) {
      return err(`git diff is missing a section for changed path ${JSON.stringify(entry.path)}`);
    }
    sectionsByDst.delete(entry.path);

    const validated = validateSectionsForEntry(entry, matched);
    if (!validated.ok) {
      return err(validated.error);
    }
    const added = addedLinesFromSections(entry, matched);
    if (!added.ok) {
      return err(added.error);
    }
    if (added.value !== undefined) {
      addedByFile.set(entry.path, added.value);
    }
  }

  if (sectionsByDst.size > 0) {
    const unexpected = [...sectionsByDst.keys()].sort().map((filePath) => JSON.stringify(filePath)).join(', ');
    return err(`git diff returned unexpected section(s) not in name-status: ${unexpected}`);
  }

  const untracked = listUntrackedPaths(repoRoot);
  if (!untracked.ok) {
    return err(`failed to list untracked files: ${untracked.error}`);
  }
  for (const filePath of untracked.value) {
    changedFiles.add(filePath);
    if (!addedByFile.has(filePath)) {
      const lines = allLineNumbers(filePath, repoRoot);
      if (!lines.ok) {
        return err(lines.error);
      }
      addedByFile.set(filePath, lines.value);
    }
  }

  return ok({
    baseRef: base.spec,
    mergeBaseSha: base.mergeBaseSha,
    changedFiles,
    addedLines: addedByFile,
    renamedFrom,
  });
}

type FindingScope =
  | { readonly kind: 'in'; readonly file: string }
  | { readonly kind: 'out' }
  | { readonly kind: 'unmapped'; readonly reason: string };

/**
 * Exact path match only. A suffix such as `index.ts` must not absorb
 * `src/index.ts`. Paths that do not sit under the repo are unmapped, never dropped.
 */
export function classifyFindingScope(finding: Finding, scope: DiffScope, repoRoot: string): FindingScope {
  if (finding.file.trim() === '') {
    return { kind: 'unmapped', reason: `finding has an empty file path [${finding.rule}] ${finding.message}` };
  }
  const located = locatedRepoPath(finding.file, repoRoot);
  if (located === undefined) {
    return {
      kind: 'unmapped',
      reason: `cannot map finding to a file in the repo: ${finding.file} [${finding.rule}] ${finding.message}`,
    };
  }
  if (!fs.existsSync(located.abs)) {
    return {
      kind: 'unmapped',
      reason: `cannot map finding to a file in the repo: ${finding.file} [${finding.rule}] ${finding.message}`,
    };
  }
  const repoPath = located.repoPath;
  if (!scope.changedFiles.has(repoPath)) {
    return { kind: 'out' };
  }
  if (!Number.isFinite(finding.line) || (finding.endLine !== undefined && !Number.isFinite(finding.endLine))) {
    return {
      kind: 'unmapped',
      reason: `cannot map finding to a line in ${repoPath}: ${finding.file} [${finding.rule}] ${finding.message}`,
    };
  }
  if (finding.line <= 0) {
    return { kind: 'in', file: repoPath };
  }
  const lines = scope.addedLines.get(repoPath);
  if (!lines) {
    // File changed (binary / unknown hunks): keep the finding rather than drop it.
    return { kind: 'in', file: repoPath };
  }
  const end = finding.endLine ?? finding.line;
  for (let line = finding.line; line <= end; line += 1) {
    if (lines.has(line)) {
      return { kind: 'in', file: repoPath };
    }
  }
  return { kind: 'out' };
}

export type PartitionedFindings = {
  readonly inScope: readonly Finding[];
  readonly outOfScope: readonly Finding[];
};

/**
 * Split findings into added-line hits versus everything else. Unmapped paths
 * are a GATE ERROR, never silently dropped or treated as out of scope.
 */
export function partitionFindingsByScope(
  findings: readonly Finding[],
  scope: DiffScope,
  repoRoot: string,
): Result<PartitionedFindings> {
  const inScope: Finding[] = [];
  const outOfScope: Finding[] = [];
  const unmapped: string[] = [];
  for (const finding of findings) {
    const classified = classifyFindingScope(finding, scope, repoRoot);
    if (classified.kind === 'in') {
      inScope.push(finding);
    } else if (classified.kind === 'out') {
      outOfScope.push(finding);
    } else {
      unmapped.push(classified.reason);
    }
  }
  if (unmapped.length > 0) {
    return err(unmapped.join('; '));
  }
  return ok({ inScope, outOfScope });
}

export function filterFindingsToScope(
  findings: readonly Finding[],
  scope: DiffScope,
  repoRoot: string,
): Result<Finding[]> {
  const partitioned = partitionFindingsByScope(findings, scope, repoRoot);
  if (!partitioned.ok) {
    return partitioned;
  }
  return ok([...partitioned.value.inScope]);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Candidate absolute forms of `root` (full realpath, parent realpath for a
 * symlinked leaf, and raw resolved path), deduplicated and ordered longest
 * first so `/private/var/...` matches before `/var/...`. Filesystem roots
 * (e.g. `/`) are omitted so unrelated absolute paths are never stripped.
 */
function rootCandidates(root: string, real: string): string[] {
  const raw = path.resolve(root);
  const candidates = real === raw ? [raw] : [real, path.join(normalizePath(path.dirname(raw)), path.basename(raw)), raw];
  const unique = new Set<string>();
  for (const candidate of candidates) {
    if (candidate !== path.parse(candidate).root) {
      unique.add(candidate);
    }
  }
  return [...unique].sort((left, right) => right.length - left.length);
}

function buildRootMessagePattern(root: string, normalizedRoot: string): RegExp | undefined {
  const candidates = rootCandidates(root, normalizedRoot);
  if (candidates.length === 0) {
    return undefined;
  }
  const rootAlt = candidates.map(escapeRegExp).join('|');
  const sep = escapeRegExp(path.sep);
  return new RegExp(
    `(?<=^|[\\s'"\`([{:;,=<>|]|file:\\/\\/)(?:${rootAlt})(?:(${sep}+)(?![\\s'"\`\\])}:;,=<>|]|$)|${sep}*(?=$|[\\s'"\`\\])}:;,=<>|]|\\.(?=$|\\s)))`,
    'g',
  );
}

function relativizeMessage(message: string, pattern: RegExp | undefined): string {
  if (message === '' || pattern === undefined) {
    return message;
  }
  return message.replace(pattern, (match, subpathSep: string | undefined) => (subpathSep !== undefined ? '' : '.'));
}

/**
 * Rewrite absolute paths under `root` to repo-relative paths in both `file`
 * and `message`. Relative paths and paths outside `root` are left as reported.
 */
function relativizeFinding(
  finding: Finding,
  root: string,
  normalizedRoot: string,
  messagePattern: RegExp | undefined,
): Finding {
  const file = locatedRepoPath(finding.file, root, normalizedRoot)?.repoPath ?? finding.file;
  const message = relativizeMessage(finding.message, messagePattern);
  if (file === finding.file && message === finding.message) {
    return finding;
  }
  return { ...finding, file, message };
}

/**
 * Rewrite absolute paths under `root` to repo-relative paths in both `file`
 * and `message`. Call this while `root` still exists (the merge-base copy).
 */
export function relativizeFindingPaths(findings: readonly Finding[], root: string): Finding[] {
  if (findings.length === 0) {
    return [];
  }
  const normalizedRoot = normalizePath(root);
  const messagePattern = buildRootMessagePattern(root, normalizedRoot);
  return findings.map((finding) => relativizeFinding(finding, root, normalizedRoot, messagePattern));
}

/** Leave the finding message unchanged (knip). */
export function identityMessage(message: string): string {
  return message;
}

/** No measured-value comparison (knip, architecture). */
export function noMetric(): undefined {
  return undefined;
}

/** ESLint core rules whose first standalone number is a measured size or complexity. */
const ESLINT_METRIC_RULES: ReadonlySet<string> = new Set([
  'complexity',
  'max-depth',
  'max-lines',
  'max-lines-per-function',
  'max-nested-callbacks',
  'max-params',
  'max-statements',
]);

/**
 * Digit runs that are not part of an identifier, so `foo2` stays distinct from
 * `foo3` while `on line 4 column 10` and `complexity of 15` collapse.
 */
export function stableEslintMessage(message: string): string {
  return message.replace(/\b\d+\b/g, '#');
}

/** First standalone digit run; for ESLint metric rules this is the measured value. */
function firstStandaloneNumber(message: string): number | undefined {
  const match = /\b\d+\b/.exec(message);
  if (match === null) {
    return undefined;
  }
  return Number.parseInt(match[0], 10);
}

/**
 * First standalone number for ESLint core metric rules. Other findings
 * return undefined so they compare as a plain identity multiset.
 */
export function eslintMetricValue(finding: Finding): number | undefined {
  if (!ESLINT_METRIC_RULES.has(finding.rule)) {
    return undefined;
  }
  return firstStandaloneNumber(finding.message);
}

/**
 * Maximum pairing of current metric findings against remaining same-key base
 * values: sort both descending and greedily pair a current value with the
 * next base value that is at least as high. Unpaired currents are new.
 */
function unpairedMetricFindings(
  current: readonly Finding[],
  baseValues: readonly number[],
  metricOf: (finding: Finding) => number | undefined,
): Finding[] {
  const ranked = current.flatMap((finding) => {
    const measured = metricOf(finding);
    return measured === undefined ? [] : [{ finding, measured }];
  });
  ranked.sort((left, right) => right.measured - left.measured);
  const remainingBase = [...baseValues].sort((left, right) => right - left);
  let nextBase = 0;
  const unpaired: Finding[] = [];
  for (const { finding, measured } of ranked) {
    const ceiling = remainingBase[nextBase];
    if (ceiling !== undefined && ceiling >= measured) {
      nextBase += 1;
      continue;
    }
    unpaired.push(finding);
  }
  return unpaired;
}

/**
 * Map each ` -> ` path in an architecture finding message onto the merge-base
 * path when that segment is exactly a rename destination. Other segments stay
 * as written, including paths that merely contain a destination. Base messages
 * already use old paths, which are not destinations, so they pass through.
 */
export function mapArchitectureRenameMessage(
  message: string,
  renamedFrom: ReadonlyMap<string, string>,
): string {
  if (renamedFrom.size === 0) {
    return message;
  }
  return message
    .split(' -> ')
    .map((segment) => renamedFrom.get(segment) ?? segment)
    .join(' -> ');
}

/**
 * Build a key function for new-vs-base comparison, precomputing the normalized
 * `repoRoot` and embedded-path pattern once per scope instead of per finding.
 * Line is omitted so an unused helper left on an unchanged line still matches
 * the same symbol at HEAD. File and embedded message paths under `repoRoot`
 * are relativized through the same helper as the merge-base copy, then file is
 * mapped through git rename and `messageOf` stabilizes tool wording (ESLint
 * digit runs) or architecture rename paths.
 */
export function findingKeyBuilder(
  scope: DiffScope,
  repoRoot: string,
  messageOf: (message: string, finding: Finding) => string,
): (finding: Finding) => string {
  const normalizedRoot = normalizePath(repoRoot);
  const messagePattern = buildRootMessagePattern(repoRoot, normalizedRoot);
  return (finding) => {
    const normalized = relativizeFinding(finding, repoRoot, normalizedRoot, messagePattern);
    const file = scope.renamedFrom.get(normalized.file) ?? normalized.file;
    const message = messageOf(normalized.message, finding);
    return `${finding.step}\0${file}\0${finding.rule}\0${finding.messageId ?? ''}\0${message}`;
  };
}

/**
 * Findings in `current` with no matching identity in `base`, compared as a
 * multiset: a second identical key is new. When `metricOf` returns a measured
 * value, a current finding is not new only if it pairs with its own distinct
 * same-key base finding whose value is at least as high. Pairing is a maximum
 * matching (sort both sides descending and greedily pair), so the number
 * flagged is the fewest that must have gotten worse.
 */
export function findingsNotInBase(
  current: readonly Finding[],
  base: readonly Finding[],
  keyOf: (finding: Finding) => string,
  metricOf: (finding: Finding) => number | undefined,
): Finding[] {
  const remainingCounts = new Map<string, number>();
  const baseMetrics = new Map<string, number[]>();
  for (const finding of base) {
    const id = keyOf(finding);
    const measured = metricOf(finding);
    if (measured === undefined) {
      remainingCounts.set(id, (remainingCounts.get(id) ?? 0) + 1);
      continue;
    }
    const values = baseMetrics.get(id);
    if (values === undefined) {
      baseMetrics.set(id, [measured]);
    } else {
      values.push(measured);
    }
  }

  const currentMetrics = new Map<string, Finding[]>();
  for (const finding of current) {
    if (metricOf(finding) === undefined) {
      continue;
    }
    const id = keyOf(finding);
    const group = currentMetrics.get(id);
    if (group === undefined) {
      currentMetrics.set(id, [finding]);
    } else {
      group.push(finding);
    }
  }

  const unpaired = new Set<Finding>();
  for (const [id, group] of currentMetrics) {
    for (const finding of unpairedMetricFindings(group, baseMetrics.get(id) ?? [], metricOf)) {
      unpaired.add(finding);
    }
  }

  const extra: Finding[] = [];
  for (const finding of current) {
    if (metricOf(finding) !== undefined) {
      if (unpaired.has(finding)) {
        extra.push(finding);
      }
      continue;
    }
    const id = keyOf(finding);
    const count = remainingCounts.get(id) ?? 0;
    if (count > 0) {
      remainingCounts.set(id, count - 1);
      continue;
    }
    extra.push(finding);
  }
  return extra;
}
