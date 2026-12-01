# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.7.0] - 2026-12-01

### Added

- `-v` / `--version` CLI flag to print Heimdall's own version (read from
  Heimdall's `package.json` relative to the compiled module, never the current
  working directory) as `<version>\n` to stdout and exit `0` without loading
  config, touching git, reserving ports, or running the gate. A missing or
  unreadable `package.json` is a `GATE ERROR` (exit `2`).
- Export `HEIMDALL_BASE_REF` (the resolved comparison base spec, matching the
  `base:` line) and `HEIMDALL_MERGE_BASE` (the full computed merge-base sha) to
  every command Heimdall runs (`setup`, built-in steps, merge-base baseline runs
  including `knip` and `knip-production`, `steps.custom`, and `teardown`),
  always overriding same-named variables inherited from the parent environment
  with no `GATE_*` aliases.

### Changed

- Fail fast at CLI startup (`src/cli-start.ts`) with a `GATE ERROR` (exit `2`)
  on native Windows (`process.platform === 'win32'`), stating that Heimdall
  supports macOS and Linux only and directing Windows users to WSL2 (which
  reports `linux` and runs unaffected).
- Run every configured shell command (`setup`, steps, `steps.custom`, and
  `teardown`) via explicit `spawn('/bin/sh', ['-c', command])` in
  `src/command.ts` instead of `spawn(command, { shell: true })`, preserving
  `detached: true`, process-group termination, timeouts, and `ENOENT` handling.
- Document supported platforms (macOS, Linux, Windows via WSL2) and `/bin/sh -c`
  command execution in `README.md`.

## [0.6.0] - 2026-11-30

### Added

- Repo-defined pass/fail checks via `steps.custom` (array of `{ name, command,
  timeoutMs?, enabled? }` objects; `name` must match `^[a-z][a-z0-9-]{0,31}$`
  and be unique within `steps.custom`; unknown keys are a GATE ERROR). Enabled
  custom checks run in declared order in the repo root on the live tree after
  the built-in steps (after `line-checks`) with `HEIMDALL_TMP` and
  `HEIMDALL_CONFIG_DIR` set, and are reported as `custom:<name>` in
  `HEIMDALL SUMMARY`. Exit `0` passes; plain non-zero exits are RED with one
  finding containing the ANSI-stripped combined output tail (trimmed to the
  last 40 lines and 4,000 characters, 400 characters per line, not redacted);
  exit `127` (naming `steps.custom[<name>].command`), exit `126`, timeout,
  signal kill, OOM/native crash, spawn failure, null exit, and interrupt
  (`SIGINT`/`SIGTERM`/`SIGHUP`, preserving bounded teardown and second-signal
  forced exit) are GATE ERROR. `"enabled": false` skips silently. No merge-base
  comparison and no flake excusal; the config lock applies as usual.
- Per-run localhost TCP port reservation (`src/ports.ts`) and 8-character
  lowercase hex run id (`HEIMDALL_RUN_ID`) for parallel runs, plus the optional
  top-level `ports` config key (array of up to 8 unique uppercase names matching
  `^[A-Z][A-Z0-9_]{0,23}$`; invalid entries, duplicates, or more than 8 names
  are a GATE ERROR). Each run reserves `1 + ports.length` distinct free ports by
  probing both `127.0.0.1` and `0.0.0.0` and claiming
  `<os.tmpdir()>/heimdall-ports/<port>.lock` atomically via a temp file and hard
  link, reclaiming stale dead-PID (`ESRCH`) or >30s invalid locks under a
  `.reclaim` mutex. Exports `HEIMDALL_PORT`,
  `HEIMDALL_RUN_ID`, and one `HEIMDALL_PORT_<NAME>` per entry in `ports` to
  every command (`setup`, all enabled steps, merge-base baseline runs including
  `knip` and `knip-production`, `steps.custom`, and `teardown`), always
  overriding same-named variables inherited from the parent environment. Prints
  `run-id: <id>` and `ports: PORT=<n> [<NAME>=<n> ...]` after the base prelude
  and before `setup` (`HEIMDALL SUMMARY` is unchanged). Releases all port locks
  on every exit path (normal completion, RED, GATE ERROR, first interrupt after
  teardown, second-signal forced cleanup, and synchronous `process` `exit`
  hook); failure to reserve ports is a GATE ERROR.

