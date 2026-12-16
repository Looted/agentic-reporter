# Changelog

Notable changes to `@looted/agentic-reporter`.

This file starts at 0.7.0. Earlier versions were published without a changelog
and without git tags, so there is no record of what went into them.

## 0.8.0

Output for agents, revised against Playwright 1.66 and its built-in `failures`
reporter. On a sample run the output is about 36% smaller than 0.7.0 and 18% smaller than `failures`,
while also carrying the page snapshot. Every change below was checked against a
real Playwright run, and CI now runs a smoke test on Playwright 1.40 and latest.

### Added (multi-project runs, retries and the manifest)

- **Repeated failures across projects are one line.** When a test fails with
  the same error in another project, the second block is a self-closing
  `<repeated_failure … same_as="<first failure id>" />` instead of the whole
  block again. Its details file is still written.
- **Retries say whether they agreed.** A failure that took more than one
  attempt carries `attempts="n"`, and a `**Retries:**` line says whether every
  attempt failed the same way (likely a real bug) or differently (likely
  flaky), listing up to three earlier errors.
- **Long call logs are shortened** on stdout: the first two and the last lines
  of a Playwright "Call log:" are kept, with a count of what was dropped. New
  option `maxCallLogLines` (default 6). The details file keeps it whole.
- **The manifest lists failures.** A new `failures` array gives each failure's
  test id, title, project, file, line, error location, error type, phase,
  message (shortened, capped at 500 characters), attempts, details path and,
  for a repeat, `sameAs`. Failures past `maxFailures` are included, without a
  details path.
- A **test-level timeout** ("Test timeout of N ms exceeded") gets its own hint
  instead of the action-timeout one, which suggested raising a timeout that was
  not the one hit.
- The `error-context` attachment is no longer listed when its snapshot is
  already shown inline.
- The title path leaves out the project name, which the `project` attribute
  carries.
- `formatRepeatedFailure`, `truncateCallLog` and the `ManifestFailure` type are
  exported.

### Changed (output format)

- **Metadata is printed once.** `<project>`, `<test_id>` and `<full_title_path>`
  child elements are gone (the attributes carry them), and the markdown no longer
  repeats file, duration, project, test id, failure source or the details path.
- **`file` is the path relative to the config directory** (`tests/a.spec.ts`),
  not the basename. Attachment paths, stack frames, the details file and the
  default reproduce command are relative too.
- **The stack no longer repeats the error message**, which also stopped a long
  call log from using up `maxStackFrames` before any frame. A frame for the spot
  the code frame already shows is dropped.
- **ANSI colour codes are stripped** from messages, stacks, code frames and logs.
- **Flaky tests are a compact `<flaky_test>` block**, not a full `<failure>`
  identical to one that needs fixing. The details file keeps the full block.
- `<working_server>` moved from every failure to `server="…"` on `<suite_info>`.
- Empty title segments are dropped (`a.spec.ts › test`, not ` ›  › a.spec.ts › test`).
- An unnamed project is reported as unnamed, not as `chromium`, and the default
  reproduce command leaves out `--project` for it. Project names with spaces are quoted.
- The overflow notice is printed once, as `<overflow_warning>`, instead of also
  as a plain `[AgenticReporter]` line.

### Changed (behaviour)

