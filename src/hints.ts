/**
 * AgenticStream Reporter - Error Hints
 * Extensible error classification patterns with debugging hints.
 */

import type { ErrorType, HintPattern } from './types';

/**
 * Default hint patterns for common error types. The first match wins, so order
 * matters:
 *
 * - Assertions come before timeouts. A failed web-first assertion such as
 *   `toBeVisible` carries `Timeout: 5000ms` in its message, and telling the
 *   agent to "increase timeout" for a missing element sends it the wrong way.
 * - Status codes need word boundaries and come last. `/500/` alone matched
 *   `expect(1500).toBe(1501)` and `line 4013`, labelling plain value mismatches
 *   as server errors.
 */
export const DEFAULT_HINT_PATTERNS: HintPattern[] = [
  // Assertion errors
  {
    pattern: /tobevisible|tobehidden|tobeattached/i,
    hint: 'Element visibility check failed. Check the locator, whether the element is rendered, and the page snapshot.',
    type: 'assertion',
  },
  {
    pattern: /tohaveurl/i,
    hint: 'URL assertion failed. Check routing, redirects, or if navigation completed.',
    type: 'assertion',
  },
  {
    pattern: /expect\(received\)\.(?:not\.)?to/i,
    hint: 'Assertion mismatch. Check if data needs normalization (trim, lowercase, type coercion).',
    type: 'assertion',
  },
  {
    pattern: /expect\((?:locator|page|apiresponse)\)\./i,
    hint: 'Web-first assertion failed. Compare the expected state with the page snapshot; the element may not exist or hold different content.',
    type: 'assertion',
  },
  {
    pattern: /expected[\s\S]*received/i,
    hint: 'Value mismatch. Compare expected vs actual carefully - check for whitespace or encoding.',
    type: 'assertion',
  },

  // Timeout errors
  {
    // The whole test, or a hook, ran out of time. Raising an action timeout
    // does nothing for this; what matters is where it was when time ran out.
    pattern: /(?:test|hook|fixture)[^\n]*timeout of \d+ms exceeded/i,
    hint: 'The test ran past its overall timeout. Find the action it was stuck on (further errors, failed step or code frame); raise the test timeout only if the test is legitimately slow.',
    type: 'timeout',
  },
  {
    pattern: /timeout/i,
    hint: 'Selector missing/hidden? Check element visibility, increase timeout, or verify the page loaded.',
    type: 'timeout',
  },
  {
    pattern: /waitfor.*selector/i,
    hint: 'Element not found. Verify the selector, check if content is dynamically loaded.',
    type: 'timeout',
  },
  {
    pattern: /locator\.click/i,
    hint: 'Click action failed. Element may be detached, obscured, or not clickable.',
    type: 'timeout',
  },

  // Network errors
  {
    pattern: /econnrefused|econnreset|enotfound|etimedout|net::err_|fetch.*failed|socket hang up/i,
    hint: 'Network connection failed. Is the server running? Check URL and port.',
    type: 'network',
  },
  {
    pattern: /\b(?:500|502|503|504)\b/,
    hint: 'Server error. Check API logs, backend availability, or database connections.',
    type: 'network',
  },
  {
    pattern: /\b(?:401|403)\b/,
    hint: 'Authentication/Authorization error. Check credentials, tokens, or permissions.',
    type: 'network',
  },
  {
    pattern: /\b404\b/,
    hint: 'Resource not found. Verify the URL, route configuration, or if the resource exists.',
    type: 'network',
  },

  // Interrupted
  {
    pattern: /interrupted/i,
    hint: 'Test was interrupted (user cancelled or CI timeout).',
    type: 'interrupted',
  },
];

/**
 * Classify an error message and return the appropriate hint.
 * @param message - The error message to classify
 * @param customPatterns - Optional additional patterns to check first
 * @returns Error type and hint string
 */
export function classifyError(
  message: string,
  customPatterns: HintPattern[] = []
): { type: ErrorType; hint: string } {
  // Check custom patterns first
  for (const { pattern, hint, type } of customPatterns) {
    if (pattern.test(message)) {
      return { type, hint };
    }
  }

  // Then check default patterns
  for (const { pattern, hint, type } of DEFAULT_HINT_PATTERNS) {
    if (pattern.test(message)) {
      return { type, hint };
    }
  }

  return {
    type: 'unknown',
    hint: 'Check the stack trace for logic errors or unexpected state.',
  };
}
