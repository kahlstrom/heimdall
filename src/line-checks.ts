/**
 * Mechanical checks on added lines: rule-gaming patterns that hide unused
 * code or silence the typechecker/linter instead of fixing the cause.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as ts from 'typescript';
import { isTestFile } from './config.js';
import { matchesAnyGlob } from './glob.js';
import {
  NO_SILENCING_FILE_EXT_RE,
  SOURCE_FILE_EXT_RE,
  err,
  errorMessage,
  ok,
  type DiffScope,
  type Finding,
  type Result,
} from './types.js';

const SUPPRESSION_RE = /eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck|secretlint-disable|gitleaks:allow/g;
const SECRET_SUPPRESSION_KINDS = new Set(['secretlint-disable', 'gitleaks:allow']);

const TEST_FRAMEWORK_PACKAGES = [
  'vitest',
  'jest',
  'mocha',
  'jasmine',
  'ava',
  'node:test',
  'sinon',
  'chai',
  'msw/node',
  '@playwright/test',
  'cypress',
] as const;
const TEST_FRAMEWORK_SCOPES = ['@jest/', '@testing-library/'] as const;

const RESOLVE_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mts',
  '.cts',
  '.mjs',
  '.cjs',
  '.d.ts',
] as const;
const TS_SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const JS_TO_TS_EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
  '.js': ['.js', '.ts', '.tsx', '.jsx', '.d.ts'],
  '.jsx': ['.jsx', '.tsx'],
  '.mjs': ['.mjs', '.mts'],
  '.cjs': ['.cjs', '.cts'],
};

const PROCESS_TEST_ENV_NAMES = new Set(['VITEST', 'JEST_WORKER_ID']);
const IMPORT_META_TEST_ENV_NAMES = new Set(['VITEST']);
const TEST_ENV_EQUALITY_OPS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

export type ScanAddedSourceOptions = {
  readonly extras?: boolean;
  readonly noSilencing?: boolean;
  readonly testImports?: boolean;
  readonly testEnv?: boolean;
  readonly testEnvNames?: readonly string[];
  readonly testGlobs: readonly string[];
  readonly repoRoot?: string;
  /** When true, also flag new secretlint-disable / gitleaks:allow comments. */
  readonly secrets?: boolean;
  /** Compiled patterns checked against added comment lines in JS/TS files. */
  readonly commentPatterns?: readonly RegExp[];
};

export type LineCheckOptions = {
  readonly extras?: boolean;
  readonly allowSilencing?: readonly string[];
  readonly allowTestImports?: readonly string[];
  readonly testEnvNames?: readonly string[];
  readonly testGlobs: readonly string[];
  readonly secrets?: boolean;
  readonly commentPatterns?: readonly RegExp[];
};

function commentSuppressions(commentSlices: readonly string[]): {
  readonly secretKind: string | undefined;
  readonly otherKind: string | undefined;
} {
  let secretKind: string | undefined;
  let otherKind: string | undefined;
  for (const slice of commentSlices) {
    for (const match of slice.matchAll(SUPPRESSION_RE)) {
      const kind = match[0];
      if (SECRET_SUPPRESSION_KINDS.has(kind)) {
        secretKind ??= kind;
      } else {
        otherKind ??= kind;
      }
    }
  }
  return { secretKind, otherKind };
}

function suppressionMessage(kind: string, line: string, redact: boolean): string {
  // Secret-scanner comments may sit on a line that still holds a secret.
  return redact ? kind : line.trim();
}

function scriptKindForPath(filePath: string): ts.ScriptKind | undefined {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) {
    return ts.ScriptKind.TS;
  }
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return ts.ScriptKind.JS;
  }
  return undefined;
}

function isConstAssertion(node: ts.Node): boolean {
  if (!ts.isAsExpression(node) || !ts.isTypeReferenceNode(node.type)) {
    return false;
  }
  return ts.isIdentifier(node.type.typeName) && node.type.typeName.text === 'const';
}

function isFlaggedCast(node: ts.Node): node is ts.AsExpression | ts.TypeAssertion {
  if (ts.isAsExpression(node) && !isConstAssertion(node)) {
    return true;
  }
  return ts.isTypeAssertionExpression(node);
}