- **Stopping at `maxFailures` no longer skips teardown.** The reporter used to
  call `process.exit(1)`, which skipped `globalTeardown`, web server shutdown
  and pending detail-file writes. It now stops the run the way Ctrl-C does, by
  emitting `SIGINT` to Playwright's runner, so all of those still run and the
  summary is printed by `onEnd`. The run is reported as `failed`, a test cut off
  mid-run counts as `notRun` rather than `failed`, and the exit code is non-zero
  (Playwright's own: 130 on recent versions, 1 on older ones). The default is
  unchanged. Outside Playwright's runner it still exits as before.
- **Hint classification fixed.** Status-code patterns need word boundaries, so
  `expect(1500).toBe(1501)` is no longer a "server error". Assertion patterns
  are checked before the generic timeout one, so a failed `toBeVisible` no
  longer says "increase timeout". `ECONNRESET`, `ETIMEDOUT`, `net::ERR_*` and
  `socket hang up` are now network errors.
- `cleanStack` drops frames before the first `at` line, and only filters Node's
  own `internal/` frames, not user code in a folder of that name.

### Added

- **`onError`: errors outside any test** (a spec that fails to compile, a
  failing `globalSetup`) are printed as `<global_error>` with location and code
  frame. Previously such a run printed `failed="0"` and nothing else. The
  summary gains `global_errors`, the manifest gains `globalErrors`.
- **Every soft-assertion error**, from `result.errors`, under
  `**Further errors (n):**`, each with its location and code frame.
- **Code frame** (`TestError.snippet`) and the error's own location.
- **Page snapshot**: the ARIA snapshot from Playwright's `error-context`
  attachment is inlined, capped by the new `maxSnapshotChars` option (default
  1500, 0 to omit). The details file keeps it whole.
- **`<failed_step>`**: the failing step inside any `test.step`, with its locator
  from `TestStep.subtitle` / `params` on Playwright 1.64+.
- **`Caused by:`**: the `Error.cause` chain, three levels deep.
- **`tags`** attribute from `test.tags`.
- `stripAnsi` and `formatGlobalError` exports; an `e2e` script and CI job.

### Removed

- **Trace HTML snapshot extraction** (`extractHtmlSnapshot`, the
  `-snapshot.html` files and `<snapshot_file>`). It looked for `resources/*.html`
  in the trace zip, where Playwright does not store DOM snapshots, so it never
  produced a file while still printing a path to one, and it unzipped every
  trace twice. The `yauzl` dependency is gone with it. The ARIA snapshot above
  replaces it.
- `FailureContext.snapshotPath` and `FailureContext.workingServerUrl`.

## 0.7.0

A correctness and manifest release. Two options that were documented but never
wired up now work, the run manifest is sufficient for CI flaky trending, and
several paths that could corrupt output or hang a run are fixed.

### Changed

- **`failedTests` no longer counts tests that recovered.** A test that fails and
  then passes on a retry is now removed from `failedTests` and recorded in the
  new `flakyTests` field, instead of being left behind as a phantom failure.
  **If you compute a failure count from `failedTests`, your numbers will change**
  — they will be lower, and correct.

- **`exitOnExceedingMaxFailures` is now honoured.** The option was accepted,
  documented and stored, but never read: the overflow guard called
  `process.exit(1)` unconditionally. Setting it to `false` had no effect.

  The default is now `true`, which matches the behaviour that was already
  happening — the previous default of `false` was never applied. If you were
  relying on the run continuing past the failure ceiling, set the option to
  `false` explicitly; it now does what the documentation always said.

- **`hintPatterns` is now wired through.** The option reached
  `classifyError`, so custom patterns are evaluated before the built-in ones.
  Previously the option was accepted and silently ignored.

- The overflow notice is announced **once** per run rather than once per
  suppressed failure, and says "exceeded" rather than "reached". The guard fires
  on the failure *after* the ceiling, so with `maxFailures: 1` the first failure
  is still reported in full.

- **Truncation keeps the tail for both characters and lines.** It previously kept
  the head of the characters and the tail of the lines, which meant you got the
  *oldest* characters of the *newest* lines — backwards for diagnosis. The
  truncation marker is now a prefix, so it states which end was dropped.

- `projectName` in the manifest is derived from `projectNames[0]`, so the two
  cannot disagree.

### Added

- **Run manifest fields**, all additive:
  - `flakyTests` and `flaky` — tests that failed then passed on a retry.
  - `notRun` — tests in `totalTests` that never reached an `onTestEnd`. Derived
    rather than counted, so it cannot disagree with the buckets it reconciles
    against. Non-zero on a run cut short by the failure ceiling, or a crash.
  - `projects` — every active project. A single reporter instance covers the
    whole run, so a multi-project run previously recorded only the first.

  `passed + failed + flaky + skipped + notRun === totalTests` now holds on every
  run, including truncated ones.

- **`manifestPath` option** — place the manifest outside the output directory, or
  keep several sequential invocations from overwriting each other. Supports a
  `{project}` placeholder. Note it expands **once per run**, not once per
  project: one reporter instance covers the whole run, so a multi-project run
  writes a single file named after the first active project. Sequential
  single-project CI lanes (`--project=chromium`, then `--project=firefox`) are
  the case this solves.

- **`hintPatterns` option** now works — see *Changed*.

- **Wider public API.** `escapeCdata`, `formatProgress`, `getConsoleLogs`,
  `truncateLogs` and `extractHtmlSnapshot` were exported from their modules but
  unreachable from the package entry point. They are now re-exported, and the
  export surface is pinned by a test so the next one that gets stranded is a
  test failure rather than a support question.

- `npm run mutation` runs the Stryker mutation suite.

### Fixed

- **`traceParser` could hang the entire run.** `onEnd` awaits these operations,
  and three handlers were missing: `zipfile2` had no `end` handler, so an
  unmatched entry walked to the end of the archive and the promise never
  settled; `zipfile2` had no `error` handler; and `readStream` had none either,
  because Node's `.pipe()` does not forward source errors to the destination.

- **CDATA was never escaped.** `formatFailure` wraps the markdown in
  `<![CDATA[ ]]>` while interpolating raw stack, logs, title and attachments.
  Any `]]>` in those closed the section early and corrupted the rest of the
  document — bad for a reporter whose whole contract is that agents parse this
  XML. Such sequences are now split into adjacent sections so the payload
  survives verbatim.

- **10,000 dead syscalls on a green suite.** `deleteFailureReport` queued two
  `unlink` calls for *every* passing test, all of which failed with `ENOENT`.
  Measured on a 5,000-test green run: 10,000 syscalls, zero detail files
  written. Only files known to exist are unlinked now.

- **`getAttachments()` ran twice per failure**, walking the filesystem once per
  attachment each time. The details-file and stdout contexts are now built from
  one shared base, so they cannot drift apart again.

- **Every detailed report rendered `**Console Logs (last Infinity):**`**, because
  the file variant passes `maxLogLines: Infinity` and the label interpolated it.
  The count is omitted when infinite.

- **The reporter was unresolvable under an npm alias.** `agenticReporter()` handed
  Playwright the literal package name, and Playwright resolves it with
  `require.resolve(id, { paths: [rootDir] })` — which only works when installed
  under exactly that name. An alias install, a renamed fork, or a strict
  `node_modules` layout all broke it. An absolute path is returned now, which
  survives all of them. Reading `name` from `package.json` would not have fixed
  it, because an alias install keeps the original name in its manifest.

- **The stale-report prompt killed CI on non-TTY stdin.** With
  `checkPreviousReports` on, `previousReportsPolicy` defaults to `'prompt'`, and
  the prompt is unanswerable without a terminal: `fs.readSync` returns 0 bytes,
  `.trim()` does not strip NUL, and the run called `process.exit(1)` with a bare
  `Exiting...`. It now falls back to a warning and proceeds.

- **The failure phase is derived from Playwright's step tree** rather than
  pattern-matched from the error message, so it reflects where the failure
  actually happened.

- CI now runs the coverage suite, so the 100% thresholds in `vitest.config.ts`
  are enforced rather than decorative. They were previously only evaluated
  locally, because `npm test` does not pass `--coverage`.

### Deprecated

- **`data_setup`** as a `FailurePhase`. Nothing structural distinguishes a seed
  failure from any other setup failure, so the classifier reports `setup` for
  both. The variant stays in the union so consumers matching on it keep
  compiling; it is no longer produced, and removal is targeted at **1.0.0**.

### Notes

- 211 tests, at 100% on statements, branches, functions and lines.
- The manifest reader only reads `runId`, so the added fields are safe for
  existing consumers.
- `<suite_info project="...">` still names a single project on a multi-project
  run. Left alone deliberately: it is a documented public contract, and changing
  the attribute would break anything parsing it.