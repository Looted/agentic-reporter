# AgenticStream Playwright Reporter

A high-density, token-efficient Playwright reporter designed for autonomous AI coding agents.

## Features

- **Zero-Latency**: Streams to stdout, no file I/O
- **Token Efficiency**: "Silence on Success" - passing tests emit nothing
- **High-Signal**: Code frame at the failing line, every soft-assertion error, the failing step and its locator, the page's ARIA snapshot, console logs and attachments
- **Nothing Lost**: Errors outside any test (a spec that does not compile, a failing `globalSetup`) are reported as `<global_error>` blocks
- **Lean Output**: No ANSI colour codes, paths relative to the config, nothing printed twice; flaky tests get a one-line-ish `<flaky_test>` block
- **Artifact-Aware**: Classifies traces, screenshots, videos and missing paths
- **Run Manifests**: Writes `agentic-run-manifest.json` with pass/fail/flaky counts and test identities, for stale-artifact detection and CI flake trending
- **Overflow Protection**: Truncates after N failures to prevent context exhaustion
- **Extensible**: Custom hint patterns and output streams

## Installation

```bash
npm install @looted/agentic-reporter
```

## Usage

```typescript
// playwright.config.ts
import { defineConfig } from '@playwright/test';

export default defineConfig({
  reporter: process.env['AGENTIC_REPORTER']
    ? [['@looted/agentic-reporter', { maxFailures: 5 }]]
    : [['html', { open: 'never' }]],
});
```

## Options