/**
 * Line of the `as` keyword / asserted type, not the whole expression. Adding a
 * property inside a pre-existing multi-line `as Config` must not flag the old cast.
 */
function castAnchorLine(sourceFile: ts.SourceFile, node: ts.AsExpression | ts.TypeAssertion): number {
  return sourceFile.getLineAndCharacterOfPosition(node.type.getStart(sourceFile)).line + 1;
}

function firstAddedLineInNode(sourceFile: ts.SourceFile, node: ts.Node, addedLines: ReadonlySet<number>): number {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
  for (let line = start; line <= end; line += 1) {
    if (addedLines.has(line)) {
      return line;
    }
  }
  return 0;
}

function computeLineStarts(sourceText: string): readonly number[] {
  const starts: number[] = [0];
  for (let index = 0; index < sourceText.length; index += 1) {
    if (sourceText.charCodeAt(index) === 10) {
      starts.push(index + 1);
    }
  }
  return starts;
}

function lineOfPosition(lineStarts: readonly number[], pos: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((lineStarts[mid] ?? 0) <= pos) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low + 1;
}

function lineSliceEnd(
  sourceText: string,
  lineStarts: readonly number[],
  lineNumber: number,
  lineStart: number,
): number {
  const nextStart = lineStarts[lineNumber];
  let end = nextStart !== undefined ? nextStart - 1 : sourceText.length;
  if (end > lineStart && sourceText.charCodeAt(end - 1) === 13) {
    end -= 1;
  }
  return end;
}

/**
 * Map each added 1-based line number to the comment slices covering that line,
 * derived from the TypeScript AST's trivia gaps via `ts.createScanner`.
 * Strings, template literals, regex literals, and JSX text are leaf tokens, so
 * they are never scanned as comments.
 */
function commentsByAddedLine(
  sourceFile: ts.SourceFile,
  sourceText: string,
  addedLines: ReadonlySet<number>,
): ReadonlyMap<number, readonly string[]> {
  const byLine = new Map<number, string[]>();
  if (addedLines.size === 0) {
    return byLine;
  }
  const lineStarts = computeLineStarts(sourceText);
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard);
  let cursor = 0;

  const recordComment = (pos: number, end: number): void => {
    if (end <= pos) {
      return;
    }
    const startLine = lineOfPosition(lineStarts, pos);
    const endLine = lineOfPosition(lineStarts, end - 1);
    for (let lineNumber = startLine; lineNumber <= endLine; lineNumber += 1) {
      if (!addedLines.has(lineNumber)) {
        continue;
      }
      const lineStart = lineStarts[lineNumber - 1] ?? sourceText.length;
      const lineEnd = lineSliceEnd(sourceText, lineStarts, lineNumber, lineStart);
      const sliceStart = Math.max(pos, lineStart);
      const sliceEnd = Math.min(end, lineEnd);
      if (sliceEnd <= sliceStart) {
        continue;
      }
      const slice = sourceText.slice(sliceStart, sliceEnd);
      const existing = byLine.get(lineNumber);
      if (existing !== undefined) {
        existing.push(slice);
      } else {
        byLine.set(lineNumber, [slice]);
      }
    }
  };

  const scanTrivia = (from: number, to: number): void => {
    if (from >= to) {
      return;
    }
    scanner.setText(sourceText, from, to - from);
    while (true) {
      const token = scanner.scan();
      if (token === ts.SyntaxKind.EndOfFileToken) {
        break;
      }
      if (
        token === ts.SyntaxKind.SingleLineCommentTrivia ||
        token === ts.SyntaxKind.MultiLineCommentTrivia
      ) {
        recordComment(scanner.getTokenPos(), scanner.getTextPos());
      }
    }
    cursor = Math.max(cursor, to);
  };

  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.JSDoc) {
      return;
    }
    const children = node.getChildren(sourceFile);
    if (children.length === 0) {
      if (node.kind === ts.SyntaxKind.SyntaxList || node.pos === node.end) {
        return;
      }
      const start = node.getStart(sourceFile, false);
      if (start > cursor) {
        scanTrivia(cursor, start);
      }
      cursor = Math.max(cursor, node.end);
      return;
    }
    for (const child of children) {
      visit(child);
    }
  };

  visit(sourceFile);
  if (cursor < sourceText.length) {
    scanTrivia(cursor, sourceText.length);
  }
  return byLine;
}

