/**
 * AgenticStream Reporter Types
 * Public type definitions for the reporter library.
 */

/** Configuration options for the AgenticStream reporter */
export interface AgenticReporterOptions {
  /** Maximum failures before stopping execution (default: false). Set to a number to enable. */
  maxFailures?: number | false;
  /** Maximum stack trace frames to include (default: 8) */
  maxStackFrames?: number;
  /** Maximum console log lines to include (default: 5) */
  maxLogLines?: number;
  /** Maximum characters for console logs (default: 500) */
  maxLogChars?: number;
  /** Include attachment paths in output (default: true) */
  includeAttachments?: boolean;
  /** Enable detailed report file generation (default: true) */
  enableDetailedReport?: boolean;
  /** Check for previous failure reports on start and warn if found (default: false) */
  checkPreviousReports?: boolean;
  /** Behavior when previous failure reports exist (default: prompt) */
  previousReportsPolicy?: PreviousReportsPolicy;
  /**
   * Stop the run as soon as `maxFailures` is exceeded (default: true).
   *
   * The run is stopped the way Ctrl-C stops it, so `globalTeardown`, web server
   * shutdown and `onEnd` still run. When false, the run continues and only
   * further failure detail is suppressed.
   */
  exitOnExceedingMaxFailures?: boolean;
  /** Interval in milliseconds to emit an XML progress update, or false to disable (default: 60000) */
  progressInterval?: number | false;
  /** Custom output stream (default: process.stdout) */
  outputStream?: NodeJS.WritableStream;
  /** Custom callback to generate reproduce command */
  getReproduceCommand?: (data: ReproduceCommandData) => string;
  /**
   * Custom location for the run manifest, so that several sequential
   * invocations (different projects, greps or worker counts) do not
   * overwrite each other.
   *
   * Absolute paths are used as-is; relative paths are resolved against the
   * output directory. The `{project}` placeholder is replaced with the active
   * project name, e.g. `agentic-run-manifest.{project}.json`.
   *
   * Default: `agentic-run-manifest.json` inside the output directory.
   */
  manifestPath?: string;
  /**
   * Maximum characters of the page's ARIA snapshot (taken from Playwright's
   * `error-context` attachment) to inline in each failure on stdout. The details
   * file always carries the whole snapshot. Set to 0 to omit it (default: 1500).
   */
  maxSnapshotChars?: number;
  /**
   * Lines of a Playwright "Call log:" kept in each error on stdout: the first
   * two and the rest from the end. The details file keeps it whole. Default: 6.
   */
  maxCallLogLines?: number;
  /**
   * Error classification patterns checked before the built-in ones. The first
   * match wins, so these take precedence over `DEFAULT_HINT_PATTERNS`.
   */
  hintPatterns?: HintPattern[];
}

/** Data passed to the getReproduceCommand callback */
export interface ReproduceCommandData {
  file: string;
  line: number;
  project: string;
  title: string;
}

/** Resolved options with all defaults applied */
export type ResolvedOptions = Required<
  Omit<
    AgenticReporterOptions,
    | 'outputStream'
    | 'maxFailures'
    | 'progressInterval'
    | 'getReproduceCommand'
    | 'manifestPath'
    | 'hintPatterns'
    | 'maxSnapshotChars'
    | 'maxCallLogLines'
  >
> & {
  maxFailures: number;
  progressInterval: number | false;
  outputStream: NodeJS.WritableStream;
  getReproduceCommand?: (data: ReproduceCommandData) => string;
  manifestPath?: string;
  hintPatterns?: HintPattern[];
  maxSnapshotChars: number;
  maxCallLogLines: number;
};

/** Non-interactive behavior for previous failure reports */
export type PreviousReportsPolicy = 'prompt' | 'warn' | 'fail' | 'ignore';

/** Error type classification for debugging hints */
export type ErrorType = 'timeout' | 'assertion' | 'network' | 'interrupted' | 'unknown';