## [0.5.0] - 2026-11-29

### Changed

- Run `git diff -U0 -M` once per run in `loadDiffScope` via `unifiedDiff`
  (removing `unifiedDiffForPath`) and split the output per file instead of
  running a separate `git diff` per changed path. Per-file sections are
  validated against `listChangedPaths` name-status entries (same paths,
  renames, copies, and typechanges) so any mismatch is a GATE ERROR naming
  the path, and `runGit` reports `ENOBUFS` output overflow as a GATE ERROR
  naming the 32 MiB buffer limit.
- Share one lazily materialized merge-base copy per run (`$HEIMDALL_TMP/merge-base`,
  owned by `runner.ts` and removed in its `finally` block) across `eslint`,
  `knip`, `knip-production`, and `architecture` instead of materializing and
  linking `node_modules` separately per step. Materialization failures are
  memoized across steps while each step keeps its own
  `cannot compute <step> baseline at <sha>: ...` error, `materializeCommit`
  submodule and LFS notes become run warnings once per run, and the
  `node_modules` walk skips git-ignored directories (while still linking
  ignored directories literally named `node_modules`) via one
  `git ls-files --others --ignored --exclude-standard --directory` call.
- Reword `materializeCommit` abort and timeout errors from
  `git archive <sha> interrupted` / `git archive | tar timed out after <N>ms`
  to `materializing <sha> interrupted` /
  `materializing <sha> timed out after <N>ms`.

### Fixed

- Force-exit on a second `SIGINT`, `SIGTERM`, or `SIGHUP` while shutting down
  in `startGateCli` (synchronously SIGKILLing every live child process group
  via `killActiveProcessGroups()`, removing the active run tmp folder via
  `registerActiveCleanup` / `runActiveCleanups`, writing a one-line
  `GATE ERROR: heimdall interrupted (<signal>, forced)` message, and exiting 2
  while keeping the first signal graceful), and bound post-interrupt
  `teardown` commands in `runner.ts` with a 15000 ms timeout
  (`INTERRUPT_TEARDOWN_TIMEOUT_MS`) while keeping the 300000 ms default
  timeout for non-interrupted `setup`/`teardown`, running `teardown` on its own
  `AbortController` so a first signal arriving during teardown does not abort
  it, and aborting it on a forced second signal via `forceCleanup`.
- Handle `SIGHUP` in `startGateCli` like `SIGTERM` (graceful abort, teardown,
  and GATE ERROR exit 2 naming `SIGHUP`), track live spawned process groups in
  `src/command.ts` (`registerProcessGroup` + synchronous SIGKILL
  `killActiveProcessGroups()` covering both `runCommand` and `materializeCommit`
  git children), and register a synchronous `process` `exit` hook in `runner.ts`
  (removed on normal completion after awaiting teardown) so `heimdall-run-*`
  and its shared `merge-base` copy are cleaned up and live child groups are
  killed on exit paths that skip `finally`.
- Materialize merge-base commits with a temporary index outside `.git`
  (`git read-tree --no-sparse-checkout` + `git checkout-index -a -f --prefix`)
  instead of `git archive | tar`, so `.gitattributes` `export-ignore` files
  are preserved and `export-subst` placeholders such as `$Format:%H$` stay
  literal while matching a plain checkout (contents, executable bits, and
  symlinks) without touching the caller's index, working tree, or `.git`.
  Submodule gitlinks (mode `160000`) appear as empty directories without
  fetching, LFS smudge filters are skipped (`GIT_LFS_SKIP_SMUDGE=1` and empty
  `filter.lfs.*` config), and `materializeCommit` returns
  `Result<{ notes: readonly string[] }>` reporting unpopulated submodule and
  `filter=lfs` paths at the merge-base.
