import { describe, it, expect } from 'vitest';
import { classifyError, DEFAULT_HINT_PATTERNS } from '../src/hints';

describe('classifyError', () => {
  it('classifies timeout errors', () => {
    const { type, hint } = classifyError('Timeout 5000ms exceeded.');
    expect(type).toBe('timeout');
    expect(hint).toContain('Selector missing/hidden');
  });

  it('classifies assertion errors', () => {
    const { type, hint } = classifyError('expect(received).toBe(expected)');
    expect(type).toBe('assertion');
  });

  it('classifies network errors', () => {
    const { type, hint } = classifyError('500 Internal Server Error');
    expect(type).toBe('network');
  });

  it('classifies unknown errors', () => {
    const { type, hint } = classifyError('Something random happened');
    expect(type).toBe('unknown');
    expect(hint).toContain('Check the stack trace');
  });

  it('respects custom patterns', () => {
    const customPatterns = [
      {
        pattern: /random/i,
        hint: 'Custom hint',
        type: 'custom' as any,
      },
    ];
    const { type, hint } = classifyError('Something random happened', customPatterns);
    expect(type).toBe('custom');
    expect(hint).toBe('Custom hint');
  });

  // Custom patterns take precedence, but only when they match. Without a
  // non-matching case the precedence rule is untested: making the guard
  // unconditional would still pass, because the one pattern supplied happens
  // to match.
  it('falls through to the default patterns when a custom pattern does not match', () => {
    const customPatterns = [
      { pattern: /nothing-matches-this/i, hint: 'Custom hint', type: 'custom' as any },
    ];

    const { type, hint } = classifyError('Timeout 5000ms exceeded.', customPatterns);

    expect(type).toBe('timeout');
    expect(hint).not.toBe('Custom hint');
  });
});

describe('DEFAULT_HINT_PATTERNS', () => {
  // The declared data has to be sane on its own terms. An emptied hint still
  // classifies correctly and still satisfies the return type, while telling the
  // agent nothing — invisible to any test that only checks `type`.
  it('declares a non-empty hint and a known type for every pattern', () => {
    const knownTypes = ['timeout', 'assertion', 'network', 'interrupted'];

    for (const { hint, type } of DEFAULT_HINT_PATTERNS) {
      expect(hint.trim().length).toBeGreaterThan(0);
      expect(knownTypes).toContain(type);
    }
  });

  // Every pattern must actually fire on a realistic message. The multi-part
  // patterns deliberately keep a gap wider than one character between their
  // halves, so tightening `.*` to `.` is caught instead of silently accepted.
  it.each([
    ['Timeout 5000ms exceeded.', 'timeout'],
    ['waitfor the selector to appear', 'timeout'],
    ['locator.click: Element is not clickable', 'timeout'],
    ['expect(received).toBe(expected)', 'assertion'],
    ['expected a number, received a string', 'assertion'],
    ['toBeVisible check failed', 'assertion'],
    ['toHaveUrl mismatch', 'assertion'],
    ['500 Internal Server Error', 'network'],
    ['401 Unauthorized', 'network'],
    ['404 Not Found', 'network'],
    ['fetch request failed to load', 'network'],
    ['Test was interrupted by the user', 'interrupted'],
  ] as const)('classifies %j as %s with a non-empty hint', (message, expectedType) => {
    const { type, hint } = classifyError(message);

    expect(type).toBe(expectedType);
    expect(hint.trim().length).toBeGreaterThan(0);
  });
});

describe('classification regressions', () => {
  // Found by running the reporter against real Playwright output.
  it('does not read a numeric mismatch as a server error', () => {
    const message =
      'Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: 1501\nReceived: 1500';
    expect(classifyError(message).type).toBe('assertion');
  });

  it('does not read a status code inside a longer number', () => {
    expect(classifyError('failed at line 4013').type).toBe('unknown');
    expect(classifyError('id 15000 missing').type).toBe('unknown');
  });

  it('classifies a failed web-first assertion as an assertion, not a timeout', () => {
    const message =
      "Error: expect(locator).toBeVisible() failed\n\nLocator: getByText('bye')\nExpected: visible\nTimeout: 1000ms";
    const { type, hint } = classifyError(message);
    expect(type).toBe('assertion');
    expect(hint).not.toContain('increase timeout');
  });

  it.each([
    ['expect(locator).toHaveText(expected) failed', 'assertion'],
    ['Expected: "b"\nReceived: "a"', 'assertion'],
    ['Error: read ECONNRESET', 'network'],
    ['page.goto: net::ERR_CONNECTION_REFUSED', 'network'],
    ['Request failed with status 503', 'network'],
    ['Test timeout of 30000ms exceeded.', 'timeout'],
  ] as const)('classifies %j as %s', (message, expected) => {
    expect(classifyError(message).type).toBe(expected);
  });
});

it('tells a test timeout apart from an action timeout', () => {
  expect(classifyError('Test timeout of 30000ms exceeded.').hint).toContain('overall timeout');
  expect(
    classifyError('Test timeout of 60000ms exceeded while running "beforeEach" hook.').hint
  ).toContain('overall timeout');
  expect(classifyError('locator.click: Timeout 5000ms exceeded.').hint).not.toContain(
    'overall timeout'
  );
});