| Option                       | Type           | Default | Description                                   |
| ---------------------------- | -------------- | ------- | --------------------------------------------- |
| `maxFailures`                | number/boolean | false   | Failures printed in full before further details are suppressed |
| `maxStackFrames`             | number         | 8       | Stack trace depth                             |
| `maxLogLines`                | number         | 5       | Console log lines                             |
| `maxLogChars`                | number         | 500     | Max log characters                            |
| `includeAttachments`         | boolean        | true    | Include trace/screenshot paths                |
| `enableDetailedReport`       | boolean        | true    | Write per-failure detail files and the run manifest |
| `manifestPath`               | string         | -       | Custom run manifest path; see [Run Manifest](#run-manifest) |
| `checkPreviousReports`       | boolean        | false   | Prompt to continue if previous failures exist |
| `previousReportsPolicy`      | string         | prompt  | `prompt`, `warn`, `fail`, or `ignore`         |
| `exitOnExceedingMaxFailures` | boolean        | true    | Stop the run when `maxFailures` is exceeded, the way Ctrl-C does: teardown, web server shutdown and the final summary still run. When false the run continues with further failure details suppressed |
| `maxCallLogLines`            | number         | 6       | Lines of a Playwright call log kept per error on stdout (first two, then the last ones); the details file keeps it whole |
| `maxSnapshotChars`           | number         | 1500    | Characters of the page's ARIA snapshot inlined per failure; 0 to omit. The details file keeps it whole |
| `progressInterval`           | number/boolean | 60000   | Interval in ms to emit an XML progress update |
| `outputStream`               | WritableStream | stdout  | Custom output stream                          |
| `getReproduceCommand`        | function       | -       | Custom callback to generate reproduce command |
| `hintPatterns`               | HintPattern[]  | -       | Error patterns checked before the built-in ones |

### Custom Reproduce Command

You can customize the reproduce command output by providing a callback function. This is useful for wrapping the Playwright command in a shell script or custom runner.

```typescript
import { defineConfig } from '@playwright/test';
import { agenticReporter } from '@looted/agentic-reporter';

export default defineConfig({
  reporter: [
    agenticReporter({
      getReproduceCommand: ({ file, line, project }) => {
        return `./run-e2e.sh ${file}:${line} --project=${project}`;
      },
    }),
  ],
});
```

### Custom Hint Patterns

`hintPatterns` are evaluated before the built-in patterns and the first match wins,
so they can override the default hint or error type for your codebase.

```typescript
import { defineConfig } from '@playwright/test';
import { agenticReporter } from '@looted/agentic-reporter';
import type { HintPattern } from '@looted/agentic-reporter';

const internalFlake: HintPattern = {
  pattern: /ECONNRESET.*internal-service/i,
  hint: 'Internal service dropped the connection. A retry is expected.',
  type: 'network',
};

export default defineConfig({
  reporter: [agenticReporter({ hintPatterns: [internalFlake] })],
});
```

## Run Manifest

When `enableDetailedReport` is on, the reporter writes a run manifest so that
consumers have a durable record of a run — including on green runs, where stdout
may not be retained.

By default it is written to `<outputDir>/agentic-run-manifest.json`. Set
`manifestPath` to keep several sequential invocations (different projects,
`--grep` selections or worker counts) from overwriting each other:

```typescript
agenticReporter({ manifestPath: 'agentic-run-manifest.{project}.json' });
```

- Absolute paths are used as-is; relative paths resolve against the output directory.
- `{project}` is replaced with the first active project name. A reporter instance
  covers the whole run, so a multi-project run expands it once and writes a single
  file — use a literal name, or run each project separately, if you need one file
  per project.
- The default file is unchanged, so single-invocation setups are unaffected.

```json
{
  "runId": "agentic-m1n2g3-4f5a6b",
  "status": "failed",
  "project": "chromium",
  "projects": ["chromium"],
  "totalTests": 45,
  "workers": 4,
  "passed": 42,
  "failed": 2,
  "failedTests": ["e1a2b3c4", "7f3d9a2b"],
  "failures": [
    {
      "testId": "e1a2b3c4",
      "title": "checkout.spec.ts › pay",
      "project": "chromium",
      "file": "tests/checkout.spec.ts",
      "line": 24,
      "location": "tests/checkout.spec.ts:31:49",
      "errorType": "assertion",
      "phase": "assertion",
      "message": "Error: expect(locator).toBeVisible() failed …",
      "attempts": 3,
      "detailsPath": "test-results/checkout_pay_1a2b3c4d-details.xml"
    }
  ],
  "flaky": 1,
  "flakyTests": ["9z8y7x6w"],
  "skipped": 0,
  "notRun": 0,
  "suppressed": 0,
  "globalErrors": 0,
  "durationMs": 14520,
  "writtenAt": "2026-05-30T12:00:00.000Z"
}
```

### Field notes

| Field           | Meaning                                                            |
| --------------- | ------------------------------------------------------------------ |
| `status`        | `"running"` while in flight, then the final Playwright run status.  |
| `project`       | The first active project. Kept for single-project manifests; read `projects` to know the run's real scope. |
| `projects`      | Every project that actually ran, taken from the test suite. A `--project=alpha` run lists only `alpha`, even though the config defines more. |
| `failed` / `failedTests`   | Failures on their final attempt. Always `failed === failedTests.length`. |
| `failures`      | One entry per id in `failedTests`, in the same order: what failed, where, and the shortened message, so a script can act without parsing stdout. `detailsPath` is absent for failures past `maxFailures`; `sameAs` names the first failure when this one repeats it in another project. |
| `flaky` / `flakyTests`     | Tests that failed and then passed on a retry. These are **not** also counted under `failed` / `failedTests`. |
| `skipped`       | Tests Playwright reported as skipped, including `test.skip`, `test.fixme` and a skipped `describe` block. |
| `notRun`        | Tests that produced no outcome. Zero on a completed run; non-zero while `status` is `"running"`, and when a run is cut short by `maxFailures` or a crash. |
| `globalErrors`  | Errors reported outside any test (`onError`): a spec that failed to load, a failing `globalSetup`, a worker crash. Non-zero means some tests may never have been collected, so `totalTests` can be too low. |
| `suppressed`    | Failures beyond the `maxFailures` ceiling, whose verbose detail XML was omitted. Their identities are still present in `failedTests`. |
| `totalTests`    | Every test in the suite across all projects. |

The buckets always account for the whole run:

```
passed + failed + flaky + skipped + notRun === totalTests
```

On a completed run `notRun` is zero, because an intermediate failed attempt is
suppressed and a pass-on-retry is reclassified as flaky, so each test lands in
exactly one bucket. It is non-zero in two situations: while the run is still in
flight, and when the run stops early. The second is the one that matters — it is
what tells you the difference between "two tests failed" and "two tests failed
and five never ran", which a pass rate computed from the other fields would
otherwise conflate.

`failedTests` and `flakyTests` hold Playwright's `TestCase.id`, which is derived
from the test file, title and project and is stable across runs. When a test has
no id (older Playwright or a bare `TestCase`), the sanitized title path is used
instead.

## Output Format

Passing tests print nothing. A failure prints one `<failure>` block; metadata
lives in the attributes, and the markdown carries only what helps fix it:

````xml
<test_run>
  <suite_info total="45" workers="4" project="chromium" server="http://localhost:3000" />

  <failure id="checkout_pay_1a2b3c4d" type="assertion" source="assertion" project="chromium" test_id="b927…" file="tests/checkout.spec.ts" line="24" duration="5120ms" retry="0" tags="@smoke">
    <error_summary>Error: expect(locator).toBeVisible() failed

Locator: getByRole('button', { name: 'Pay' })
Expected: visible
Error: element(s) not found</error_summary>
    <failure_source phase="assertion">assertion failure</failure_source>
    <failed_step>pay › Expect "toBeVisible"</failed_step>
    <context_markdown><![CDATA[
**Test:** checkout.spec.ts › pay
**Location:** `tests/checkout.spec.ts:31:49`

**Code:**
```text
  30 |   await test.step('pay', async () => {
> 31 |     await expect(page.getByRole('button', { name: 'Pay' })).toBeVisible();
     |                                                             ^
```

**Page Snapshot (ARIA):**
```yaml
- heading "Checkout" [level=1]
- button "Pay now"
```

**Hint:** Element visibility check failed. Check the locator, whether the element is rendered, and the page snapshot.
    ]]></context_markdown>
    <reproduce_command>npx playwright test tests/checkout.spec.ts:24 --project=chromium</reproduce_command>
    <details_file>test-results/checkout_pay_1a2b3c4d-details.xml</details_file>
  </failure>

  <flaky_test id="cart_add_5e6f7a8b" type="network" source="runtime" project="chromium" test_id="b927…" file="tests/cart.spec.ts" line="12" duration="900ms" retry="0">
    <error_summary>Error: read ECONNRESET</error_summary>
    <failure_source phase="runtime">test runtime</failure_source>
    <reproduce_command>npx playwright test tests/cart.spec.ts:12 --project=chromium</reproduce_command>
  </flaky_test>

  <result_summary status="failed" passed="43" failed="1" skipped="0" flaky="1" duration="14520ms" />
</test_run>
````

A test that fails the same way in another project prints one line instead of a
second block:

```xml
  <repeated_failure id="firefox_checkout_pay_9f8e7d6c" type="assertion" source="assertion" project="firefox" test_id="c3d4…" file="tests/checkout.spec.ts" line="24" duration="5300ms" retry="0" same_as="checkout_pay_1a2b3c4d" details_file="test-results/firefox_checkout_pay_9f8e7d6c-details.xml" />
```

A failure retried more than once carries `attempts="n"` and a `**Retries:**`
line saying whether every attempt failed the same way. Long Playwright call
logs are shortened to their first and last lines (`maxCallLogLines`).

Further sections appear when they apply: `**Stack:**` (frames beyond the code
frame), `**Caused by:**` (the `Error.cause` chain), `**Further errors (n):**`
(every `expect.soft` failure after the first, each with its own code frame) and
`**Console Logs**`. An error outside any test is printed as a `<global_error>`
block, and the summary gains a `global_errors` count.

### Compared with Playwright's `failures` reporter

Playwright 1.65 added a built-in `failures` reporter. It is a good default for a
human or an agent that reads plain text. This reporter adds: the page's ARIA
snapshot inline, structured XML blocks a script can parse, the run manifest,
failure-source classification and hints, a cap on detailed output, a progress
heartbeat, and support for Playwright 1.40 to 1.64.

## License

MIT
