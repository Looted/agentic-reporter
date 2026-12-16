/**
 * AgenticStream Playwright Reporter
 *
 * A high-density, token-efficient reporter for AI coding agents.
 *
 * @packageDocumentation
 */

// Main reporter class
export { default as AgenticReporter } from './reporter';
export { default } from './reporter';

import type { AgenticReporterOptions } from './types';

// Types
export type {
  AgenticReporterOptions,
  ResolvedOptions,
  ErrorType,
  FailurePhase,
  FailureSource,
  HintPattern,
  FailureContext,
  PreviousReportsPolicy,
  ManifestFailure,
} from './types';

// Utilities (for custom extensions)
export { classifyError, DEFAULT_HINT_PATTERNS } from './hints';
export {
  escapeXml,
  escapeCdata,
  sanitizeId,
  cleanStack,
  buildMarkdownContext,
  formatFailure,
  formatHeader,
  formatProgress,
  formatOverflowWarning,
  formatSummary,
  formatGlobalError,
  formatRepeatedFailure,
  stripAnsi,
  truncateCallLog,
} from './formatter';
export { getConsoleLogs, truncateLogs } from './logProcessor';

/**
 * Resolves this package's reporter module to an absolute path.
 *
 * Playwright resolves a reporter entry with `require.resolve(id, { paths: [rootDir] })`,
 * so handing it the package *name* only works when the package is installed under
 * exactly that name. An npm alias (`"my-alias": "npm:@looted/agentic-reporter"`), a
 * renamed fork, or a strict `node_modules` layout all break that lookup — and reading
 * `name` from `package.json` does not fix it, because an alias install still carries
 * the original name in its manifest.
 *
 * An absolute path is returned by `require.resolve` unchanged, so it survives every
 * one of those layouts.
 */
function resolveReporterModule(): string {
  try {
    // Resolves relative to this file, i.e. dist/reporter.js once compiled.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require.resolve('./reporter');
  } catch {
    // Only reachable if the sibling module is missing, which would mean a broken
    // install. Fall back to the package name so the error surfaces from Playwright's
    // resolver, where it is actionable, rather than from here.
    return '@looted/agentic-reporter';
  }
}

/**
 * Helper to configure the reporter with type safety
 */
export function agenticReporter(
  options: AgenticReporterOptions = {}
): [string, AgenticReporterOptions] {
  return [resolveReporterModule(), options];
}