function push(
  hits: Finding[],
  filePath: string,
  line: number,
  rule: string,
  message: string,
): void {
  hits.push({ step: 'line-checks', file: filePath, line, rule, message });
}

function unwrapParens(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

/**
 * `void unused;` — a statement whose operand is an identifier. Not `void foo()`,
 * `void promise.then(...)`, or `const x = void 0`.
 */
function isBareVoidIdentifierStatement(node: ts.Node): node is ts.ExpressionStatement {
  if (!ts.isExpressionStatement(node) || !ts.isVoidExpression(node.expression)) {
    return false;
  }
  return ts.isIdentifier(unwrapParens(node.expression.expression));
}

function isUnderscoreName(name: string): boolean {
  return name.startsWith('_');
}

/**
 * Underscore names that look like unused-warning dodges, kept conservative:
 *
 * Flagged: function/method/arrow/constructor parameters; `const`/`let`/`var`
 * identifiers; `function _name` declarations; `catch (_e)`; array destructuring
 * bindings; object destructuring *renames* (`{ used: _unused }`).
 *
 * Not flagged: object shorthand (`{ _id }`, a real property); class members
 * (`_private` visibility convention); import bindings (`import _ from 'lodash'`);
 * object literal keys; type parameters.
 */
function isSilencingUnderscoreBinding(node: ts.Node): string | undefined {
  if (ts.isParameter(node) && ts.isIdentifier(node.name) && isUnderscoreName(node.name.text)) {
    return node.name.text;
  }
  if (
    ts.isVariableDeclaration(node) &&
    ts.isVariableDeclarationList(node.parent) &&
    ts.isIdentifier(node.name) &&
    isUnderscoreName(node.name.text)
  ) {
    return node.name.text;
  }
  if (
    ts.isFunctionDeclaration(node) &&
    node.name !== undefined &&
    isUnderscoreName(node.name.text)
  ) {
    return node.name.text;
  }
  if (
    ts.isCatchClause(node) &&
    node.variableDeclaration !== undefined &&
    ts.isIdentifier(node.variableDeclaration.name) &&
    isUnderscoreName(node.variableDeclaration.name.text)
  ) {
    return node.variableDeclaration.name.text;
  }
  if (ts.isBindingElement(node) && ts.isIdentifier(node.name) && isUnderscoreName(node.name.text)) {
    if (ts.isObjectBindingPattern(node.parent) && node.propertyName === undefined) {
      return undefined;
    }
    return node.name.text;
  }
  return undefined;
}

function commentPatternMessage(pattern: RegExp, commentText: string, redact: boolean): string {
  // Secret-scanner comments may sit on a line that still holds a secret.
  return redact ? `matches /${pattern.source}/` : `matches /${pattern.source}/: ${commentText.trim()}`;
}

function isTestFrameworkSpecifier(specifier: string): boolean {
  for (const pkg of TEST_FRAMEWORK_PACKAGES) {
    if (specifier === pkg || specifier.startsWith(`${pkg}/`)) {
      return true;
    }
  }
  for (const scope of TEST_FRAMEWORK_SCOPES) {
    if (specifier.startsWith(scope)) {
      return true;
    }
  }
  return false;
}

function isRelativeSpecifier(specifier: string): boolean {
  return (
    specifier === '.' ||
    specifier === '..' ||
    specifier.startsWith('./') ||
    specifier.startsWith('../')
  );
}

function isExistingFile(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function relativeResolveCandidates(
  joined: string,
  isDirSpecifier: boolean,
): { readonly disk: readonly string[]; readonly fallback: readonly string[] } {
  if (isDirSpecifier) {
    const dir = joined.replace(/\/+$/, '');
    const indexCandidates = RESOLVE_EXTENSIONS.map((ext) =>
      dir === '' || dir === '.' ? `index${ext}` : `${dir}/index${ext}`,
    );
    return { disk: indexCandidates, fallback: indexCandidates };
  }
  const ext = path.posix.extname(joined).toLowerCase();
  const mappedExts = JS_TO_TS_EXTENSIONS[ext];
  if (mappedExts !== undefined) {
    const stem = joined.slice(0, -ext.length);
    const mapped = mappedExts.map((mappedExt) => `${stem}${mappedExt}`);
    return { disk: mapped, fallback: mapped };
  }
  if (TS_SOURCE_EXTENSIONS.has(ext)) {
    return { disk: [joined], fallback: [joined] };
  }
  const extCandidates = [joined, ...RESOLVE_EXTENSIONS.map((candidateExt) => `${joined}${candidateExt}`)];
  const indexCandidates = RESOLVE_EXTENSIONS.map((candidateExt) => `${joined}/index${candidateExt}`);
  return { disk: [...extCandidates, ...indexCandidates], fallback: extCandidates };
}

function resolvedTestFileTarget(
  filePath: string,
  specifier: string,
  testGlobs: readonly string[],
  repoRoot: string | undefined,
): string | undefined {
  if (!isRelativeSpecifier(specifier) || testGlobs.length === 0) {
    return undefined;
  }
  const baseDir = path.posix.dirname(filePath.replace(/\\/g, '/').replace(/^\.?\/+/, ''));
  const joined = path.posix.normalize(path.posix.join(baseDir, specifier));
  if (joined === '..' || joined.startsWith('../')) {
    return undefined;
  }
  const isDirSpecifier =
    specifier === '.' ||
    specifier === '..' ||
    specifier.endsWith('/') ||
    specifier.endsWith('/.') ||
    specifier.endsWith('/..');
  const { disk, fallback } = relativeResolveCandidates(joined, isDirSpecifier);
  if (repoRoot !== undefined) {
    for (const candidate of disk) {
      if (isExistingFile(path.join(repoRoot, candidate))) {
        return isTestFile(candidate, testGlobs) ? candidate : undefined;
      }
    }
  }
  for (const candidate of fallback) {
    if (isTestFile(candidate, testGlobs)) {
      return candidate;
    }
  }
  return undefined;
}

function testImportMessage(
  filePath: string,
  specifier: string,
  testGlobs: readonly string[],
  repoRoot: string | undefined,
): string | undefined {
  if (isTestFrameworkSpecifier(specifier)) {
    return `imports test framework ${JSON.stringify(specifier)}`;
  }
  const target = resolvedTestFileTarget(filePath, specifier, testGlobs, repoRoot);
  if (target !== undefined) {
    return `imports test file ${JSON.stringify(specifier)} (${target})`;
  }
  return undefined;
}

function stringLiteralLike(node: ts.Expression | undefined): ts.StringLiteralLike | undefined {
  if (node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) {
    return node;
  }
  return undefined;
}

function importSpecifierNode(node: ts.Node): ts.StringLiteralLike | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    return stringLiteralLike(node.moduleSpecifier);
  }
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    return stringLiteralLike(node.moduleReference.expression);
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    return ts.isStringLiteral(node.argument.literal) ? node.argument.literal : undefined;
  }
  if (ts.isCallExpression(node)) {
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      return stringLiteralLike(node.arguments[0]);
    }
    if (
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'require' &&
      node.arguments.length === 1
    ) {
      return stringLiteralLike(node.arguments[0]);
    }
  }
  return undefined;
}

