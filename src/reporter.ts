/**
 * AgenticStream Playwright Reporter v2.0
 *
 * A specialized, high-density reporter for autonomous AI coding agents.
 * Outputs structured XML with Markdown payloads for machine-reliable parsing
 * while maximizing LLM natural language reasoning.
 *
 * Features:
 * - Zero-Latency: Streams to stdout (or custom stream), no file I/O
 * - Token Efficiency: "Silence on Success" - passing tests emit nothing
 * - High-Signal: Captures stack traces, console logs, attachments
 * - Overflow Protection: Truncates after N failures to prevent context exhaustion
 * - Library-Ready: Extractable as external npm package
 *
 * @example
 * ```typescript
 * // playwright.config.ts
 * import { defineConfig } from '@playwright/test';
 * import { agenticReporter } from '@looted/agentic-reporter';
 *
 * export default defineConfig({
 *   reporter: [
 *     agenticReporter({ maxFailures: 5 })
 *   ],
 * });
 * ```
 */

import type {
  Reporter,
  FullConfig,
  Suite,
  TestCase,
  TestResult,
  TestStep,
  TestError,
  FullResult,
} from '@playwright/test/reporter';
import * as path from 'path';
import * as fs from 'fs';

import type {
  AgenticReporterOptions,
  ResolvedOptions,
  FailureContext,
  FailurePhase,
  FailureSource,
  ManifestFailure,
  ErrorType,
} from './types';
import { classifyError } from './hints';
import {
  formatHeader,
  formatFailure,
  formatProgress,
  formatOverflowWarning,
  formatSummary,
  formatGlobalError,
  cleanStack,
  sanitizeId,
  escapeXml,
  stripAnsi,
  truncateCallLog,
  formatRepeatedFailure,
} from './formatter';
import { getConsoleLogs, truncateLogs } from './logProcessor';

/** Default configuration values */
const DEFAULTS: ResolvedOptions = {
  maxFailures: Infinity,
  maxStackFrames: 8,
  maxLogLines: 5,
  maxLogChars: 500,
  includeAttachments: true,
  enableDetailedReport: true,
  checkPreviousReports: false,
  previousReportsPolicy: 'prompt',
  exitOnExceedingMaxFailures: true,
  progressInterval: 60000,
  maxSnapshotChars: 1500,
  maxCallLogLines: 6,
  outputStream: process.stdout,
};

/**
 * The phases this reporter can classify a failure into.
 *
 * `data_setup` is deliberately excluded. The only things that used to reach it
 * were the substrings `'seed'`, `'test data'` and `'duplicate annotations'`
 * matched anywhere in the error text or stack — and `'duplicate annotations'` in
 * particular is a Playwright-internal error about duplicate annotations, which
 * has nothing to do with seed data. Nothing structural distinguishes a seed
 * failure from any other setup failure, so the variant stays in the public
 * `FailurePhase` type for consumers that set it, and out of this table.
 */
type ClassifiablePhase = Exclude<FailurePhase, 'data_setup'>;

/**
 * Playwright tags every step with a built-in `category`. Three of them name a
 * phase a failure can come from; the rest are code the test itself wrote.
 *
 * - `hook` — `beforeAll` / `beforeEach` / `afterAll` / `afterEach`
 * - `fixture` — fixture setup and teardown
 * - `expect` — an `expect()` call
 *
 * `pw:api`, `test.step` and `test.attach` are all the test's own code, so they
 * mean `runtime`. Anything unrecognised is treated the same way: a category we
 * do not know is not evidence of a phase we do know.
 */
const STEP_PHASES: Record<string, ClassifiablePhase> = {
  hook: 'setup',
  fixture: 'setup',
  expect: 'assertion',
};

/** Summary used when the step title carries nothing to add. */
const PHASE_SUMMARIES: Record<ClassifiablePhase, string> = {
  setup: 'setup hook',
  assertion: 'assertion failure',
  runtime: 'test runtime',
  unknown: 'unknown failure source',
};

/**
 * Validate and resolve options with defaults.
 */
function resolveOptions(options: AgenticReporterOptions = {}): ResolvedOptions {
  let maxFailures = options.maxFailures;
  // If explicitly undefined, use default (which is now Infinity)
  if (maxFailures === undefined) {
    maxFailures = DEFAULTS.maxFailures;
  }
  // If explicitly false, use Infinity
  if (maxFailures === false) {
    maxFailures = Infinity;
  }

  const resolved: ResolvedOptions = {
    maxFailures: maxFailures as number,
    maxStackFrames: options.maxStackFrames ?? DEFAULTS.maxStackFrames,
    maxLogLines: options.maxLogLines ?? DEFAULTS.maxLogLines,
    maxLogChars: options.maxLogChars ?? DEFAULTS.maxLogChars,
    includeAttachments: options.includeAttachments ?? DEFAULTS.includeAttachments,
    enableDetailedReport: options.enableDetailedReport ?? DEFAULTS.enableDetailedReport,
    checkPreviousReports: options.checkPreviousReports ?? DEFAULTS.checkPreviousReports,
    previousReportsPolicy: options.previousReportsPolicy ?? DEFAULTS.previousReportsPolicy,
    exitOnExceedingMaxFailures:
      options.exitOnExceedingMaxFailures ?? DEFAULTS.exitOnExceedingMaxFailures,
    progressInterval: options.progressInterval ?? DEFAULTS.progressInterval,
    outputStream: options.outputStream ?? DEFAULTS.outputStream,
    getReproduceCommand: options.getReproduceCommand,
    manifestPath: options.manifestPath,
    hintPatterns: options.hintPatterns,
    maxSnapshotChars: options.maxSnapshotChars ?? DEFAULTS.maxSnapshotChars,
    maxCallLogLines: options.maxCallLogLines ?? DEFAULTS.maxCallLogLines,
  };

  // Runtime validation
  if (resolved.maxFailures < 1 && resolved.maxFailures !== Infinity) {
    console.warn('[AgenticReporter] maxFailures must be >= 1 or false, using default');
    resolved.maxFailures = DEFAULTS.maxFailures;
  }
  if (resolved.maxStackFrames < 1) {
    console.warn('[AgenticReporter] maxStackFrames must be >= 1, using default');
    resolved.maxStackFrames = DEFAULTS.maxStackFrames;
  }

  return resolved;
}