- Derive JS/TS comment ranges in `line-checks` from the TypeScript parser and
  scanner instead of per-line prefix heuristics so suppression directives
  (`eslint-disable`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`,
  `secretlint-disable`, and `gitleaks:allow`) on added lines inside multi-line
  block comments without a leading `*` (including the line right after `/*`)
  are caught with the same `suppression` / `no-silencing` rules and
  secret-kind redaction, while directives in strings, template literals, regex
  literals, and untouched lines remain ignored.
- Include `.mts` and `.cts` files in the `no-silencing` rule
  (`NO_SILENCING_FILE_EXT_RE`), continuing to honor `allowSilencing` globs.
- Restrict `tests` flake excusal so a flake-listed failure can excuse only a
  clean exit-1 test failure with no signal, no coverage-threshold failure
  message (Vitest/Jest), and no unquoted `;`, `||`, or newline (including
  `\r\n`, excluding trailing whitespace-only newlines and backslash line
  continuations) shell command chain. Otherwise flakes are ignored and the
  step fails RED, listing the failed tests plus an extra `tests` finding
  explaining why excusal was refused. `&&` chains, quoted `;` / `||` /
  newlines, backslash-continued lines, real non-flake failures, error paths,
  and the `excused` report format are unchanged. A newline right after `&&` or
  `|` continues the same command and is not a chain. The check is
  conservative: newlines inside `$(...)` or heredocs are read as chain
  separators, so such a command may refuse excusal and fail RED when it did
  not need to.

## [0.4.1] - 2026-11-29

### Fixed

- Set `pnpm_config_verify_deps_before_run=false` in the environment of
  merge-base baseline commands whenever Heimdall shares `node_modules` into
  the temporary merge-base copy (preserving any existing value and leaving
  live-checkout runs and checkouts without a linked `node_modules` unchanged),
  so pnpm 11/12 does not fail or write through symlinks into the live
  `node_modules`.

## [0.4.0] - 2026-11-28

### Added

- Opt-in `--node-heap <mb>` CLI flag and `HEIMDALL_NODE_HEAP_MB` environment
  variable (positive integer in MB; off by default; flag wins over env) to
  append `--max-old-space-size=<mb>` to `NODE_OPTIONS` for `setup`, steps,
  `teardown`, and merge-base reruns. With no flag and `HEIMDALL_NODE_HEAP_MB`
  unset, nothing is appended and the Node default heap applies. A value that
  is empty, non-integer, or non-positive is a GATE ERROR (exit 2), including a
  flag with no value and an env var that is set but empty. Leaves an existing
  `NODE_OPTIONS` `--max-old-space-size` unchanged with a warning, and prints
  the active `node-heap:` limit in `HEIMDALL SUMMARY`.

### Fixed

- Normalize embedded absolute paths under the checkout root or temporary
  merge-base root (raw and realpath, including `/var` vs `/private/var`
  aliases) in finding `message` as well as `file` through one shared helper
  when matching against the merge-base baseline, so pre-existing findings
  whose message includes an absolute path (such as React Compiler code frames)
  are not counted as new.
- Classify OOM and native child-command crashes (`SIGABRT`, `SIGSEGV`,
  `SIGBUS`, `SIGILL`, `SIGTRAP`, exits `134`/`139`/`133`, and V8 OOM stderr
  messages; excluding `SIGKILL`/`137` and still letting timeout and abort win)
  as a clear GATE ERROR (exit 2) before JSON/output parsing so crashed steps
  do not report `output is not JSON`, naming the step, signal/exit, and either
  `try --node-heap 8192` or the active heap limit, with structured `crash`
  details (`signal`, `exitCode`, `heapMb`, `nodeVersion`, `repo`) on the error
  `StepResult`.

## [0.3.1] - 2026-11-28

### Fixed

- Strip ANSI/CSI escape sequences before parsing test-runner and typecheck
  output so colored `FAIL`, summary-count, and `tsc` lines parse identically
  to plain text, and default `NO_COLOR=1` in the environment passed to
  `setup`, step, and `teardown` commands (preserving any existing `NO_COLOR`
  value).
- Attach the trailing 400 characters (prefixed with `...` when truncated)
  instead of the leading 400 characters when GATE ERROR messages include a
  command-output snippet (parse-failure `stderr`, non-zero tool exit without
  parseable findings, and test-runner exit with no parseable failed tests),
  leaving short output unchanged.
- Detect `HEAD` commit or branch changes made during a run (covering `setup`,
  steps, and `teardown`): when another process moves `HEAD` while Heimdall is
  running, exit 2 (`GATE ERROR`) with both commit shas and a rerun message
  while keeping the starting sha in `outcome.headSha` and the summary's
  `head:` line.
- Strip ANSI/VT escape sequences from all captured command `stdout` and
  `stderr` in `runCommand` so color forced by `FORCE_COLOR` or tools that
  ignore `NO_COLOR` never reaches JSON parsers, GATE ERROR snippets, or the
  final report.

## [0.3.0] - 2026-11-27

### Added

- `steps.line-checks.commentPatterns` (default `[]`): array of regex strings
  compiled with no flags (an invalid regex is a GATE ERROR). Flags added
  comment lines (`//`, `/*`, or leading `*`) in JS/TS files (`.ts`, `.tsx`,
  `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts`, `.cts`), including test files, as
  `file:line [comment-pattern] matches /<pattern>/: <trimmed comment>` for the
  first matching pattern. String literals are ignored.
- Top-level `testGlobs` (default `["**/*.test.*", "**/*.spec.*",
  "**/__tests__/**", "**/test/**", "**/tests/**", "**/e2e/**", "**/*.config.*"]`;
  an explicit array replaces the defaults, and `[]` matches nothing) and the
  built-in `test-import` check in `line-checks` (on by default unless
  `line-checks` is disabled). Flags added static `import` / `export ... from`,
  `import = require(...)`, `import('...').Type`, dynamic `import('...')`, and
  `require('...')` specifiers in non-test JS/TS files that target known test
  frameworks (`vitest`, `jest`, `mocha`, `jasmine`, `ava`, `node:test`, `sinon`,
  `chai`, `msw/node`, `@playwright/test`, `cypress`, `@jest/*`,
  `@testing-library/*`, including subpaths) or relative paths resolving to
  files matching `testGlobs`. Opt shared helpers out with
  `steps.line-checks.allowTestImports`.
