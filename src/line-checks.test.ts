import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  runLineChecks,
  scanAddedSource,
  type ScanAddedSourceOptions,
} from './line-checks.js';
import { createMergeBaseSession, lineChecksStep } from './steps.js';
import { DEFAULT_TEST_GLOBS, type DiffScope } from './types.js';
import { commandResult, parseTestConfig } from '../test/helpers/gate-test.js';

const DEFAULT_SCAN_OPTIONS = { testGlobs: DEFAULT_TEST_GLOBS } as const;

function addedFileScope(file: string): DiffScope {
  return {
    baseRef: 'main',
    mergeBaseSha: 'a',
    changedFiles: new Set([file]),
    addedLines: new Map([[file, new Set([1])]]),
    renamedFrom: new Map(),
  };
}

describe('scanAddedSource', () => {
  it('flags a type assertion on an added line', () => {
    const hits = scanAddedSource('src/a.ts', 'const value = input as number;\n', new Set([1]), DEFAULT_SCAN_OPTIONS);
    expect(hits.some((hit) => hit.rule === 'as-cast')).toBe(true);
  });

  it('does not flag a const assertion', () => {
    const hits = scanAddedSource('src/a.ts', 'const value = { ok: true } as const;\n', new Set([1]), DEFAULT_SCAN_OPTIONS);
    expect(hits.filter((hit) => hit.rule === 'as-cast')).toEqual([]);
  });

  it('does not flag an import rename', () => {
    const hits = scanAddedSource('src/a.ts', "import { foo as bar } from 'mod';\n", new Set([1]), DEFAULT_SCAN_OPTIONS);
    expect(hits.filter((hit) => hit.rule === 'as-cast')).toEqual([]);
  });

  it('flags a postfix non-null assertion', () => {
    const hits = scanAddedSource('src/a.ts', 'const value = input!.name;\n', new Set([1]), DEFAULT_SCAN_OPTIONS);
    expect(hits.some((hit) => hit.rule === 'non-null')).toBe(true);
  });

  it('does not flag inequality or logical not', () => {
    const hits = scanAddedSource(
      'src/a.ts',
      'const a = input !== other;\nconst b = input != other;\nconst c = !input;\n',
      new Set([1, 2, 3]),
      DEFAULT_SCAN_OPTIONS,
    );
    expect(hits.filter((hit) => hit.rule === 'non-null')).toEqual([]);
  });

  it('flags a suppression comment on an added line', () => {
    const hits = scanAddedSource(
      'src/a.ts',
      '// eslint-disable-next-line no-console\nconsole.log(1);\n',
      new Set([1]),
      DEFAULT_SCAN_OPTIONS,
    );
    expect(hits.some((hit) => hit.rule === 'suppression')).toBe(true);
  });

  it('does not flag a suppression token inside a string', () => {
    const hits = scanAddedSource(
      'src/a.ts',
      "const source = '// eslint-disable-next-line no-console';\n",
      new Set([1]),
      DEFAULT_SCAN_OPTIONS,
    );
    expect(hits.filter((hit) => hit.rule === 'suppression')).toEqual([]);
  });

  it('flags a void statement', () => {
    const hits = scanAddedSource('src/a.ts', 'void unused;\n', new Set([1]), DEFAULT_SCAN_OPTIONS);
    expect(hits.some((hit) => hit.rule === 'void-statement')).toBe(true);
  });

  it('does not flag void 0 in an expression', () => {
    const hits = scanAddedSource('src/a.ts', 'const x = void 0;\n', new Set([1]), DEFAULT_SCAN_OPTIONS);
    expect(hits.filter((hit) => hit.rule === 'void-statement')).toEqual([]);
  });

  it('flags an underscore param', () => {
    const hits = scanAddedSource(
      'src/a.ts',
      'function take(_unused: number) { return 1; }\n',
      new Set([1]),
      DEFAULT_SCAN_OPTIONS,
    );
    expect(hits.some((hit) => hit.rule === 'underscore-param')).toBe(true);
  });

  it('flags ts-ignore in a comment and an angle-bracket assertion', () => {
    const ignoreHits = scanAddedSource('src/a.ts', '// @ts-ignore\nconst n = 1;\n', new Set([1]), DEFAULT_SCAN_OPTIONS);
    expect(ignoreHits.some((hit) => hit.rule === 'suppression')).toBe(true);
    const angle = scanAddedSource('src/a.ts', 'const value = <number>input;\n', new Set([1]), DEFAULT_SCAN_OPTIONS);
    expect(angle.some((hit) => hit.rule === 'as-cast')).toBe(true);
  });

  function asCastHits(source: string, addedLines: ReadonlySet<number>) {
    return scanAddedSource('src/a.ts', source, addedLines, DEFAULT_SCAN_OPTIONS).filter(
      (hit) => hit.rule === 'as-cast',
    );
  }

  it('does not flag findings on lines that were not added', () => {
    expect(asCastHits('const value = input as number;\nconst ok = 1;\n', new Set([2]))).toEqual([]);
  });

  it('does not flag a pre-existing multi-line as-cast when only an inner line was added', () => {
    expect(asCastHits('const value = {\n  extra: 1,\n} as Config;\n', new Set([2]))).toEqual([]);
  });

  it('flags a multi-line as-cast only on the added type line', () => {
    expect(asCastHits('const value = {\n  extra: 1,\n} as Config;\n', new Set([3])).some((hit) => hit.line === 3)).toBe(
      true,
    );
  });

  it('flags an angle-bracket assertion in a .cts file', () => {
    const hits = scanAddedSource('src/a.cts', 'const value = <number>input;\n', new Set([1]), DEFAULT_SCAN_OPTIONS);
    expect(hits.some((hit) => hit.rule === 'as-cast')).toBe(true);
  });
});