/** What `analyze` works out about one failed attempt. */
interface FailureAnalysis {
  errors: TestError[];
  error?: TestError;
  errorMessage: string;
  errorType: ErrorType;
  hint: string;
  failureSource: FailureSource;
  origin?: TestStep;
  projectName: string;
  relativeFile: string;
  errorLocation?: string;
  attempts: TestResult[];
  /** Set when the block was printed as a repeat of another project's failure. */
  sameAs?: string;
}

class AgenticReporter implements Reporter {
  private readonly options: ResolvedOptions;
  private failureCount = 0;
  private passedCount = 0;
  private skippedCount = 0;
  private flakyCount = 0;
  private totalDuration = 0;
  private projectNames = [''];
  private workingServerUrl?: string;
  private suppressedCount = 0;
  private globalErrorCount = 0;
  private stopRequested = false;
  private outputDir = 'test-results';
  private rootDir = process.cwd();
  private readonly runId = `agentic-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  private readonly failedTestIds: string[] = [];
  private readonly flakyTestIds: string[] = [];
  private readonly manifestFailures: ManifestFailure[] = [];
  /** First failure printed for each test + error, so a repeat in another project is not. */
  private readonly printedFailures = new Map<string, string>();
  private existingReports = new Set<string>();
  private pendingFileOps: Promise<void>[] = [];
  private failedTestIdCounts = new Map<string, number>();
  private totalTestsCount = 0;
  private workers = 0;
  private startTime = 0;
  private progressTimer?: NodeJS.Timeout;

  constructor(options: AgenticReporterOptions = {}) {
    this.options = resolveOptions(options);
  }

  onBegin(config: FullConfig, suite: Suite): void {
    this.totalTestsCount = suite.allTests().length;
    this.startTime = Date.now();
    const workers = config.workers;
    this.workers = workers;
    this.outputDir = this.resolveOutputDir(config);
    // Paths are shown relative to where the config lives, which is where an
    // agent runs `npx playwright test` from. `config.rootDir` is the test
    // directory, which would make the paths in a reproduce command wrong.
    this.rootDir = config.configFile ? path.dirname(config.configFile) : this.rootDir;
    this.scanExistingReports();

    // Extract base URL / webServer URL
    if (config.webServer?.url) {
      this.workingServerUrl = config.webServer.url;
    } else if (config.projects.length > 0 && config.projects[0].use?.baseURL) {
      this.workingServerUrl = config.projects[0].use.baseURL;
    }

    // Resolve the active project from the suite, not the config. `config.projects`
    // lists every project defined in playwright.config.ts regardless of which ones
    // `--project=...` selected, so it always reports the first defined project.
    const activeProjects = (suite.suites ?? [])
      .map((projectSuite) => projectSuite.project()?.name)
      .filter((name): name is string => Boolean(name));

    if (activeProjects.length > 0) {
      this.projectNames = activeProjects;
    } else if (config.projects.length > 0) {
      this.projectNames = [config.projects[0].name || ''];
    }

    // Check for previous failures if enabled
    if (this.options.checkPreviousReports) {
      this.checkForExistingReports();
    } else if (
      this.options.enableDetailedReport &&
      this.options.previousReportsPolicy !== 'ignore'
    ) {
      this.warnAboutStaleArtifacts();
    }

    if (this.options.enableDetailedReport) {
      this.writeRunManifest('running');
    }

    this.write(
      formatHeader(this.totalTestsCount, workers, this.projectName, this.workingServerUrl)
    );

    if (this.options.progressInterval !== false && this.options.progressInterval > 0) {
      this.progressTimer = setInterval(() => {
        this.emitProgress();
      }, this.options.progressInterval);
      // Ensure timer doesn't keep process alive
      if (this.progressTimer.unref) {
        this.progressTimer.unref();
      }
    }
  }

  /**
   * Stop the run once the failure ceiling is exceeded.
   *
   * This used to call `process.exit(1)`, which skipped `globalTeardown`, web
   * server shutdown, Playwright's own cleanup and our pending detail-file
   * writes. Playwright stops a run cleanly on Ctrl-C: it stops the workers, runs
   * teardown and calls `onEnd`. Emitting `SIGINT` on the process takes that same
   * path. It is an event rather than a real signal, so it behaves the same on
   * Windows, where `process.kill(pid, 'SIGINT')` would terminate the process.
   *
   * Every Playwright version in the peer range listens for `SIGINT` in the
   * runner (checked on 1.40 and 1.66). When nothing listens, the reporter is
   * not running under Playwright's runner and there is no cleanup to take part
   * in, so it falls back to finalizing and exiting.
   */
  private stopRun(): void {
    if (this.stopRequested) return;
    this.stopRequested = true;

    if (process.listenerCount('SIGINT') > 0) {
      process.emit('SIGINT', 'SIGINT');
      return;
    }

    this.printFooter('failed');
    if (this.options.enableDetailedReport) {
      this.writeRunManifest('failed');
    }
    process.exit(1);
  }

  private emitProgress(): void {
    const elapsed = Date.now() - this.startTime;
    this.write(
      formatProgress(
        this.passedCount,
        this.failureCount,
        this.skippedCount,
        this.flakyCount,
        this.totalTestsCount,
        elapsed
      )
    );
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  onStdOut(chunk: string | Buffer, test?: TestCase, result?: TestResult): void {
    // Swallow logs - they are captured in result.stdout and reported on failure
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  onStdErr(chunk: string | Buffer, test?: TestCase, result?: TestResult): void {
    // Swallow logs - they are captured in result.stderr and reported on failure
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    this.totalDuration += result.duration;

    if (result.status === 'skipped') {
      this.skippedCount++;
      return;
    }

    const failureId = sanitizeId(test.titlePath().join('_'));
    const testId = this.getTestId(test, failureId);

    if (result.status === 'passed') {
      if (result.retry === 0) {
        this.passedCount++;
        this.deleteFailureReport(failureId);
      } else {
        // Passed on retry -> Flaky
        this.flakyCount++;
        // If we previously counted this as a failure (due to incorrect suppression),
        // we should correct the stats now that it has passed. A flaky test is not a
        // failure, so it must also leave `failedTests` — that array is kept in sync
        // with `failed` so consumers can reconcile the manifest.
        const previousFailures = this.failedTestIdCounts.get(failureId) || 0;
        if (previousFailures > 0) {
          this.failureCount -= previousFailures;
          this.failedTestIdCounts.delete(failureId);
          const recordedIndex = this.failedTestIds.indexOf(testId);
          if (recordedIndex !== -1) {
            this.failedTestIds.splice(recordedIndex, 1);
          }
          const entryIndex = this.manifestFailures.findIndex((f) => f.testId === testId);
          if (entryIndex !== -1) {
            this.manifestFailures.splice(entryIndex, 1);
          }
        }
        this.flakyTestIds.push(testId);

        // We want to report flaky tests as failures so AI knows what went wrong.
        // We find the most recent failed result for this test.
        const failedResult = test.results
          .slice()
          .reverse()
          .find(
            (r) => r.status === 'failed' || r.status === 'timedOut' || r.status === 'interrupted'
          );
        if (failedResult) {
          // Diagnostic output only: a flaky test recovered, so it is deliberately
          // not recorded in `failedTests`.
          this.emitFailure(
            test,
            failedResult,
            failureId,
            this.analyze(test, failedResult),
            'flaky'
          );
        }
      }
      return;
    }

    // A test cut off by our own stop request did not fail: it never finished.
    // Leaving it out of every bucket reports it as `notRun`, which is the truth.
    if (this.stopRequested && result.status === 'interrupted') {
      return;
    }

    // Failure Case
    // Only count/emit if this is the final attempt
    const retries = test.retries ?? 0;
    if (result.retry < retries) {
      // Intermediate failure - suppress
      return;
    }

    // Count as failure (includes 'failed', 'timedOut', 'interrupted')
    this.failureCount++;
    const current = this.failedTestIdCounts.get(failureId) || 0;
    this.failedTestIdCounts.set(failureId, current + 1);
    // Record the identity before the overflow guard: the test did fail, only its
    // verbose detail block is suppressed.
    this.failedTestIds.push(testId);
    const analysis = this.analyze(test, result);
    const entry = this.toManifestFailure(test, testId, analysis);
    this.manifestFailures.push(entry);

    // Overflow Guard: stop emitting details if too many failures
    if (this.failureCount > this.options.maxFailures) {
      this.suppressedCount++;

      // The `<overflow_warning>` in the footer says what was suppressed; a
      // separate plain-text notice here only repeated it.
      if (this.options.exitOnExceedingMaxFailures) {
        this.stopRun();
      }

      // Keep running, but stop spending tokens on further detail blocks.
      return;
    }

    entry.detailsPath = this.emitFailure(test, result, failureId, analysis);
    entry.sameAs = analysis.sameAs;
  }

  /**
   * Errors raised outside any test: a test file that fails to compile or import,
   * a failing `globalSetup`, a worker that crashed between tests. Without this
   * hook a broken spec produced `total="0" failed="0"` and nothing else.
   *
   * Playwright 1.62 added a second `workerInfo` argument; it is not needed here,
   * and leaving it out keeps the signature valid for older versions.
   */
  onError(error: TestError): void {
    this.globalErrorCount++;
    this.write(
      formatGlobalError({
        message: stripAnsi(error.message ?? error.value ?? 'Unknown error')
          .split(this.rootDir + path.sep)
          .join(''),
        location: this.formatLocation(error.location),
        snippet: stripAnsi(error.snippet ?? '') || undefined,
        stack:
          this.framesOnly(
            error.stack,
            this.options.maxStackFrames,
            error.snippet ? error.location : undefined
          ) || undefined,
      })
    );
  }

  onEnd(result: FullResult): Promise<void> | void {
    if (this.progressTimer) {
      clearInterval(this.progressTimer);
      this.progressTimer = undefined;
    }

    // Stopping the run ourselves makes Playwright report it as interrupted. To a
    // reader the run failed: the failure ceiling was exceeded.
    const status = this.stopRequested && result.status === 'interrupted' ? 'failed' : result.status;

    const finalize = (): void => {
      if (this.options.enableDetailedReport) {
        this.writeRunManifest(status);
      }
      this.printFooter(status);
    };

    if (this.pendingFileOps.length === 0) {
      finalize();
      return;
    }

    return Promise.all(this.pendingFileOps).then(finalize);
  }

  private printFooter(status: string): void {
    // Emit overflow warning if failures were suppressed
    if (this.suppressedCount > 0) {
      this.write(
        formatOverflowWarning(
          this.options.maxFailures,
          this.suppressedCount,
          this.options.exitOnExceedingMaxFailures
        )
      );
    }

    // Emit summary
    this.write(
      formatSummary(
        status,
        this.passedCount,
        this.failureCount,
        this.skippedCount,
        this.flakyCount,
        this.totalDuration,
        this.globalErrorCount
      )
    );
  }

  /**
   * Everything about a failed attempt that both the stdout block and the
   * manifest need, worked out once.
   */
  private analyze(test: TestCase, result: TestResult): FailureAnalysis {
    const errors: TestError[] =
      result.errors && result.errors.length > 0
        ? result.errors
        : result.error
          ? [result.error]
          : [];
    const error = result.error ?? errors[0];
    const errorMessage = stripAnsi(error?.message ?? error?.value ?? 'Unknown error');
    const { type: errorType, hint } = classifyError(errorMessage, this.options.hintPatterns);
    const { source: failureSource, origin } = this.classifyFailureSource(result);
    return {
      errors,
      error,
      errorMessage,
      errorType,
      hint,
      failureSource,
      origin,
      projectName: this.getProjectName(test),
      relativeFile: this.relativePath(test.location.file),
      errorLocation: this.formatLocation(error?.location),
      attempts: this.failedAttempts(test, result),
    };
  }

  /**
   * Every failed attempt of the test up to and including `result`. Playwright
   * appends each attempt to `test.results` before reporting it.
   */
  private failedAttempts(test: TestCase, result: TestResult): TestResult[] {
    const all = (test.results ?? []).filter((r) => r.retry <= result.retry);
    if (!all.includes(result)) all.push(result);
    return all.filter((r) => r.status !== 'passed' && r.status !== 'skipped');
  }

  /**
   * Whether the retries failed the same way. The same error every time points
   * to a real bug; different errors point to flakiness or order dependence.
   */
  private describeAttempts(
    attempts: TestResult[],
    outcome: 'failed' | 'flaky'
  ): string | undefined {
    if (outcome === 'flaky' || attempts.length < 2) return undefined;
    const messages = attempts.map((r) =>
      stripAnsi(r.error?.message ?? r.error?.value ?? 'Unknown error')
    );
    const distinct = [...new Set(messages)];
    if (distinct.length === 1) {
      return `Failed all ${attempts.length} attempts with the same error, so this is likely a real bug rather than a flake.`;
    }

    const final = messages[messages.length - 1];
    const earlier = distinct
      .filter((m) => m !== final)
      .slice(0, 3)
      .map((m) => `- ${this.capText(m.split('\n')[0], 200)}`);
    return [
      `Failed ${attempts.length} attempts with ${distinct.length} different errors, which points to flakiness or order dependence. Earlier errors:`,
      ...earlier,
    ].join('\n');
  }

  /** The manifest's record of one failure, kept to what a script needs. */
  private toManifestFailure(
    test: TestCase,
    testId: string,
    analysis: FailureAnalysis
  ): ManifestFailure {
    return {
      testId,
      title: this.titlePath(test, analysis.projectName),
      project: analysis.projectName,
      file: analysis.relativeFile,
      line: test.location.line,
      location: analysis.errorLocation,
      errorType: analysis.errorType,
      phase: analysis.failureSource.phase,
      message: this.capText(
        truncateCallLog(analysis.errorMessage, this.options.maxCallLogLines),
        500
      ),
      attempts: Math.max(1, analysis.attempts.length),
    };
  }

  /**
   * Emit a single failure block with full context. Returns the details file
   * path, when one is written.
   */
  private emitFailure(
    test: TestCase,
    result: TestResult,
    failureId: string,
    analysis: FailureAnalysis,
    outcome: 'failed' | 'flaky' = 'failed'
  ): string | undefined {
    const {
      errors,
      error,
      errorMessage,
      errorType,
      hint,
      failureSource,
      origin,
      projectName,
      relativeFile,
    } = analysis;
    const testId = this.getTestId(test, failureId);
    const fullTitlePath = this.titlePath(test, projectName);
    let detailsPath: string | undefined;

    // NOTE: identity bookkeeping lives in `onTestEnd`, not here. `emitFailure` is
    // also used to surface diagnostics for flaky tests, which must not be recorded
    // as failures.

    const reproduceCommand = this.options.getReproduceCommand
      ? this.options.getReproduceCommand({
          file: test.location.file,
          line: test.location.line,
          project: projectName,
          title: test.title,
        })
      : this.defaultReproduceCommand(relativeFile, test.location.line, projectName);

    const fullLogs = this.options.enableDetailedReport
      ? this.getConsoleLogs(result, Infinity, Infinity)
      : '';

    const errorKey = (e: TestError): string =>
      `${e.message ?? e.value ?? ''}@${this.formatLocation(e.location) ?? ''}`;
    const primaryKey = error ? errorKey(error) : '';
    // `result.error` is normally `result.errors[0]`, but compare by content so a
    // copy is not printed twice. Only the first match is dropped: two soft
    // assertions failing identically in a loop are still two failures.
    const primaryIndex = errors.findIndex((e) => errorKey(e) === primaryKey);
    const furtherErrors = errors.filter((_, index) => index !== primaryIndex);

    const pageSnapshot = this.readPageSnapshot(result);
    const stdoutSnapshot = this.truncateSnapshot(pageSnapshot);
    const tags = (test as TestCase & { tags?: string[] }).tags;
    const attachments = this.options.includeAttachments ? this.getAttachments(result) : [];
    // With the snapshot inline, the `error-context` file adds nothing the block
    // does not already show.
    const listAttachments = (snapshotShown: boolean): string =>
      attachments
        .filter((a) => !(snapshotShown && a.name === 'error-context'))
        .map((a) => a.line)
        .join('\n');

    // Generate detailed report asynchronously
    //
    // The two variants below differ in the stack and log limits, the snapshot
    // limit, and only the stdout copy can name the details file. Building the
    // shared fields once keeps them from drifting apart.
    const baseContext: Omit<
      FailureContext,
      'stack' | 'logs' | 'detailsPath' | 'pageSnapshot' | 'attachments' | 'additionalErrors'
    > = {
      failureId,
      errorType,
      outcome,
      projectName,
      testId,
      fullTitlePath,
      failureSource,
      fileName: relativeFile,
      lineNumber: test.location.line,
      duration: result.duration,
      retry: result.retry,
      errorMessage,
      errorLocation: this.formatLocation(error?.location),
      snippet: stripAnsi(error?.snippet ?? '') || undefined,
      cause: this.describeCause(error),
      failedStep: origin ? this.describeStep(origin) : undefined,
      tags: tags && tags.length > 0 ? tags : undefined,
      attempts: analysis.attempts.length,
      attemptsSummary: this.describeAttempts(analysis.attempts, outcome),
      hint,
      title: test.title,
      reproduceCommand,
    };

    if (this.options.enableDetailedReport) {
      const fullContext: FailureContext = {
        ...baseContext,
        // The details file is the full record, so it always uses the full block.
        outcome: 'failed',
        stack: this.framesOnly(error?.stack, 1000), // High limit for detailed report
        logs: fullLogs,
        pageSnapshot,
        attachments: listAttachments(Boolean(pageSnapshot)),
        additionalErrors: furtherErrors.map((e) => this.describeError(e, Infinity)),
      };

      const fileContent = formatFailure(fullContext, {
        ...this.options,
        maxLogLines: Infinity,
      });

      const fileName = `${failureId}-details.xml`;
      const fullPath = path.join(this.outputDir, fileName);
      detailsPath = this.relativePath(fullPath);

      const writeOp = fs.promises
        .mkdir(this.outputDir, { recursive: true })
        .then(() => fs.promises.writeFile(fullPath, fileContent))
        .then(() => {
          this.existingReports.add(fileName);
        })
        .catch((err) => {
          console.warn(`[AgenticReporter] Failed to write detailed report to ${fullPath}:`, err);
        });

      this.pendingFileOps.push(writeOp);
    }

    // A failure identical to one already printed for another project (same
    // test, same error) gets a one-line reference instead of the whole block.
    const repeatKey = `${relativeFile}:${test.location.line}:${test.title}|${analysis.errorLocation ?? ''}|${errorMessage}`;
    const firstId = outcome === 'failed' ? this.printedFailures.get(repeatKey) : undefined;
    if (firstId) {
      analysis.sameAs = firstId;
      this.write(
        formatRepeatedFailure(
          { ...baseContext, stack: '', logs: '', attachments: '', detailsPath },
          firstId
        )
      );
      return detailsPath;
    }
    if (outcome === 'failed') this.printedFailures.set(repeatKey, failureId);

    // Emit standard output synchronously to maintain correct ordering
    const context: FailureContext = {
      ...baseContext,
      errorMessage: truncateCallLog(errorMessage, this.options.maxCallLogLines),
      attachments: listAttachments(Boolean(stdoutSnapshot)),
      additionalErrors: furtherErrors.map((e) =>
        this.describeError(e, this.options.maxCallLogLines)
      ),
      stack: this.framesOnly(
        error?.stack,
        this.options.maxStackFrames,
        error?.snippet ? error.location : undefined
      ),
      logs: this.options.enableDetailedReport
        ? truncateLogs(fullLogs, this.options.maxLogLines, this.options.maxLogChars)
        : this.getConsoleLogs(result, this.options.maxLogLines, this.options.maxLogChars),
      pageSnapshot: stdoutSnapshot,
      detailsPath,
    };

    this.write(formatFailure(context, this.options));
    return detailsPath;
  }

  /**
   * The title path without its empty root segment and without the project
   * name, which the `project` attribute already carries. Playwright's title
   * path is `['', project, file, ...describes, title]`.
   */
  private titlePath(test: TestCase, projectName: string): string {
    return test
      .titlePath()
      .filter((segment, index) => segment.trim() && !(index === 1 && segment === projectName))
      .join(' › ');
  }

  /**
   * Stack frames only. `error.stack` repeats the message the block already
   * carries, and a stack with no frames at all (a thrown string, a syntax
   * error) is nothing but that message.
   */
  private framesOnly(
    stack: string | undefined,
    maxFrames: number,
    shownLocation?: TestError['location']
  ): string {
    if (!stack || !/^\s*at\s/m.test(stack)) return '';
    let frames = cleanStack(stack, maxFrames + (shownLocation ? 1 : 0));

    // The code frame already points at the error location, so a frame for that
    // same spot only repeats it.
    if (shownLocation) {
      const at = `${shownLocation.file}:${shownLocation.line}:${shownLocation.column}`;
      frames = frames
        .split('\n')
        .filter((line) => !line.trimEnd().replace(/\)$/, '').endsWith(at))
        .slice(0, maxFrames)
        .join('\n');
    }

    // Same prefix as every other path in the block: drop it.
    return frames.split(this.rootDir + path.sep).join('');
  }

  /** `file:line:column`, relative to the root directory. */
  private formatLocation(location: TestError['location']): string | undefined {
    if (!location) return undefined;
    return `${this.relativePath(location.file)}:${location.line}:${location.column}`;
  }

  /**
   * A path relative to the config's rootDir when it lies inside it. Absolute
   * paths repeat the same prefix in every attachment and command.
   */
  private relativePath(filePath: string): string {
    const relative = path.relative(this.rootDir, filePath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return filePath;
    return relative;
  }

  private defaultReproduceCommand(file: string, line: number, project: string): string {
    const projectArg = project
      ? ` --project=${/[\s"'$`\\]/.test(project) ? JSON.stringify(project) : project}`
      : '';
    return `npx playwright test ${file}:${line}${projectArg}`;
  }

  /**
   * One further error (e.g. a later `expect.soft`): location, message and code
   * frame, as Playwright's own `failures` reporter shows each soft assertion.
   * The message is capped so a long call log cannot crowd out the rest.
   */
  private describeError(error: TestError, maxCallLogLines: number): string {
    const parts: string[] = [];
    const location = this.formatLocation(error.location);
    if (location) parts.push(location);
    const message = truncateCallLog(
      stripAnsi(error.message ?? error.value ?? 'Unknown error'),
      maxCallLogLines
    );
    parts.push(maxCallLogLines === Infinity ? message : this.capText(message, 1000));
    const snippet = stripAnsi(error.snippet ?? '');
    if (snippet) parts.push('', snippet);
    return parts.join('\n');
  }

  /** The `TestError.cause` chain, at most three levels deep. */
  private describeCause(error: TestError | undefined): string | undefined {
    const lines: string[] = [];
    let cause = error?.cause;
    while (cause && lines.length < 3) {
      lines.push(this.capText(stripAnsi(cause.message ?? cause.value ?? 'Unknown error'), 500));
      cause = cause.cause;
    }
    return lines.length > 0 ? lines.join('\n') : undefined;
  }

  private capText(text: string, maxChars: number): string {
    return text.length > maxChars ? `${text.slice(0, maxChars)}[...truncated]` : text;
  }

  /**
   * Where the failing step sits, e.g. `submit form › Click getByRole('button')`.
   *
   * Playwright 1.64 added `subtitle` (the target locator or URL) and `params`;
   * on older versions the title alone carries the API call. A bare `expect` step
   * only restates the error message, so it is left out unless a `test.step`
   * wraps it.
   */
  private describeStep(step: TestStep): string | undefined {
    const parents: string[] = [];
    for (let parent = step.parent; parent; parent = parent.parent) {
      const title = (parent.title ?? '').trim();
      if (parent.category === 'test.step' && title) parents.unshift(title);
    }
    if (step.category === 'expect' && parents.length === 0) return undefined;

    const extended = step as TestStep & { subtitle?: string; params?: Record<string, unknown> };
    const locator = extended.params?.locator;
    const subtitle = extended.subtitle ?? (typeof locator === 'string' ? locator : undefined);
    const title = (step.title ?? '').trim();
    parents.push(subtitle ? `${title} ${subtitle}` : title);
    return parents.filter(Boolean).join(' › ') || undefined;
  }

  /**
   * The page's ARIA snapshot from Playwright's `error-context` attachment.
   *
   * Playwright writes `error-context.md` on failure; its `yaml` block is the
   * accessibility tree of the page when the test failed, which is far cheaper
   * than HTML and is what an agent needs to fix a locator. Older versions put
   * the content in the attachment body, newer ones in a file.
   */
  private readPageSnapshot(result: TestResult): string | undefined {
    const attachment = (result.attachments ?? []).find((a) => a.name === 'error-context');
    if (!attachment) return undefined;

    let content: string;
    try {
      if (attachment.body) {
        content = attachment.body.toString('utf-8');
      } else if (attachment.path) {
        content = fs.readFileSync(attachment.path, 'utf-8');
      } else {
        return undefined;
      }
    } catch {
      return undefined;
    }

    const match = /```yaml\r?\n([\s\S]*?)\r?\n```/.exec(String(content));
    const snapshot = match?.[1]?.trim();
    return snapshot || undefined;
  }

  private truncateSnapshot(snapshot: string | undefined): string | undefined {
    const max = this.options.maxSnapshotChars;
    if (!snapshot || max <= 0) return undefined;
    if (snapshot.length <= max) return snapshot;
    return `${snapshot.slice(0, max)}\n# [...truncated, full snapshot in the details file]`;
  }

  /** Extract console logs from test result */
  private getConsoleLogs(result: TestResult, maxLines: number, maxChars: number): string {
    return getConsoleLogs(result, maxLines, maxChars);
  }

  /** Get attachment paths (traces, screenshots) */
  private getAttachments(result: TestResult): Array<{ name: string; line: string }> {
    if (!result.attachments || result.attachments.length === 0) {
      return [];
    }

    const lines: Array<{ name: string; line: string }> = [];
    for (const attachment of result.attachments) {
      if (attachment.path) {
        const name = attachment.name || 'attachment';
        const type = this.classifyAttachment(name, attachment.path);
        const exists = fs.existsSync(attachment.path) ? 'exists' : 'missing';
        // `trace (trace, …)` says the same word twice.
        const label = type === name ? exists : `${type}, ${exists}`;
        lines.push({
          name,
          line: `- ${name} (${label}): \`${this.relativePath(attachment.path)}\``,
        });
      }
    }
    return lines;
  }

  private classifyAttachment(name: string, attachmentPath: string): string {
    const normalized = `${name} ${attachmentPath}`.toLowerCase();
    if (normalized.includes('trace') || normalized.endsWith('.zip')) return 'trace';
    if (
      normalized.includes('screenshot') ||
      normalized.endsWith('.png') ||
      normalized.endsWith('.jpeg')
    ) {
      return 'screenshot';
    }
    if (normalized.includes('video') || normalized.endsWith('.webm')) return 'video';
    if (normalized.includes('error-context')) return 'error-context';
    if (normalized.includes('snapshot') || normalized.endsWith('.html')) return 'snapshot-html';
    if (normalized.includes('console') || normalized.endsWith('.log')) return 'console-log';
    return 'attachment';
  }

  /**
   * Works out which phase a failure came from.
   *
   * This used to substring-match the error message and stack for `'beforeeach'`,
   * `'fixture'`, `'seed'`, `'to be'` and `'locator'`. Those produced confident
   * wrong answers: `'to be'` matches any prose containing those two words,
   * `'fixture'` matches a stack frame that merely *mentions* a fixture, and a
   * file path containing `seed` was enough to relabel a runtime error as a data
   * problem.
   *
   * Playwright already knows the answer. Every step carries a built-in
   * `category`, and a failure is attached to every step on the path from the
   * failing step up to the root — so the deepest step carrying *this* error is
   * the origin, and its category names the phase.
   */
  private classifyFailureSource(result: TestResult): {
    source: FailureSource;
    origin?: TestStep;
  } {
    const steps = result.steps;

    if (!steps || steps.length === 0) {
      // Nothing ran far enough to record a step: an import error, or a failure
      // before the test body started. Guessing from the message is what got us
      // here; saying so is better.
      return { source: { phase: 'unknown', summary: PHASE_SUMMARIES.unknown } };
    }

    const error = result.error;
    const message = error?.message ?? error?.value;
    // With no message there is nothing to correlate a step against, and
    // matching on the empty string would latch onto whichever step happened to
    // carry an error with no message of its own.
    const origin = message ? this.findFailureOrigin(steps, message) : undefined;

    if (!origin) {
      // Steps were recorded but none carries this error. The test body threw
      // outside any step, or the run timed out mid-step. Both are runtime.
      return { source: { phase: 'runtime', summary: PHASE_SUMMARIES.runtime } };
    }

    // `hasOwn` rather than a plain index: `category` comes from outside this
    // module, and a plain object also answers for `constructor`, `toString` and
    // the rest of `Object.prototype`. An inherited hit would hand back a
    // function instead of `undefined`, and the `?? 'runtime'` below would not
    // catch it.
    const phase = Object.hasOwn(STEP_PHASES, origin.category)
      ? STEP_PHASES[origin.category]
      : 'runtime';

    // A setup step's title is the useful part — it says *which* hook or
    // fixture, which no fixed string can. A blank title says nothing, so the
    // generic summary is the better answer; a padded one must not leak its
    // padding into the XML.
    const title = (origin.title ?? '').trim();
    if (phase === 'setup' && title) {
      return { source: { phase, summary: title }, origin };
    }

    return { source: { phase, summary: PHASE_SUMMARIES[phase] }, origin };
  }

  /**
   * The innermost step whose error is the one being reported.
   *
   * A failure is attached to every step on the path from the failing step up to
   * the root, so the answer is the *deepest* match — which is what searching
   * each step's children before the step itself buys. An outer wrapper must not
   * win over what it wraps.
   *
   * Two siblings carrying the same message is not something Playwright produces,
   * so which one wins between them is arbitrary and is deliberately not
   * asserted.
   */
  private findFailureOrigin(steps: TestStep[], message: string): TestStep | undefined {
    for (const step of steps) {
      const nested = step.steps ? this.findFailureOrigin(step.steps, message) : undefined;
      if (nested) return nested;

      // `value` is what Playwright records when anything other than an Error was
      // thrown, in which case there is no `message` to compare.
      if (step.error && (step.error.message ?? step.error.value) === message) {
        return step;
      }
    }

    return undefined;
  }

  private getTestId(test: TestCase, fallback: string): string {
    const candidate = (test as TestCase & { id?: string }).id;
    return candidate && candidate.trim() ? candidate : fallback;
  }

  /**
   * The first active project: what a single-project run reports, and the
   * fallback for a test whose parent suite carries no project. Derived from
   * `projectNames` so the two cannot drift.
   */
  private get projectName(): string {
    return this.projectNames[0];
  }

  private getProjectName(test: TestCase): string {
    const parentSuite = (test as TestCase & { parent?: Suite }).parent;
    return parentSuite?.project()?.name || this.projectName;
  }

  private resolveOutputDir(config: FullConfig): string {
    const configWithOutputDir = config as FullConfig & { outputDir?: string };
    return configWithOutputDir.outputDir ?? config.projects[0]?.outputDir ?? 'test-results';
  }

  /**
   * Tests with no outcome yet. Zero on a completed run; non-zero while the run
   * is in flight, and when it is cut short — the `maxFailures` guard exits the
   * process, and a crash leaves the rest with no `onTestEnd`.
   *
   * Derived rather than counted, so it cannot disagree with the buckets it
   * reconciles against. Clamped because a negative count in a manifest a CI
   * script reads is worse than an optimistic one; only reachable if a harness
   * calls `onTestEnd` without `onBegin`.
   */
  private get notRunCount(): number {
    const accounted = this.passedCount + this.failureCount + this.flakyCount + this.skippedCount;
    return Math.max(0, this.totalTestsCount - accounted);
  }

  private writeRunManifest(status: string): void {
    const manifestPath = this.resolveManifestPath();
    const manifest = {
      runId: this.runId,
      status,
      project: this.projectName,
      projects: this.projectNames,
      totalTests: this.totalTestsCount,
      workers: this.workers,
      passed: this.passedCount,
      failed: this.failureCount,
      failedTests: this.failedTestIds,
      failures: this.manifestFailures,
      flaky: this.flakyCount,
      flakyTests: this.flakyTestIds,
      skipped: this.skippedCount,
      notRun: this.notRunCount,
      suppressed: this.suppressedCount,
      globalErrors: this.globalErrorCount,
      durationMs: this.totalDuration,
      writtenAt: new Date().toISOString(),
    };

    try {
      // The manifest may live outside the output directory (absolute manifestPath)
      // or in a subdirectory of it, so create whatever directory it resolves to.
      fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    } catch (err) {
      console.warn(`[AgenticReporter] Failed to write run manifest to ${manifestPath}:`, err);
    }
  }

  /** Resolve where the run manifest is written, honouring the `manifestPath` option. */
  private resolveManifestPath(): string {
    const configured = this.options.manifestPath;
    if (!configured) {
      return path.join(this.outputDir, 'agentic-run-manifest.json');
    }
    // Sanitize so a `{project}` placeholder cannot escape the output directory.
    const expanded = configured.replace(/\{project\}/g, this.projectName.replace(/[\\/]/g, '_'));
    return path.isAbsolute(expanded) ? expanded : path.join(this.outputDir, expanded);
  }

  private scanExistingReports(): void {
    if (!this.options.enableDetailedReport || !fs.existsSync(this.outputDir)) return;

    try {
      const files = fs.readdirSync(this.outputDir);
      for (const file of files) {
        if (file.endsWith('-details.xml')) {
          this.existingReports.add(file);
        }
      }
    } catch {
      // Ignore directory read errors
    }
  }

  private warnAboutStaleArtifacts(): void {
    if (!fs.existsSync(this.outputDir)) return;
    const manifestPath = this.resolveManifestPath();
    if (!fs.existsSync(manifestPath)) return;

    try {
      const reportFiles = fs
        .readdirSync(this.outputDir)
        .filter((file) => file.endsWith('-details.xml'));
      if (reportFiles.length === 0) return;
      const rawManifest = fs.readFileSync(manifestPath, 'utf-8');
      const parsedManifest = JSON.parse(rawManifest) as { runId?: string };
      const previousRunId = parsedManifest.runId ?? 'unknown';
      this
        .write(`<stale_artifact_warning previous_run_id="${escapeXml(previousRunId)}" stale_reports="${reportFiles.length}">
  <message>Existing failure detail files may belong to a previous run. Compare with agentic-run-manifest.json before trusting mixed artifacts.</message>
  <failures>
${reportFiles.map((file) => `    <failure>${escapeXml(file)}</failure>`).join('\n')}
  </failures>
</stale_artifact_warning>`);
    } catch (err) {
      this.write(`[AgenticReporter] Failed to inspect stale artifacts: ${err}`);
    }
  }

  /** Write output to the configured stream */
  private write(content: string): void {
    this.options.outputStream.write(content + '\n');
  }

  /** Check for existing failure reports and prompt user */
  private checkForExistingReports(): void {
    const reportFiles = Array.from(this.existingReports);

    if (reportFiles.length > 0) {
      const failureList = reportFiles
        .map((f) => `    <failure>${escapeXml(f)}</failure>`)
        .join('\n');

      if (this.options.previousReportsPolicy === 'ignore') return;

      if (this.options.previousReportsPolicy === 'warn') {
        this.writeStaleReportsWarning(failureList, 'warn');
        return;
      }

      if (this.options.previousReportsPolicy === 'fail') {
        this.write(`
<agentic-prompt type="error">
  <title>Previous Failure Reports Detected</title>
  <policy>fail</policy>
  <message>Previous failure reports exist. Refusing to continue.</message>
  <failures>
${failureList}
  </failures>
</agentic-prompt>`);
        process.exit(1);
        return;
      }

      // A prompt is only answerable with a terminal. On a non-TTY stdin — CI, a
      // pipe, a redirected run — `readSync` returns nothing and the run would
      // exit(1) with a bare "Exiting..." and no explanation. Degrade to the
      // warning instead: `checkPreviousReports` was opted into explicitly, so
      // the information still has to reach the log, but it must not wedge the
      // run or silently discard what was asked for.
      if (!process.stdin.isTTY) {
        this.writeStaleReportsWarning(failureList, 'warn');
        return;
      }

      this.write(`
<agentic-prompt type="decision">
  <title>Previous Failure Reports Detected</title>
  <message>The following tests failed in the previous run:</message>
  <failures>
${failureList}
  </failures>
  <instruction>
    Analyze the code and fix these errors before running the full suite.
    Running tests without fixing errors wastes tokens.
  </instruction>
  <question>Do you want to ignore these failures and run the tests anyway? (y/n)</question>
</agentic-prompt>
> `);

      try {
        const buffer = Buffer.alloc(1);
        const bytesRead = fs.readSync(0, buffer, 0, 1, null);
        // Decode only what was read. At EOF (Ctrl-D) `readSync` returns 0 and
        // leaves the buffer zero-filled, so decoding the whole buffer yields
        // "\u0000" — which `trim()` does not strip, since NUL is not ECMAScript
        // whitespace, and which would then read as an answer of "no".
        const response = buffer.subarray(0, bytesRead).toString('utf-8').toLowerCase().trim();

        if (response !== 'y') {
          this.write('Exiting...');
          process.exit(1);
        }
      } catch (err) {
        this.write(`
[AgenticReporter] Failed to read input: ${err}. Proceeding...`);
      }
    }
  }

  /** Non-fatal "previous failure reports detected" block. */
  private writeStaleReportsWarning(failureList: string, policy: string): void {
    this.write(`
<agentic-prompt type="warning">
  <title>Previous Failure Reports Detected</title>
  <policy>${policy}</policy>
  <message>The following tests failed in the previous run:</message>
  <failures>
${failureList}
  </failures>
</agentic-prompt>`);
  }

  /** Delete failure report for a passing test */
  private deleteFailureReport(failureId: string): void {
    if (!this.options.enableDetailedReport) return;

    const detailsFileName = `${failureId}-details.xml`;

    // Only unlink files we know exist. `scanExistingReports` seeds the set at
    // onBegin and successful writes add to it, so without this guard a green
    // run queues a failing syscall for every single passing test.
    if (this.existingReports.has(detailsFileName)) {
      this.existingReports.delete(detailsFileName);
      this.pendingFileOps.push(
        fs.promises.unlink(path.join(this.outputDir, detailsFileName)).catch(() => {})
      );
    }
  }
}

export default AgenticReporter;