/**
 * High-level phase where a failure originated.
 *
 * `data_setup` is deprecated and no longer produced: nothing structural
 * distinguishes a seed failure from any other setup failure, so the
 * classifier reports `setup` for both. The variant stays in the union so
 * consumers that match on it keep compiling; it is scheduled for removal
 * in 1.0.0.
 */
export type FailurePhase = 'setup' | 'data_setup' | 'assertion' | 'runtime' | 'unknown';

/** Failure source summary for agents */
export interface FailureSource {
  /** Phase where the failure likely originated */
  phase: FailurePhase;
  /** Concise human-readable summary */
  summary: string;
}

/** Hint pattern for error classification */
export interface HintPattern {
  /** Regex pattern to match against error message */
  pattern: RegExp;
  /** Human-readable hint for the AI agent */
  hint: string;
  /** Classified error type */
  type: ErrorType;
}

/** Failure context extracted from a test result */
export interface FailureContext {
  /** Sanitized failure ID for XML */
  failureId: string;
  /** Error type classification */
  errorType: ErrorType;
  /**
   * `flaky` when the test recovered on a retry. Flaky tests are printed as a
   * compact `<flaky_test>` block instead of a full `<failure>` (default: failed).
   */
  outcome?: 'failed' | 'flaky';
  /** Playwright project name. Omitted from output when empty. */
  projectName?: string;
  /** Playwright test id when available */
  testId?: string;
  /** Full Playwright title path */
  fullTitlePath?: string;
  /** High-level source of the failure */
  failureSource?: FailureSource;
  /** Test file, relative to the config's rootDir when it lies inside it */
  fileName: string;
  /** Line number of test */
  lineNumber: number;
  /** Test duration in ms */
  duration: number;
  /** Retry attempt number */
  retry: number;
  /** Error message */
  errorMessage: string;
  /** Location of the error itself, `file:line:column`, when Playwright knows it */
  errorLocation?: string;
  /** Code frame around the failing line, from `TestError.snippet` */
  snippet?: string;
  /** Cleaned stack trace: frames only, the message is not repeated */
  stack: string;
  /** `TestError.cause` chain, one line per cause */
  cause?: string;
  /** Every error after the first, e.g. further `expect.soft` failures */
  additionalErrors?: string[];
  /** The step that failed, e.g. `submit form › Click getByRole('button')` */
  failedStep?: string;
  /** Failed attempts so far, including this one. Printed when above 1. */
  attempts?: number;
  /** Whether the retries failed the same way, and the earlier errors if not */
  attemptsSummary?: string;
  /** Test tags, e.g. `@slow` */
  tags?: string[];
  /** Console output (last N lines) */
  logs: string;
  /** ARIA snapshot of the page at the time of failure */
  pageSnapshot?: string;
  /** Attachment paths */
  attachments: string;
  /** Debugging hint */
  hint: string;
  /** Test title */
  title: string;
  /** Reproduce command */
  reproduceCommand: string;
  /** Path to the detailed report file */
  detailsPath?: string;
}

/** One failure in the run manifest's `failures` list */
export interface ManifestFailure {
  /** Playwright test id, as in `failedTests` */
  testId: string;
  /** Title path, e.g. `checkout.spec.ts › pay` */
  title: string;
  project: string;
  /** Test file, relative to the config directory */
  file: string;
  /** Line of the test declaration */
  line: number;
  /** `file:line:column` of the error itself, when known */
  location?: string;
  errorType: ErrorType;
  phase: FailurePhase;
  /** Error message, ANSI-free, call log shortened, capped at 500 characters */
  message: string;
  /** Failed attempts, including the final one */
  attempts: number;
  /** Details file, when one was written (not for failures past `maxFailures`) */
  detailsPath?: string;
  /** Failure id of the identical failure in another project, when this repeats it */
  sameAs?: string;
}