describe('runLineChecks', () => {
  it('scans files from a diff scope', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-lines-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'));
      fs.writeFileSync(path.join(dir, 'src/a.ts'), 'export const n = (x: unknown) => x as number;\n');
      const scope = addedFileScope('src/a.ts');
      const hits = runLineChecks(dir, scope, DEFAULT_SCAN_OPTIONS);
      expect(hits.ok).toBe(true);
      if (hits.ok) {
        expect(hits.value.some((hit) => hit.rule === 'as-cast')).toBe(true);
      }
      const missing: DiffScope = {
        ...scope,
        changedFiles: new Set(['src/missing.ts']),
        addedLines: new Map([['src/missing.ts', new Set([1])]]),
      };
      const unread = runLineChecks(dir, missing, DEFAULT_SCAN_OPTIONS);
      expect(unread.ok).toBe(false);
      if (!unread.ok) {
        expect(unread.error).toMatch(/cannot read src\/missing\.ts/);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('multi-line block comment suppressions and .mts/.cts no-silencing', () => {
  function blockSuppressionHits(
    source: string,
    addedLines: ReadonlySet<number>,
    options: Partial<ScanAddedSourceOptions> = {},
  ) {
    return scanAddedSource('src/a.ts', source, addedLines, {
      testGlobs: DEFAULT_TEST_GLOBS,
      ...options,
    }).filter((hit) => hit.rule === 'suppression' || hit.rule === 'no-silencing');
  }

  it('CONTRACT: flags every SUPPRESSION_RE directive on an added middle line (no leading *) of a multi-line block comment', () => {
    const cases: ReadonlyArray<{ readonly label: string; readonly lineText: string; readonly expectedMessage: string }> =
      [
        {
          label: 'eslint-disable',
          lineText: '  eslint-disable-next-line no-console',
          expectedMessage: 'eslint-disable-next-line no-console',
        },
        { label: '@ts-ignore', lineText: '  @ts-ignore', expectedMessage: '@ts-ignore' },
        {
          label: '@ts-expect-error',
          lineText: '  @ts-expect-error legacy',
          expectedMessage: '@ts-expect-error legacy',
        },
        { label: '@ts-nocheck', lineText: '  @ts-nocheck', expectedMessage: '@ts-nocheck' },
        {
          label: 'secretlint-disable',
          lineText: '  secretlint-disable-next-line',
          expectedMessage: 'secretlint-disable',
        },
        { label: 'gitleaks:allow', lineText: '  gitleaks:allow', expectedMessage: 'gitleaks:allow' },
      ];
    for (const item of cases) {
      const source = `/*\n  note\n${item.lineText}\n*/\nconst x = 1;\n`;
      const hits = blockSuppressionHits(source, new Set([3]), { secrets: true });
      expect(hits, item.label).toEqual([
        { step: 'line-checks', file: 'src/a.ts', line: 3, rule: 'suppression', message: item.expectedMessage },
        { step: 'line-checks', file: 'src/a.ts', line: 3, rule: 'no-silencing', message: item.expectedMessage },
      ]);
    }
  });

  it('CONTRACT: flags a suppression directive on the line immediately after /*, on the closing line, and in JSDoc without *', () => {
    const afterOpener = blockSuppressionHits('/*\neslint-disable\n*/\n', new Set([2]));
    expect(afterOpener).toEqual([
      { step: 'line-checks', file: 'src/a.ts', line: 2, rule: 'suppression', message: 'eslint-disable' },
      { step: 'line-checks', file: 'src/a.ts', line: 2, rule: 'no-silencing', message: 'eslint-disable' },
    ]);

    const closingLine = blockSuppressionHits('/*\n  note\n  @ts-ignore */\nconst x = 1;\n', new Set([3]));
    expect(closingLine).toEqual([
      { step: 'line-checks', file: 'src/a.ts', line: 3, rule: 'suppression', message: '@ts-ignore */' },
      { step: 'line-checks', file: 'src/a.ts', line: 3, rule: 'no-silencing', message: '@ts-ignore */' },
    ]);

    const jsdocNoStar = blockSuppressionHits('/**\n  @ts-expect-error\n*/\nconst x = 1;\n', new Set([2]));
    expect(jsdocNoStar).toEqual([
      { step: 'line-checks', file: 'src/a.ts', line: 2, rule: 'suppression', message: '@ts-expect-error' },
      { step: 'line-checks', file: 'src/a.ts', line: 2, rule: 'no-silencing', message: '@ts-expect-error' },
    ]);
  });

  it('GUARD: does not flag directives inside strings, template literals, or regex literals', () => {
    const lines = [
      "const a = '// eslint-disable-next-line no-console';",
      'const b = "/* @ts-ignore */";',
      'const c = `// @ts-expect-error`;',
      'const d = `prefix ${x} // @ts-nocheck /* eslint-disable */`;',
      'const e = `',
      '  eslint-disable',
      '`;',
      'const f = /\\/\\/ eslint-disable/;',
      'const g = /\\/\\* @ts-ignore \\*\\//;',
    ];
    const added = new Set([...lines.keys()].map((index) => index + 1));
    expect(blockSuppressionHits(`${lines.join('\n')}\n`, added, { secrets: true })).toEqual([]);
  });

  it('CONTRACT: does not flag // or /* directives inside multi-line template literals or unescaped regex literals', () => {
    const source = [
      'const tpl = `',
      '// eslint-disable',
      '/* @ts-ignore */',
      '`;',
      'const re = / /* @ts-expect-error */ /;',
    ].join('\n') + '\n';
    expect(blockSuppressionHits(source, new Set([1, 2, 3, 4, 5]), { secrets: true })).toEqual([]);
  });

  it('GUARD: keeps existing single-line // and /* */ suppression behavior', () => {
    const singleLine = blockSuppressionHits('// eslint-disable-next-line no-console\nconsole.log(1);\n', new Set([1]));
    expect(singleLine).toEqual([
      {
        step: 'line-checks',
        file: 'src/a.ts',
        line: 1,
        rule: 'suppression',
        message: '// eslint-disable-next-line no-console',
      },
      {
        step: 'line-checks',
        file: 'src/a.ts',
        line: 1,
        rule: 'no-silencing',
        message: '// eslint-disable-next-line no-console',
      },
    ]);

    const inlineBlock = blockSuppressionHits('const x = 1; /* @ts-ignore */\n', new Set([1]));
    expect(inlineBlock).toEqual([
      {
        step: 'line-checks',
        file: 'src/a.ts',
        line: 1,
        rule: 'suppression',
        message: 'const x = 1; /* @ts-ignore */',
      },
      {
        step: 'line-checks',
        file: 'src/a.ts',
        line: 1,
        rule: 'no-silencing',
        message: 'const x = 1; /* @ts-ignore */',
      },
    ]);

    const jsdocStar = blockSuppressionHits('/**\n * @ts-nocheck\n */\nconst x = 1;\n', new Set([2]));
    expect(jsdocStar).toEqual([
      { step: 'line-checks', file: 'src/a.ts', line: 2, rule: 'suppression', message: '* @ts-nocheck' },
      { step: 'line-checks', file: 'src/a.ts', line: 2, rule: 'no-silencing', message: '* @ts-nocheck' },
    ]);
  });

  it('CONTRACT: applies no-silencing to .mts and .cts files and honors allowSilencing globs', async () => {
    await withTempFiles(
      'gate-mts-cts-nosilence-',
      {
        'src/a.mts': 'void unused;\n/*\n  eslint-disable\n*/\n',
        'src/b.cts': 'const _ignored = 1;\n/*\n  @ts-ignore\n*/\n',
        'src/generated/a.mts': 'void unused;\n/*\n  eslint-disable\n*/\n',
        'src/generated/b.cts': 'const _ignored = 1;\n/*\n  @ts-ignore\n*/\n',
      },
      async (dir) => {
        const activeScope: DiffScope = {
          baseRef: 'main',
          mergeBaseSha: 'a',
          changedFiles: new Set(['src/a.mts', 'src/b.cts']),
          addedLines: new Map([
            ['src/a.mts', new Set([1, 3])],
            ['src/b.cts', new Set([1, 3])],
          ]),
          renamedFrom: new Map(),
        };
        const active = runLineChecks(dir, activeScope, { extras: false, testGlobs: DEFAULT_TEST_GLOBS });
        expect(active.ok).toBe(true);
        if (active.ok) {
          expect(active.value).toEqual([
            { step: 'line-checks', file: 'src/a.mts', line: 3, rule: 'no-silencing', message: 'eslint-disable' },
            { step: 'line-checks', file: 'src/a.mts', line: 1, rule: 'no-silencing', message: 'void unused;' },
            { step: 'line-checks', file: 'src/b.cts', line: 3, rule: 'no-silencing', message: '@ts-ignore' },
            { step: 'line-checks', file: 'src/b.cts', line: 1, rule: 'no-silencing', message: '_ignored' },
          ]);
        }

        const exemptScope: DiffScope = {
          baseRef: 'main',
          mergeBaseSha: 'a',
          changedFiles: new Set(['src/generated/a.mts', 'src/generated/b.cts']),
          addedLines: new Map([
            ['src/generated/a.mts', new Set([1, 3])],
            ['src/generated/b.cts', new Set([1, 3])],
          ]),
          renamedFrom: new Map(),
        };
        const exempt = runLineChecks(dir, exemptScope, {
          extras: false,
          allowSilencing: ['src/generated/**'],
          testGlobs: DEFAULT_TEST_GLOBS,
        });
        expect(exempt).toEqual({ ok: true, value: [] });
      },
    );
  });

  it('CONTRACT: redacts secret-scanner suppression lines inside multi-line block comments to the kind only', () => {
    const secret = 'fake-block-secret-do-not-print-42';
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly source: string;
      readonly line: number;
      readonly secrets: boolean;
      readonly expectedKind: string;
    }> = [
      {
        label: 'secretlint-disable middle line',
        source: `/*\n  const token = '${secret}'; secretlint-disable-line\n*/\n`,
        line: 2,
        secrets: true,
        expectedKind: 'secretlint-disable',
      },
      {
        label: 'gitleaks:allow middle line',
        source: `/*\n  const token = '${secret}'; gitleaks:allow\n*/\n`,
        line: 2,
        secrets: true,
        expectedKind: 'gitleaks:allow',
      },
      {
        label: 'mixed eslint-disable and gitleaks:allow with secrets off',
        source: `/*\n  const token = '${secret}'; eslint-disable gitleaks:allow\n*/\n`,
        line: 2,
        secrets: false,
        expectedKind: 'eslint-disable',
      },
      {
        label: 'closing line with secret outside comment',
        source: `/*\n  note\n  gitleaks:allow */ const token = '${secret}';\n`,
        line: 3,
        secrets: true,
        expectedKind: 'gitleaks:allow',
      },
    ];
    for (const item of cases) {
      const hits = blockSuppressionHits(item.source, new Set([item.line]), { secrets: item.secrets });
      expect(hits, item.label).toEqual([
        { step: 'line-checks', file: 'src/a.ts', line: item.line, rule: 'suppression', message: item.expectedKind },
        { step: 'line-checks', file: 'src/a.ts', line: item.line, rule: 'no-silencing', message: item.expectedKind },
      ]);
      expect(hits.every((hit) => !hit.message.includes(secret)), item.label).toBe(true);
    }
  });

  it('GUARD: reports only added lines and does not flag an untouched directive inside a newly opened block comment', () => {
    const source = '/*\n  eslint-disable\n * @ts-ignore\n*/\nconst x = 1;\n';
    expect(blockSuppressionHits(source, new Set([1]))).toEqual([]);
    expect(blockSuppressionHits(source, new Set([1, 4]))).toEqual([]);
    expect(blockSuppressionHits(source, new Set([5]))).toEqual([]);
  });

  it('GUARD: preserves commentPatterns matching, redaction, and string ignoring when extras and noSilencing are off', () => {
    const pattern = new RegExp('FIXME:\\s*\\w+');
    const options: ScanAddedSourceOptions = {
      extras: false,
      noSilencing: false,
      testImports: false,
      testEnv: false,
      testGlobs: DEFAULT_TEST_GLOBS,
      commentPatterns: [pattern],
    };

    const matched = scanAddedSource('src/a.ts', 'const x = 1; // FIXME: clean up   \n', new Set([1]), options);
    expect(matched).toEqual([
      {
        step: 'line-checks',
        file: 'src/a.ts',
        line: 1,
        rule: 'comment-pattern',
        message: 'matches /FIXME:\\s*\\w+/: // FIXME: clean up',
      },
    ]);

    const redacted = scanAddedSource(
      'src/a.ts',
      "const token = 'secret-cp'; // gitleaks:allow FIXME: clean up\n",
      new Set([1]),
      options,
    );
    expect(redacted).toEqual([
      {
        step: 'line-checks',
        file: 'src/a.ts',
        line: 1,
        rule: 'comment-pattern',
        message: 'matches /FIXME:\\s*\\w+/',
      },
    ]);

    expect(
      scanAddedSource('src/a.ts', "// FIXME: old\nconst s = '// FIXME: string';\n", new Set([2]), options),
    ).toEqual([]);
  });
});

describe('no-silencing', () => {
  it('flags a bare void-identifier statement and not a void call', () => {
    const ident = scanAddedSource('src/a.ts', 'void unused;\n', new Set([1]), {
      extras: false,
      testGlobs: DEFAULT_TEST_GLOBS,
    });
    expect(ident.some((hit) => hit.rule === 'no-silencing')).toBe(true);
    const call = scanAddedSource('src/a.ts', 'void load();\n', new Set([1]), {
      extras: false,
      testGlobs: DEFAULT_TEST_GLOBS,
    });
    expect(call.filter((hit) => hit.rule === 'no-silencing')).toEqual([]);
  });

  it('flags new eslint-disable and ts-ignore comments', () => {
    const disable = scanAddedSource(
      'src/a.ts',
      '// eslint-disable-next-line no-console\nconsole.log(1);\n',
      new Set([1]),
      { extras: false, testGlobs: DEFAULT_TEST_GLOBS },
    );
    expect(disable.some((hit) => hit.rule === 'no-silencing' && hit.line === 1)).toBe(true);
    const ignore = scanAddedSource('src/a.ts', '// @ts-expect-error leftover\nconst n = 1;\n', new Set([1]), {
      extras: false,
      testGlobs: DEFAULT_TEST_GLOBS,
    });
    expect(ignore.some((hit) => hit.rule === 'no-silencing')).toBe(true);
  });

  it('flags underscore parameters and const declarations, not object shorthand', () => {
    const noExtras = { extras: false, testGlobs: DEFAULT_TEST_GLOBS } as const;
    const param = scanAddedSource('src/a.ts', 'function take(_unused: number) { return 1; }\n', new Set([1]), noExtras);
    expect(param.some((hit) => hit.rule === 'no-silencing' && hit.message === '_unused')).toBe(true);
    const decl = scanAddedSource('src/a.ts', 'const _ignored = 1;\n', new Set([1]), noExtras);
    expect(decl.some((hit) => hit.rule === 'no-silencing' && hit.message === '_ignored')).toBe(true);
    const shorthand = scanAddedSource('src/a.ts', 'const { _id } = row;\n', new Set([1]), noExtras);
    expect(shorthand.filter((hit) => hit.rule === 'no-silencing')).toEqual([]);
    const rename = scanAddedSource('src/a.ts', 'const { used: _unused } = row;\n', new Set([1]), noExtras);
    expect(rename.some((hit) => hit.rule === 'no-silencing' && hit.message === '_unused')).toBe(true);
    const method = scanAddedSource('src/a.ts', 'class C { _priv() { return 1; } }\n', new Set([1]), noExtras);
    expect(method.filter((hit) => hit.rule === 'no-silencing')).toEqual([]);
    const lodash = scanAddedSource('src/a.ts', "import _ from 'lodash';\n", new Set([1]), noExtras);
    expect(lodash.filter((hit) => hit.rule === 'no-silencing')).toEqual([]);
  });

  it('honors allowSilencing globs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-nosilence-'));
    try {
      fs.mkdirSync(path.join(dir, 'src/generated'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/generated/a.ts'), 'void unused;\n');
      const genScope = addedFileScope('src/generated/a.ts');
      const skipped = runLineChecks(dir, genScope, {
        extras: false,
        allowSilencing: ['src/generated/**'],
        testGlobs: DEFAULT_TEST_GLOBS,
      });
      expect(skipped.ok).toBe(true);
      if (skipped.ok) {
        expect(skipped.value).toEqual([]);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('secret-scanner suppressions', () => {
  const forms: ReadonlyArray<{ name: string; kind: string; source: string }> = [
    { name: 'secretlint-disable', kind: 'secretlint-disable', source: '// secretlint-disable\nconst x = 1;\n' },
    {
      name: 'secretlint-disable-line',
      kind: 'secretlint-disable',
      source: "const token = 'leaked-value'; // secretlint-disable-line\n",
    },
    {
      name: 'secretlint-disable-next-line',
      kind: 'secretlint-disable',
      source: '// secretlint-disable-next-line\nconst x = 1;\n',
    },
    {
      name: 'gitleaks:allow',
      kind: 'gitleaks:allow',
      source: "const token = 'leaked-value'; // gitleaks:allow\n",
    },
  ];

  function suppressionHits(source: string, addedLines: ReadonlySet<number>, secrets: boolean) {
    return scanAddedSource('src/a.ts', source, addedLines, {
      secrets,
      testGlobs: DEFAULT_TEST_GLOBS,
    }).filter((hit) => hit.rule === 'suppression' || hit.rule === 'no-silencing');
  }

  for (const form of forms) {
    it(`flags added ${form.name} when secrets is on, naming only the kind`, () => {
      const hits = suppressionHits(form.source, new Set([1]), true);
      expect(hits).toEqual([
        { step: 'line-checks', file: 'src/a.ts', line: 1, rule: 'suppression', message: form.kind },
        { step: 'line-checks', file: 'src/a.ts', line: 1, rule: 'no-silencing', message: form.kind },
      ]);
    });

    it(`does not flag added ${form.name} when secrets is off`, () => {
      expect(suppressionHits(form.source, new Set([1]), false)).toEqual([]);
    });
  }

  it('does not flag a secretlint-disable comment on an unchanged line', () => {
    const source = '// secretlint-disable\nconst x = 1;\n';
    expect(suppressionHits(source, new Set([2]), true)).toEqual([]);
  });

  it('still flags eslint-disable when secrets is on', () => {
    const hits = scanAddedSource('src/a.ts', '// eslint-disable-next-line no-console\nconsole.log(1);\n', new Set([1]), {
      secrets: true,
      testGlobs: DEFAULT_TEST_GLOBS,
    });
    expect(hits.some((hit) => hit.rule === 'suppression')).toBe(true);
  });

  const mixedOrders: ReadonlyArray<{ name: string; source: string }> = [
    {
      name: 'gitleaks:allow before eslint-disable',
      source: "const token = 'leaked-value'; // gitleaks:allow eslint-disable-line x\n",
    },
    {
      name: 'eslint-disable before gitleaks:allow',
      source: "const token = 'leaked-value'; // eslint-disable-line x gitleaks:allow\n",
    },
  ];

  function expectRedactedSuppressionHits(
    hits: ReturnType<typeof scanAddedSource>,
    kind: string,
    secretToken: string,
    source: string,
  ): void {
    expect(hits).toEqual([
      { step: 'line-checks', file: 'src/a.ts', line: 1, rule: 'suppression', message: kind },
      { step: 'line-checks', file: 'src/a.ts', line: 1, rule: 'no-silencing', message: kind },
    ]);
    expect(hits.every((hit) => !hit.message.includes(secretToken))).toBe(true);
    expect(hits.every((hit) => hit.message !== source.trim())).toBe(true);
  }

  for (const form of mixedOrders) {
    it(`names only the secret kind for ${form.name} when secrets is on`, () => {
      const hits = suppressionHits(form.source, new Set([1]), true);
      expectRedactedSuppressionHits(hits, 'gitleaks:allow', 'leaked-value', form.source);
    });

    it(`still flags eslint-disable for ${form.name} when secrets is off, naming only the kind`, () => {
      const hits = suppressionHits(form.source, new Set([1]), false);
      expectRedactedSuppressionHits(hits, 'eslint-disable', 'leaked-value', form.source);
    });
  }

  it('omits a fake token from every finding when gitleaks:allow or secretlint-disable shares a line with eslint-disable and secrets is off', () => {
    const fakeToken = 'fake-token-do-not-print-12345';
    const sources = [
      `const token = '${fakeToken}'; // gitleaks:allow eslint-disable-line no-unused-vars\n`,
      `const token = '${fakeToken}'; // secretlint-disable-line eslint-disable-line no-unused-vars\n`,
    ];
    for (const source of sources) {
      const hits = scanAddedSource('src/a.ts', source, new Set([1]), {
        secrets: false,
        testGlobs: DEFAULT_TEST_GLOBS,
      });
      expectRedactedSuppressionHits(hits, 'eslint-disable', fakeToken, source);
    }
  });
});

describe('commentPatterns', () => {
  it('flags a new matching comment naming the matched pattern and trimmed comment', () => {
    const pattern = new RegExp('FIXME:\\s*\\w+');
    const hits = scanAddedSource(
      'src/a.ts',
      'const x = 1; // FIXME: clean up   \n',
      new Set([1]),
      { extras: false, testGlobs: DEFAULT_TEST_GLOBS, commentPatterns: [pattern] },
    );
    expect(hits).toEqual([
      {
        step: 'line-checks',
        file: 'src/a.ts',
        line: 1,
        rule: 'comment-pattern',
        message: 'matches /FIXME:\\s*\\w+/: // FIXME: clean up',
      },
    ]);
  });

  it('redacts comment text on lines carrying a secret suppression', () => {
    const fakeToken = 'fake-token-do-not-print-98765';
    const pattern = new RegExp('\\bPhase \\d+\\b');
    const sources = [
      `const token = '${fakeToken}'; // gitleaks:allow Phase 1 ${fakeToken}\n`,
      `const token = '${fakeToken}'; // secretlint-disable-line Phase 1 ${fakeToken}\n`,
    ];
    for (const source of sources) {
      for (const secrets of [true, false]) {
        const hits = scanAddedSource('src/a.ts', source, new Set([1]), {
          extras: false,
          secrets,
          testGlobs: DEFAULT_TEST_GLOBS,
          commentPatterns: [pattern],
        });
        expect(hits.filter((hit) => hit.rule === 'comment-pattern')).toEqual([
          {
            step: 'line-checks',
            file: 'src/a.ts',
            line: 1,
            rule: 'comment-pattern',
            message: 'matches /\\bPhase \\d+\\b/',
          },
        ]);
        expect(hits.every((hit) => !hit.message.includes(fakeToken))).toBe(true);
      }
    }
  });

  it('does not flag a matching comment on an unchanged pre-existing line', () => {
    const source = '// FIXME: old note\nconst ok = 1;\n';
    const hits = scanAddedSource('src/a.ts', source, new Set([2]), {
      extras: false,
      testGlobs: DEFAULT_TEST_GLOBS,
      commentPatterns: [new RegExp('FIXME')],
    });
    expect(hits).toEqual([]);
  });

  it('does not flag a string literal containing matching text', () => {
    const source = "const msg = '// FIXME: inside string';\nconst plain = 'FIXME';\n";
    const hits = scanAddedSource('src/a.ts', source, new Set([1, 2]), {
      extras: false,
      testGlobs: DEFAULT_TEST_GLOBS,
      commentPatterns: [new RegExp('FIXME')],
    });
    expect(hits).toEqual([]);
  });

  it('does nothing when commentPatterns is empty', () => {
    const hits = scanAddedSource('src/a.ts', '// FIXME: ignored when empty\n', new Set([1]), {
      extras: false,
      testGlobs: DEFAULT_TEST_GLOBS,
      commentPatterns: [],
    });
    expect(hits).toEqual([]);
  });

  it('runs on test files and .mts files even when extras and silencing checks are off', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-comment-patterns-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'));
      fs.writeFileSync(path.join(dir, 'src/foo.test.ts'), '// WORKAROUND: temporary\n');
      fs.writeFileSync(path.join(dir, 'src/helper.mts'), '// WORKAROUND: temporary\n');
      fs.writeFileSync(path.join(dir, 'README.md'), '// WORKAROUND: doc example\n');
      const scope: DiffScope = {
        baseRef: 'main',
        mergeBaseSha: 'a',
        changedFiles: new Set(['src/foo.test.ts', 'src/helper.mts', 'README.md']),
        addedLines: new Map([
          ['src/foo.test.ts', new Set([1])],
          ['src/helper.mts', new Set([1])],
          ['README.md', new Set([1])],
        ]),
        renamedFrom: new Map(),
      };
      const result = runLineChecks(dir, scope, {
        extras: false,
        allowSilencing: ['**/*.test.ts', '**/*.mts'],
        testGlobs: DEFAULT_TEST_GLOBS,
        commentPatterns: [new RegExp('WORKAROUND')],
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value).toEqual([
          {
            step: 'line-checks',
            file: 'src/foo.test.ts',
            line: 1,
            rule: 'comment-pattern',
            message: 'matches /WORKAROUND/: // WORKAROUND: temporary',
          },
          {
            step: 'line-checks',
            file: 'src/helper.mts',
            line: 1,
            rule: 'comment-pattern',
            message: 'matches /WORKAROUND/: // WORKAROUND: temporary',
          },
        ]);
      }
      const empty = runLineChecks(dir, addedFileScope('src/missing.test.mts'), {
        extras: false,
        allowSilencing: ['**/*.test.mts'],
        testGlobs: DEFAULT_TEST_GLOBS,
        commentPatterns: [],
      });
      expect(empty).toEqual({ ok: true, value: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function ruleHits(
  rule: string,
  filePath: string,
  sourceText: string,
  addedLines: ReadonlySet<number>,
  options: Partial<ScanAddedSourceOptions> = {},
) {
  return scanAddedSource(filePath, sourceText, addedLines, {
    extras: false,
    noSilencing: false,
    testGlobs: DEFAULT_TEST_GLOBS,
    ...options,
  }).filter((hit) => hit.rule === rule);
}

async function withTempFiles(
  prefix: string,
  files: Readonly<Record<string, string>>,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content);
    }
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function expectTestGlobSkipping(
  prefix: string,
  rule: string,
  source: string,
  expectedHitsWhenActive: number,
): Promise<void> {
  await withTempFiles(
    prefix,
    {
      'src/a.test.ts': source,
      'src/__tests__/x.ts': source,
      'vitest.config.ts': source,
      'src/fixtures/seed.ts': source,
    },
    async (dir) => {
      const cases: ReadonlyArray<{
        readonly file: string;
        readonly testGlobs: readonly string[];
        readonly count: number;
      }> = [
        { file: 'src/a.test.ts', testGlobs: DEFAULT_TEST_GLOBS, count: 0 },
        { file: 'src/__tests__/x.ts', testGlobs: DEFAULT_TEST_GLOBS, count: 0 },
        { file: 'vitest.config.ts', testGlobs: DEFAULT_TEST_GLOBS, count: 0 },
        { file: 'src/fixtures/seed.ts', testGlobs: ['src/fixtures/**'], count: 0 },
        { file: 'src/a.test.ts', testGlobs: ['src/fixtures/**'], count: expectedHitsWhenActive },
        { file: 'src/a.test.ts', testGlobs: [], count: expectedHitsWhenActive },
      ];
      for (const item of cases) {
        const result = runLineChecks(dir, addedFileScope(item.file), {
          extras: false,
          testGlobs: item.testGlobs,
        });
        expect(result.ok, item.file).toBe(true);
        if (result.ok) {
          expect(result.value.filter((hit) => hit.rule === rule), item.file).toHaveLength(item.count);
        }
      }
    },
  );
}

function stepFindings(result: Awaited<ReturnType<typeof lineChecksStep.run>>) {
  return result.kind === 'fail' ? result.findings : [];
}

function runLineChecksStep(
  dir: string,
  config: ReturnType<typeof parseTestConfig>,
  file: string,
) {
  const scope = addedFileScope(file);
  return lineChecksStep.run({
    cwd: dir,
    tmpDir: dir,
    config,
    scope,
    runCommand: async () => commandResult(),
    env: {},
    mergeBase: createMergeBaseSession({ cwd: dir, mergeBaseSha: scope.mergeBaseSha, tmpDir: dir }),
  });
}

function testImportHits(
  filePath: string,
  sourceText: string,
  addedLines: ReadonlySet<number>,
  options: Partial<ScanAddedSourceOptions> = {},
) {
  return ruleHits('test-import', filePath, sourceText, addedLines, options);
}

describe('test-import', () => {
  it('flags added static imports, re-exports, require, and dynamic import of test frameworks', () => {
    const cases: ReadonlyArray<{ label: string; source: string; expected: string }> = [
      { label: 'named import', source: "import { describe } from 'vitest';\n", expected: '"vitest"' },
      { label: 'subpath import', source: "import { defineConfig } from 'vitest/config';\n", expected: '"vitest/config"' },
      { label: 'type import', source: "import type { Mock } from 'vitest';\n", expected: '"vitest"' },
      { label: 'import equals require', source: "import v = require('vitest');\n", expected: '"vitest"' },
      { label: 'import type node', source: "type M = import('vitest').Mock;\n", expected: '"vitest"' },
      { label: 'export from', source: "export { expect } from 'chai';\n", expected: '"chai"' },
      { label: 'export star', source: "export * from 'sinon';\n", expected: '"sinon"' },
      { label: 'require', source: "const j = require('jest');\n", expected: '"jest"' },
      { label: 'dynamic import', source: "const m = await import('mocha');\n", expected: '"mocha"' },
      { label: 'template literal require', source: 'const t = require(`node:test`);\n', expected: '"node:test"' },
      { label: '@jest scope', source: "import { jest } from '@jest/globals';\n", expected: '"@jest/globals"' },
      { label: '@testing-library scope', source: "import { render } from '@testing-library/react';\n", expected: '"@testing-library/react"' },
      { label: 'jasmine', source: "import 'jasmine';\n", expected: '"jasmine"' },
      { label: 'ava', source: "import test from 'ava';\n", expected: '"ava"' },
      { label: 'msw/node', source: "import { setupServer } from 'msw/node';\n", expected: '"msw/node"' },
      { label: '@playwright/test', source: "import { test } from '@playwright/test';\n", expected: '"@playwright/test"' },
      { label: 'cypress', source: "import 'cypress';\n", expected: '"cypress"' },
    ];
    for (const item of cases) {
      const hits = testImportHits('src/a.ts', item.source, new Set([1]));
      expect(hits, item.label).toHaveLength(1);
      expect(hits[0]?.line, item.label).toBe(1);
      expect(hits[0]?.message, item.label).toContain(item.expected);
    }
  });

  it('does not flag non-test packages, aliases, dynamic specifiers, or strings', () => {
    const lines = [
      "import { http } from 'msw';",
      "import { setupWorker } from 'msw/browser';",
      "import { chromium } from 'playwright';",
      "import avatar from 'avatar';",
      "import chain from 'chain';",
      "import { helper } from '@/test/helper';",
      "const mod = require(dynamicName);",
      'const lazy = import(`./${name}.test`);',
      "const res = loader.require('vitest');",
      "const text = \"import { describe } from 'vitest'\";",
      "// import { describe } from 'vitest'",
    ];
    const added = new Set([...lines.keys()].map((index) => index + 1));
    expect(testImportHits('src/a.ts', `${lines.join('\n')}\n`, added)).toEqual([]);
  });

  it('does not flag an unchanged pre-existing import line', () => {
    const source = "import { vi } from 'vitest';\nexport const x = 1;\n";
    expect(testImportHits('src/a.ts', source, new Set([2]))).toEqual([]);
    const multiline = "import {\n  describe,\n  it,\n} from 'vitest';\n";
    expect(testImportHits('src/a.ts', multiline, new Set([3]))).toEqual([]);
    expect(testImportHits('src/a.ts', multiline, new Set([4]))).toHaveLength(1);
  });

  it('skips test files matching default or custom testGlobs', async () => {
    await expectTestGlobSkipping(
      'gate-test-import-globs-',
      'test-import',
      "import { describe } from 'vitest';\n",
      1,
    );
  });

  it('resolves relative paths via extensions, .js->.ts, and /index against testGlobs without false positives', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-test-imports-'));
    try {
      fs.mkdirSync(path.join(dir, 'src/__tests__'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/a.test.ts'), 'export const helper = 1;\n');
      fs.writeFileSync(path.join(dir, 'src/__tests__/index.ts'), 'export const idx = 1;\n');
      fs.writeFileSync(path.join(dir, 'test/index.ts'), 'export const t = 1;\n');
      fs.writeFileSync(path.join(dir, 'src/test.ts'), 'export const prod = 1;\n');
      fs.writeFileSync(
        path.join(dir, 'src/a.ts'),
        [
          "import { helper } from './a.test';",
          "export { helper as h2 } from './a.test.js';",
          "import { idx } from './__tests__';",
          "const t = require('../test');",
          "import { prod } from './test';",
        ].join('\n') + '\n',
      );
      const scope: DiffScope = {
        baseRef: 'main',
        mergeBaseSha: 'a',
        changedFiles: new Set(['src/a.ts']),
        addedLines: new Map([['src/a.ts', new Set([1, 2, 3, 4, 5])]]),
        renamedFrom: new Map(),
      };
      const result = runLineChecks(dir, scope, { extras: false, testGlobs: DEFAULT_TEST_GLOBS });
      expect(result.ok).toBe(true);
      if (result.ok) {
        const hits = result.value.filter((hit) => hit.rule === 'test-import');
        expect(hits.map((hit) => hit.line)).toEqual([1, 2, 3, 4]);
        expect(hits[0]?.message).toContain('src/a.test.ts');
        expect(hits[1]?.message).toContain('src/a.test.ts');
        expect(hits[2]?.message).toContain('src/__tests__/index.ts');
        expect(hits[3]?.message).toContain('test/index.ts');
      }
      // Custom glob matching only .ts still catches .js -> .ts ESM imports.
      const tsOnly = runLineChecks(dir, {
        ...scope,
        addedLines: new Map([['src/a.ts', new Set([2])]]),
      }, {
        extras: false,
        testGlobs: ['**/*.test.ts'],
      });
      expect(tsOnly.ok).toBe(true);
      if (tsOnly.ok) {
        expect(tsOnly.value.filter((hit) => hit.rule === 'test-import')).toHaveLength(1);
      }
      // Empty testGlobs means no file is considered a test file.
      const noGlobs = runLineChecks(dir, scope, { extras: false, testGlobs: [] });
      expect(noGlobs.ok).toBe(true);
      if (noGlobs.ok) {
        expect(noGlobs.value.filter((hit) => hit.rule === 'test-import')).toEqual([]);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('honors allowTestImports globs and lineChecksStep default-on / enabled:false behavior', async () => {
    await withTempFiles(
      'gate-allow-test-imports-',
      {
        'src/a.ts': "import { describe } from 'vitest';\n",
        'src/test-utils/render.ts': "import { render } from '@testing-library/react';\n",
      },
      async (dir) => {
        const omittedConfig = parseTestConfig({ steps: { tests: { command: 't' } } });
        expect(lineChecksStep.isEnabled(omittedConfig)).toBe(true);
        const omittedResult = await runLineChecksStep(dir, omittedConfig, 'src/a.ts');
        expect(stepFindings(omittedResult).map((finding) => finding.rule)).toEqual(['test-import']);

        const exemptConfig = parseTestConfig({
          steps: { 'line-checks': { allowTestImports: ['src/test-utils/**'] } },
        });
        expect((await runLineChecksStep(dir, exemptConfig, 'src/test-utils/render.ts')).kind).toBe('pass');

        const disabled = parseTestConfig({
          steps: { tests: { command: 't' }, 'line-checks': { enabled: false } },
        });
        expect(lineChecksStep.isEnabled(disabled)).toBe(false);
      },
    );
  });
});

function testEnvHits(
  filePath: string,
  sourceText: string,
  addedLines: ReadonlySet<number>,
  options: Partial<ScanAddedSourceOptions> = {},
) {
  return ruleHits('test-env', filePath, sourceText, addedLines, { testImports: false, ...options });
}

describe('test-env', () => {
  it('flags direct test-runner env expressions in dot and bracket forms', () => {
    const cases: ReadonlyArray<{ label: string; source: string; expected: string }> = [
      { label: 'process.env.VITEST', source: 'if (process.env.VITEST) {}\n', expected: 'process.env.VITEST' },
      { label: "process.env['VITEST']", source: "if (process.env['VITEST']) {}\n", expected: "process.env['VITEST']" },
      { label: "process['env']['VITEST']", source: "if (process['env']['VITEST']) {}\n", expected: "process['env']['VITEST']" },
      { label: 'process.env.JEST_WORKER_ID', source: 'const inJest = Boolean(process.env.JEST_WORKER_ID);\n', expected: 'process.env.JEST_WORKER_ID' },
      { label: "process.env['JEST_WORKER_ID']", source: "const inJest = Boolean(process.env['JEST_WORKER_ID']);\n", expected: "process.env['JEST_WORKER_ID']" },
      { label: 'import.meta.env.VITEST', source: 'if (import.meta.env.VITEST) {}\n', expected: 'import.meta.env.VITEST' },
      { label: "import.meta.env['VITEST']", source: "if (import.meta.env['VITEST']) {}\n", expected: "import.meta.env['VITEST']" },
      { label: "import.meta['env']['VITEST']", source: "if (import.meta['env']['VITEST']) {}\n", expected: "import.meta['env']['VITEST']" },
      { label: 'import.meta.vitest', source: 'if (import.meta.vitest) {}\n', expected: 'import.meta.vitest' },
      { label: "import.meta['vitest']", source: "if (import.meta['vitest']) {}\n", expected: "import.meta['vitest']" },
    ];
    for (const item of cases) {
      const hits = testEnvHits('src/a.ts', item.source, new Set([1]));
      expect(hits, item.label).toEqual([
        { step: 'line-checks', file: 'src/a.ts', line: 1, rule: 'test-env', message: item.expected },
      ]);
    }
  });

  it('flags NODE_ENV and import.meta.env.MODE comparisons to test with any equality operator or operand order', () => {
    const cases: ReadonlyArray<string> = [
      "process.env.NODE_ENV === 'test'",
      "process.env.NODE_ENV !== 'test'",
      "process.env.NODE_ENV == 'test'",
      "process.env.NODE_ENV != 'test'",
      "'test' === process.env.NODE_ENV",
      "'test' !== process.env.NODE_ENV",
      "'test' == process.env.NODE_ENV",
      "'test' != process.env.NODE_ENV",
      "process.env['NODE_ENV'] === 'test'",
      "process['env']['NODE_ENV'] !== 'test'",
      '"test" === process.env["NODE_ENV"]',
      'process.env.NODE_ENV === `test`',
      "import.meta.env.MODE === 'test'",
      "import.meta.env.MODE !== 'test'",
      "import.meta.env.MODE == 'test'",
      "import.meta.env.MODE != 'test'",
      "'test' === import.meta.env.MODE",
      "import.meta.env['MODE'] === 'test'",
      "import.meta['env']['MODE'] !== 'test'",
    ];
    for (const expr of cases) {
      const hits = testEnvHits('src/a.ts', `const x = ${expr};\n`, new Set([1]));
      expect(hits, expr).toEqual([
        { step: 'line-checks', file: 'src/a.ts', line: 1, rule: 'test-env', message: expr },
      ]);
    }
  });

  it('does not flag production/development comparisons, unrelated env names, comments, or strings', () => {
    const lines = [
      "const a = process.env.NODE_ENV === 'production';",
      "const b = process.env.NODE_ENV !== 'production';",
      "const c = process.env.NODE_ENV === 'development';",
      "const d = 'development' === process.env['NODE_ENV'];",
      "const e = import.meta.env.MODE === 'production';",
      "const f = import.meta.env.MODE === 'development';",
      'const g = process.env.NODE_ENV;',
      'const h = import.meta.env.MODE;',
      "const i = process.env.APP_ENV === 'test';",
      'const j = process.env.API_URL;',
      'const k = import.meta.env.VITE_API_URL;',
      'const l = obj.process.env.VITEST;',
      "const m = 'process.env.VITEST';",
      "// if (process.env.NODE_ENV === 'test')",
    ];
    const added = new Set([...lines.keys()].map((index) => index + 1));
    expect(testEnvHits('src/a.ts', `${lines.join('\n')}\n`, added)).toEqual([]);
  });

  it('does not flag unchanged pre-existing lines or multi-line edits where the expression start line is old', () => {
    const singleLine = 'if (process.env.VITEST) {\n  doWork();\n}\n';
    expect(testEnvHits('src/a.ts', singleLine, new Set([2]))).toEqual([]);

    const multiLineComparison = "const isTest =\n  process.env.NODE_ENV ===\n  'test';\n";
    expect(testEnvHits('src/a.ts', multiLineComparison, new Set([3]))).toEqual([]);
    expect(testEnvHits('src/a.ts', multiLineComparison, new Set([2]))).toEqual([
      {
        step: 'line-checks',
        file: 'src/a.ts',
        line: 2,
        rule: 'test-env',
        message: "process.env.NODE_ENV ===\n  'test'",
      },
    ]);
  });

  it('skips test files matching default or custom testGlobs', async () => {
    await expectTestGlobSkipping(
      'gate-test-env-globs-',
      'test-env',
      "if (process.env.VITEST || process.env.NODE_ENV === 'test') {}\n",
      2,
    );
  });

  it('flags custom testEnvNames on process.env and import.meta.env in dot and bracket forms', () => {
    const lines = [
      'const a = process.env.MY_TEST_FLAG;',
      "const b = process.env['MY_TEST_FLAG'];",
      'const c = import.meta.env.MY_TEST_FLAG;',
      "const d = import.meta.env['MY_TEST_FLAG'];",
      'const e = process.env.OTHER_FLAG;',
    ];
    const added = new Set([1, 2, 3, 4, 5]);
    const hits = testEnvHits('src/a.ts', `${lines.join('\n')}\n`, added, {
      testEnvNames: ['MY_TEST_FLAG'],
    });
    expect(hits).toEqual([
      { step: 'line-checks', file: 'src/a.ts', line: 1, rule: 'test-env', message: 'process.env.MY_TEST_FLAG' },
      { step: 'line-checks', file: 'src/a.ts', line: 2, rule: 'test-env', message: "process.env['MY_TEST_FLAG']" },
      { step: 'line-checks', file: 'src/a.ts', line: 3, rule: 'test-env', message: 'import.meta.env.MY_TEST_FLAG' },
      { step: 'line-checks', file: 'src/a.ts', line: 4, rule: 'test-env', message: "import.meta.env['MY_TEST_FLAG']" },
    ]);
  });

  it('runs by default in lineChecksStep, honors testEnvNames, and stops when enabled is false', async () => {
    await withTempFiles(
      'gate-test-env-',
      {
        'src/a.ts': 'export const flag = Boolean(process.env.VITEST);\n',
        'src/custom.ts': 'export const flag = Boolean(process.env.E2E_MODE);\n',
      },
      async (dir) => {
        const omitted = parseTestConfig({ steps: { tests: { command: 't' } } });
        expect(lineChecksStep.isEnabled(omitted)).toBe(true);
        expect(stepFindings(await runLineChecksStep(dir, omitted, 'src/a.ts'))).toEqual([
          { step: 'line-checks', file: 'src/a.ts', line: 1, rule: 'test-env', message: 'process.env.VITEST' },
        ]);

        const withCustom = parseTestConfig({ steps: { 'line-checks': { testEnvNames: ['E2E_MODE'] } } });
        expect(stepFindings(await runLineChecksStep(dir, withCustom, 'src/custom.ts'))).toEqual([
          { step: 'line-checks', file: 'src/custom.ts', line: 1, rule: 'test-env', message: 'process.env.E2E_MODE' },
        ]);

        expect(
          lineChecksStep.isEnabled(
            parseTestConfig({ steps: { tests: { command: 't' }, 'line-checks': { enabled: false } } }),
          ),
        ).toBe(false);
      },
    );
  });
});

describe('docs are not scanned as source', () => {
  it('does not flag a markdown bullet that mentions eslint-disable', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-lines-md-'));
    try {
      fs.writeFileSync(path.join(dir, 'README.md'), '* never add eslint-disable\n');
      const scope = addedFileScope('README.md');
      const hits = runLineChecks(dir, scope, DEFAULT_SCAN_OPTIONS);
      expect(hits.ok).toBe(true);
      if (hits.ok) {
        expect(hits.value).toEqual([]);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
