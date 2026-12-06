# Changelog

Notable changes to `@looted/agentic-reporter`.

This file starts at 0.7.0. Earlier versions were published without a changelog
and without git tags, so there is no record of what went into them.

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