function memberAccess(
  expression: ts.Expression,
): { readonly object: ts.Expression; readonly property: string } | undefined {
  const unwrapped = unwrapParens(expression);
  if (ts.isPropertyAccessExpression(unwrapped)) {
    return { object: unwrapped.expression, property: unwrapped.name.text };
  }
  if (ts.isElementAccessExpression(unwrapped)) {
    const literal = stringLiteralLike(unwrapParens(unwrapped.argumentExpression));
    if (literal !== undefined) {
      return { object: unwrapped.expression, property: literal.text };
    }
  }
  return undefined;
}

function isImportMeta(expression: ts.Expression): boolean {
  const unwrapped = unwrapParens(expression);
  return (
    ts.isMetaProperty(unwrapped) &&
    unwrapped.keywordToken === ts.SyntaxKind.ImportKeyword &&
    unwrapped.name.text === 'meta'
  );
}

function isProcessEnv(expression: ts.Expression): boolean {
  const access = memberAccess(expression);
  if (access === undefined || access.property !== 'env') {
    return false;
  }
  const root = unwrapParens(access.object);
  return ts.isIdentifier(root) && root.text === 'process';
}

function isImportMetaEnv(expression: ts.Expression): boolean {
  const access = memberAccess(expression);
  return access !== undefined && access.property === 'env' && isImportMeta(access.object);
}

