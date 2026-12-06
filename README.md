# AgenticStream Playwright Reporter

A high-density, token-efficient Playwright reporter designed for autonomous AI coding agents.

## Features

- **Zero-Latency**: Streams to stdout, no file I/O
- **Token Efficiency**: "Silence on Success" - passing tests emit nothing
- **High-Signal**: Captures stack traces, console logs, attachments
- **Artifact-Aware**: Classifies traces, screenshots, videos, snapshots, and missing paths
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
| `maxFailures`                | number/boolean | false   | Max failures before stopping execution        |
| `maxStackFrames`             | number         | 8       | Stack trace depth                             |
| `maxLogLines`                | number         | 5       | Console log lines                             |
| `maxLogChars`                | number         | 500     | Max log characters                            |
| `includeAttachments`         | boolean        | true    | Include trace/screenshot paths                |
| `enableDetailedReport`       | boolean        | true    | Write per-failure detail files and the run manifest |
| `manifestPath`               | string         | -       | Custom run manifest path; see [Run Manifest](#run-manifest) |
| `checkPreviousReports`       | boolean        | false   | Prompt to continue if previous failures exist |
| `previousReportsPolicy`      | string         | prompt  | `prompt`, `warn`, `fail`, or `ignore`         |
| `exitOnExceedingMaxFailures` | boolean        | true    | Abort when `maxFailures` is exceeded; when false the run continues with further failure details suppressed |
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
  "flaky": 1,
  "flakyTests": ["9z8y7x6w"],
  "skipped": 0,
  "notRun": 0,
  "suppressed": 0,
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
| `flaky` / `flakyTests`     | Tests that failed and then passed on a retry. These are **not** also counted under `failed` / `failedTests`. |
| `skipped`       | Tests Playwright reported as skipped, including `test.skip`, `test.fixme` and a skipped `describe` block. |
| `notRun`        | Tests that produced no outcome. Zero on a completed run; non-zero while `status` is `"running"`, and when a run is cut short by `maxFailures` or a crash. |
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

```xml
<test_run>
  <suite_info total="45" workers="4" project="chromium" />

  <failure id="auth_login" type="timeout" file="auth.spec.ts" line="24">
    <error_summary>TimeoutError: Timeout 5000ms exceeded.</error_summary>
    <context_markdown><![CDATA[
**Test:** should login successfully
**File:** `auth.spec.ts:24`

**Error Stack:**
\`\`\`text
at tests/auth.spec.ts:24:20
\`\`\`

**Hint:** Selector missing/hidden? Check element visibility.
    ]]></context_markdown>
    <reproduce_command>npx playwright test auth.spec.ts:24 --project=chromium</reproduce_command>
  </failure>

  <result_summary status="failed" passed="43" failed="2" skipped="0" duration="14520ms" />
</test_run>
```

## License

MIT