- Built-in `test-env` check in `line-checks` (on by default unless
  `line-checks` is disabled) and `steps.line-checks.testEnvNames` (default
  `[]`). Flags added test-runner environment checks in non-test JS/TS files
  (dot or string-literal bracket access): `process.env.VITEST`,
  `process.env.JEST_WORKER_ID`, `import.meta.env.VITEST`, `import.meta.vitest`,
  equality/inequality checks (`===`, `!==`, `==`, `!=`) of
  `process.env.NODE_ENV` or `import.meta.env.MODE` against `'test'`, and any
  extra names in `testEnvNames` on `process.env` or `import.meta.env`.
  Comparisons to `'production'` or `'development'` and bare `NODE_ENV` / `MODE`
  reads are not flagged.
- Optional `steps.knip-production` command step (off unless configured). Runs a
  second knip command (for example `knip --production --reporter json
  --no-progress` with `!`-marked production patterns in `knip.json`), parses
  stdout with the knip JSON parser, and fails only on findings new versus the
  merge-base (materialized in `$HEIMDALL_TMP/knip-production-base`, skipped
  when the branch has no findings). `SETUP-WITH-AN-AGENT.md` adds a step for
  `!` production markers, central-binary and in-repo commands, the no-change
  GREEN check, and report fields.

### Fixed

- A `line-checks` suppression finding on a line that also carries a
  secret-scanner comment (`gitleaks:allow` or any `secretlint-disable`
  form) prints only the suppression kind, never the line text, even when
  `steps.secrets` is off. Previously, with secrets off, such a line could
  print in full.