function isComparedTestEnvAccess(expression: ts.Expression, customNames: ReadonlySet<string>): boolean {
  const access = memberAccess(expression);
  if (access === undefined) {
    return false;
  }
  if (isProcessEnv(access.object) && access.property === 'NODE_ENV') {
    return !customNames.has('NODE_ENV');
  }
  if (isImportMetaEnv(access.object) && access.property === 'MODE') {
    return !customNames.has('MODE');
  }
  return false;
}

function isTestStringLiteral(expression: ts.Expression): boolean {
  const literal = stringLiteralLike(unwrapParens(expression));
  return literal !== undefined && literal.text === 'test';
}

function isTestEnvExpression(node: ts.Node, customNames: ReadonlySet<string>): boolean {
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    const access = memberAccess(node);
    if (access === undefined) {
      return false;
    }
    if (isProcessEnv(access.object)) {
      return PROCESS_TEST_ENV_NAMES.has(access.property) || customNames.has(access.property);
    }
    if (isImportMetaEnv(access.object)) {
      return IMPORT_META_TEST_ENV_NAMES.has(access.property) || customNames.has(access.property);
    }
    return isImportMeta(access.object) && access.property === 'vitest';
  }
  if (ts.isBinaryExpression(node) && TEST_ENV_EQUALITY_OPS.has(node.operatorToken.kind)) {
    return (
      (isComparedTestEnvAccess(node.left, customNames) && isTestStringLiteral(node.right)) ||
      (isTestStringLiteral(node.left) && isComparedTestEnvAccess(node.right, customNames))
    );
  }
  return false;
}

/**
 * Scan one file's added lines for rule-gaming hits.
 */
