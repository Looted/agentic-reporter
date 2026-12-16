import { describe, it, expect } from 'vitest';
import * as pkg from '../src/index';
import { agenticReporter } from '../src/index';

describe('agenticReporter helper', () => {
  // The helper resolves this package's reporter module to an absolute path so
  // that aliased installs, renamed forks and strict node_modules layouts all
  // work. Under vitest `require` is a stub that cannot resolve, so every test
  // here necessarily takes the fallback branch; the absolute-path branch is
  // what runs in a real install.
  const PACKAGE_NAME = '@looted/agentic-reporter';

  it('returns a tuple of the reporter module and the options', () => {
    const [reporter, options] = agenticReporter();
    expect(typeof reporter).toBe('string');
    expect(reporter.length).toBeGreaterThan(0);
    expect(options).toEqual({});
  });

  it('passes the supplied options through by reference', () => {
    const options = {
      maxFailures: 10,
      includeAttachments: false,
    };
    const [reporter, passed] = agenticReporter(options);
    expect(typeof reporter).toBe('string');
    expect(passed).toBe(options);
  });

  it('falls back to the package name when the module cannot be resolved', () => {
    expect(agenticReporter()[0]).toBe(PACKAGE_NAME);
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
    ['formatGlobalError', 'function'],
    ['stripAnsi', 'function'],
    ['formatRepeatedFailure', 'function'],
    ['truncateCallLog', 'function'],
    ['AgenticReporter', 'function'],
  ] as const)('exports %s as a %s', (name, kind) => {
    expect(typeof (pkg as Record<string, unknown>)[name]).toBe(kind);
  });
});