### Upgrading

`test-import` and `test-env` are on by default whenever `line-checks` is
enabled. They flag only added lines in non-test files, so existing code
does not turn RED, but a new branch that imports test code or checks for
a test runner from production code will. Adjust `testGlobs`, or use
`steps.line-checks.allowTestImports` for shared test helpers.

## [0.2.0] - 2026-11-26

### Added

- `--base <ref>` to pick the comparison base. Resolution order is `--base`,
  then config `baseRef`, then this branch's tracked upstream when that
  upstream is a different branch, then `main`, then `origin/main`. An
  unresolvable `--base` or `baseRef` is a GATE ERROR (no silent fallback).
  Each run prints where the base came from (`--base`, config, upstream, or
  fallback).
- Optional `steps.secrets` (secretlint). Off unless configured; there is no
  default command. Findings are scoped to added lines. The report prints
  rule id and `file:line` only, never the matched secret. When this step is
  enabled, `line-checks` also flags new `secretlint-disable` comments (any
  form, including `-line` and `-next-line`) and `gitleaks:allow`, naming
  the suppression kind only.
- Optional `steps.architecture` (dependency-cruiser). Off unless configured;
  there is no default command, rules file, or tool path. Fails only on new
  error-severity violations versus the merge-base; warnings are ignored.
  A git rename (`diff -M`) matches the finding in the new path against the
  merge-base under the old path, and architecture messages map each ` -> `
  path segment exactly onto the old path.
- The `HEIMDALL SUMMARY` includes a `head:` line with the full
  `git rev-parse HEAD` sha the gate ran on.
- The agent knip setup guide in
  [SETUP-WITH-AN-AGENT.md](./SETUP-WITH-AN-AGENT.md): a central pinned
  install of knip 5.88.1 and jscpd 4.3.0 in the config home, a `knip.json`
  generation and tuning loop, a no-change GREEN proof run, and a finish
  report. New example files:
  [`configs/example/knip.json`](./configs/example/knip.json),
  [`configs/example/.secretlintrc.json`](./configs/example/.secretlintrc.json),
  and
  [`configs/example/.dependency-cruiser.cjs`](./configs/example/.dependency-cruiser.cjs).

### Changed

- ESLint is compared against the merge-base. A finding counts if it is on
  an added line, or if it is new versus the merge-base anywhere. Matching
  uses rule, optional `messageId`, and the message with digit runs
  normalized (identifier names stay distinct). A git rename matches the
  merge-base under the old path. For `complexity`, `max-depth`,
  `max-lines`, `max-lines-per-function`, `max-nested-callbacks`,
  `max-params`, and `max-statements`, the first number is the measured
  value; same-key leftovers pair against remaining merge-base values
  (highest first). The baseline run happens only when the branch has
  findings off added lines; a baseline failure is a GATE ERROR. The
  merge-base copy resolves the repo's own workspace packages to the base
  copy's source.
- Home-config lookup uses the git common directory, so a worktree of `foo`
  at `foo-feature` still loads `$HEIMDALL_HOME/foo/`.
- A missing step command (shell exit 127) is a GATE ERROR that names the
  step and the config key: `install the tool or fix steps.<name>.command`.
  Merge-base baseline runs use the same message. Setup and teardown use
  the same exit-127 GATE ERROR but name the top-level `setup` /
  `teardown` key and both the failing command and its index.

### Upgrading

A repo that was GREEN on 0.1.0 can go RED under the new ESLint comparison:
errors (and, when `maxWarnings` is set, warnings) on untouched lines now
fail if they are new versus the merge-base. Run `heimdall` after upgrading
to see whether that applies.

## [0.1.0] - 2026-11-18

Initial public release. A shared quality gate that compares the current
tree to a merge-base and fails only on new problems. Built-in steps for
typecheck, tests, ESLint (scoped to added lines), knip, jscpd, and
line-checks (no-silencing). Three verdicts: GREEN (0), RED (1), and
GATE ERROR (2).