export function scanAddedSource(
  filePath: string,
  sourceText: string,
  addedLines: ReadonlySet<number>,
  options: ScanAddedSourceOptions,
): Finding[] {
  const extras = options.extras !== false;
  const noSilencing = options.noSilencing !== false;
  const testGlobs = options.testGlobs;
  const testImports = options.testImports !== false;
  const testEnv = options.testEnv !== false;
  const customTestEnvNames = new Set(options.testEnvNames ?? []);
  const repoRoot = options.repoRoot;
  const secrets = options.secrets === true;
  const commentPatterns = options.commentPatterns ?? [];
  const hits: Finding[] = [];
  const needsComments = extras || noSilencing || commentPatterns.length > 0;
  const needsAst = extras || noSilencing || testImports || testEnv;
  if (!needsComments && !needsAst) {
    return hits;
  }

  const kind = scriptKindForPath(filePath);
  if (kind === undefined) {
    return hits;
  }
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, kind);

  if (needsComments) {
    const sourceLines = sourceText.split('\n');
    const commentsByLine = commentsByAddedLine(sourceFile, sourceText, addedLines);
    for (const lineNumber of addedLines) {
      const commentSlices = commentsByLine.get(lineNumber);
      if (commentSlices === undefined) {
        continue;
      }
      const line = sourceLines[lineNumber - 1] ?? '';
      const { secretKind, otherKind } = commentSuppressions(commentSlices);
      const redactLine = secretKind !== undefined;
      const suppression = (secrets ? secretKind : undefined) ?? otherKind;
      if (suppression !== undefined) {
        const message = suppressionMessage(suppression, line, redactLine);
        if (extras) {
          push(hits, filePath, lineNumber, 'suppression', message);
        }
        if (noSilencing) {
          push(hits, filePath, lineNumber, 'no-silencing', message);
        }
      }
      for (const pattern of commentPatterns) {
        const matchedSlice = commentSlices.find((slice) => slice.search(pattern) !== -1);
        if (matchedSlice !== undefined) {
          push(
            hits,
            filePath,
            lineNumber,
            'comment-pattern',
            commentPatternMessage(pattern, matchedSlice, redactLine),
          );
          break;
        }
      }
    }
  }

  if (!needsAst) {
    return hits;
  }
  const visit = (node: ts.Node): void => {
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    const onAdded = addedLines.has(line);
    if (extras) {
      if (isFlaggedCast(node)) {
        const castLine = castAnchorLine(sourceFile, node);
        if (addedLines.has(castLine)) {
          push(hits, filePath, castLine, 'as-cast', node.getText(sourceFile));
        }
      }
      const nonNullLine = ts.isNonNullExpression(node)
        ? firstAddedLineInNode(sourceFile, node, addedLines)
        : 0;
      if (nonNullLine > 0) {
        push(hits, filePath, nonNullLine, 'non-null', node.getText(sourceFile));
      }
      if (onAdded && ts.isExpressionStatement(node) && ts.isVoidExpression(node.expression)) {
        push(hits, filePath, line, 'void-statement', node.getText(sourceFile));
      }
      if (onAdded && ts.isParameter(node) && ts.isIdentifier(node.name) && node.name.text.startsWith('_')) {
        push(hits, filePath, line, 'underscore-param', node.name.text);
      }
    }
    if (noSilencing && onAdded) {
      if (isBareVoidIdentifierStatement(node)) {
        push(hits, filePath, line, 'no-silencing', node.getText(sourceFile));
      }
      const underscore = isSilencingUnderscoreBinding(node);
      if (underscore !== undefined) {
        push(hits, filePath, line, 'no-silencing', underscore);
      }
    }
    if (testImports) {
      const specifierNode = importSpecifierNode(node);
      if (specifierNode !== undefined) {
        const specifierLine =
          sourceFile.getLineAndCharacterOfPosition(specifierNode.getStart(sourceFile)).line + 1;
        if (addedLines.has(specifierLine)) {
          const message = testImportMessage(filePath, specifierNode.text, testGlobs, repoRoot);
          if (message !== undefined) {
            push(hits, filePath, specifierLine, 'test-import', message);
          }
        }
      }
    }
    if (testEnv && onAdded && isTestEnvExpression(node, customTestEnvNames)) {
      push(hits, filePath, line, 'test-env', node.getText(sourceFile));
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return hits;
}

export function runLineChecks(
  repoRoot: string,
  scope: DiffScope,
  options: LineCheckOptions,
): Result<Finding[]> {
  const extras = options.extras !== false;
  const allowSilencing = options.allowSilencing ?? [];
  const allowTestImports = options.allowTestImports ?? [];
  const testEnvNames = options.testEnvNames ?? [];
  const testGlobs = options.testGlobs;
  const secrets = options.secrets === true;
  const commentPatterns = options.commentPatterns ?? [];
  const hits: Finding[] = [];
  for (const [filePath, addedLines] of scope.addedLines) {
    if (addedLines.size === 0) {
      continue;
    }
    const isSource = SOURCE_FILE_EXT_RE.test(filePath);
    const isNonTestSource = isSource && !isTestFile(filePath, testGlobs);
    const extrasOn = extras && isSource;
    const noSilencingOn =
      NO_SILENCING_FILE_EXT_RE.test(filePath) && !matchesAnyGlob(filePath, allowSilencing);
    const testImportsOn = isNonTestSource && !matchesAnyGlob(filePath, allowTestImports);
    const testEnvOn = isNonTestSource;
    const commentPatternsOn = commentPatterns.length > 0 && isSource;
    if (!extrasOn && !noSilencingOn && !testImportsOn && !testEnvOn && !commentPatternsOn) {
      continue;
    }
    const abs = path.join(repoRoot, filePath);
    let sourceText: string;
    try {
      sourceText = fs.readFileSync(abs, 'utf8');
    } catch (cause) {
      return err(`cannot read ${filePath}: ${errorMessage(cause)}`);
    }
    hits.push(...scanAddedSource(filePath, sourceText, addedLines, {
      extras: extrasOn,
      noSilencing: noSilencingOn,
      testImports: testImportsOn,
      testEnv: testEnvOn,
      testEnvNames,
      testGlobs,
      repoRoot,
      secrets,
      commentPatterns,
    }));
  }
  return ok(hits);
}
