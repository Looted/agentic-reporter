import { describe, it, expect } from 'vitest';
import * as pkg from '../src/index';
import { agenticReporter } from '../src/index';

describe('agenticReporter helper', () => {
  it('returns the correct tuple with default options', () => {
    const result = agenticReporter();
    expect(result).toEqual(['@looted/agentic-reporter', {}]);
  });

  it('returns the correct tuple with provided options', () => {
    const options = {
      maxFailures: 10,
      includeAttachments: false,
    };
    const result = agenticReporter(options);
    expect(result).toEqual(['@looted/agentic-reporter', options]);
  });

  it('accepts empty options', () => {
      const result = agenticReporter({});
      expect(result).toEqual(['@looted/agentic-reporter', {}]);
  });
});

describe('public utility exports', () => {
  // The README documents these as the extension surface. Each one used to be
  // reachable only by reaching into the module it lives in.
  it.each([
    ['classifyError', 'function'],
    ['DEFAULT_HINT_PATTERNS', 'object'],
    ['escapeXml', 'function'],
    ['escapeCdata', 'function'],
    ['sanitizeId', 'function'],
    ['cleanStack', 'function'],
    ['buildMarkdownContext', 'function'],
    ['formatFailure', 'function'],
    ['formatHeader', 'function'],
    ['formatProgress', 'function'],
    ['formatOverflowWarning', 'function'],
    ['formatSummary', 'function'],
    ['getConsoleLogs', 'function'],
    ['truncateLogs', 'function'],
    ['extractHtmlSnapshot', 'function'],
    ['AgenticReporter', 'function'],
  ] as const)('exports %s as a %s', (name, kind) => {
    expect(typeof (pkg as Record<string, unknown>)[name]).toBe(kind);
  });
});
