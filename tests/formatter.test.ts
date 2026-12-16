import { describe, it, expect } from 'vitest';
import {
  escapeXml,
  sanitizeId,
  cleanStack,
  buildMarkdownContext,
  formatFailure,
  formatHeader,
  formatOverflowWarning,
  formatProgress,
  formatSummary,
  formatGlobalError,
  formatRepeatedFailure,
  stripAnsi,
  truncateCallLog,
} from '../src/formatter';
import type { FailureContext, ResolvedOptions } from '../src/types';

describe('formatter', () => {
  describe('escapeXml', () => {
    it('escapes special characters', () => {
      expect(escapeXml('<script>alert("xss")</script>')).toBe(
        '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'
      );
    });

    it('escapes ampersand', () => {
      expect(escapeXml('foo & bar')).toBe('foo &amp; bar');
    });

    it('handles empty string', () => {
      expect(escapeXml('')).toBe('');
    });

    it('returns unchanged strings that do not need escaping', () => {
      expect(escapeXml('plain text')).toBe('plain text');
    });
  });

  describe('sanitizeId', () => {
    it('replaces non-alphanumeric characters with underscore and appends hash', () => {
      const result = sanitizeId('foo bar:baz');
      expect(result).toMatch(/^foo_bar_baz_[a-f0-9]{8}$/);
    });

    it('collapses multiple underscores and appends hash', () => {
      const result = sanitizeId('foo  bar');
      expect(result).toMatch(/^foo_bar_[a-f0-9]{8}$/);
    });

    it('truncates long strings', () => {
      const longString = 'a'.repeat(300);
      // 200 chars + '_' + 8 chars hash = 209
      expect(sanitizeId(longString).length).toBe(209);
    });
  });

  describe('cleanStack', () => {
    it('returns empty string for empty stack', () => {
      expect(cleanStack('', 10)).toBe('');
    });

    it('removes node_modules frames', () => {
      const stack = `Error: foo
    at Object.<anonymous> (/app/tests/foo.ts:1:1)
    at Module._compile (node:internal/modules/cjs/loader:1103:14)
    at node_modules/foo/bar.js:1:1`;
      const cleaned = cleanStack(stack, 10);
      expect(cleaned).not.toContain('node_modules');
      expect(cleaned).not.toContain('node:internal');
      expect(cleaned).toContain('/app/tests/foo.ts');
    });

    it('respects maxFrames', () => {
      const stack = `Error: foo
    at a (a.js:1:1)
    at b (b.js:1:1)
    at c (c.js:1:1)`;
      // Assuming a.js, b.js, c.js are not filtered out
      const cleaned = cleanStack(stack, 2);
      // The first line is usually the error message which is split by newline in cleanStack?
      // Let's check cleanStack implementation:
      // stack.split('\n').filter(...).slice(0, maxFrames).join('\n')
      // Usually stack includes "Error: foo" at the top.
      expect(cleaned.split('\n').length).toBeLessThanOrEqual(2);
    });

    it('handles mixed newlines', () => {
      const stack = 'Error: foo\r\n    at a (a.js:1:1)\n    at b (b.js:1:1)';
      const cleaned = cleanStack(stack, 10);
      expect(cleaned).toContain('at a');
      expect(cleaned).toContain('at b');
    });

    it('stops early when maxFrames is reached', () => {
      const stack = '1\n2\n3\n4\n5';
      const cleaned = cleanStack(stack, 3);
      expect(cleaned.split('\n').length).toBe(3);
      expect(cleaned).toBe('1\n2\n3');
    });

    it('returns empty string if all lines are filtered', () => {
      const stack =
        'node_modules\n    at node:internal/x:1:1\n    at internal/y.js:1:1\nplaywright/lib';
      const cleaned = cleanStack(stack, 10);
      expect(cleaned).toBe('');
    });

    it('handles stack ending with newline', () => {
      const stack = 'a\nb\n';
      const cleaned = cleanStack(stack, 10);
      expect(cleaned).toBe('a\nb');
    });

    it('skips blank lines while preserving meaningful frames', () => {
      const stack = '\n    at app/test.ts:1:1\n\n    at app/other.ts:2:2';
      expect(cleanStack(stack, 10)).toBe('    at app/test.ts:1:1\n    at app/other.ts:2:2');
    });
  });

  describe('formatFailure', () => {
    it('includes attachments and details file when present', () => {
      const output = formatFailure(
        createFailureContext({
          attachments: '- trace: `trace.zip`',
          detailsPath: 'test-results/failure-details.xml',
        }),
        createOptions()
      );

      expect(output).toContain('**Attachments:**');
      expect(output).toContain('- trace: `trace.zip`');
      expect(output).toContain('<details_file>test-results/failure-details.xml</details_file>');
    });

    it('omits optional sections when context has no stack logs attachments or details', () => {
      const output = formatFailure(
        createFailureContext({
          stack: '',
          logs: '',
          attachments: '',
          detailsPath: undefined,
        }),
        createOptions()
      );

      expect(output).not.toContain('**Error Stack:**');
      expect(output).not.toContain('**Console Logs');
      expect(output).not.toContain('**Attachments:**');
      expect(output).not.toContain('<details_file>');
    });

    it('builds markdown context with attachment section', () => {
      const markdown = buildMarkdownContext(
        createFailureContext({
          attachments: '- screenshot: `screen.png`',
        }),
        createOptions()
      );

      expect(markdown).toContain('**Attachments:**');
      expect(markdown).toContain('- screenshot: `screen.png`');
    });

    it('uses backward-compatible defaults for older failure contexts', () => {
      const output = formatFailure(
        createFailureContext({
          projectName: undefined,
          testId: undefined,
          fullTitlePath: undefined,
          failureSource: undefined,
        }),
        createOptions()
      );

      expect(output).not.toContain(' project="');
      expect(output).toContain('test_id="sample_failure"');
      expect(output).toContain(
        '<failure_source phase="unknown">unknown failure source</failure_source>'
      );
      expect(output).toContain('**Test:** sample test');
    });
  });

  describe('formatOverflowWarning', () => {
    it('formats suppressed failure count', () => {
      expect(formatOverflowWarning(2, 3)).toContain('suppressed="3"');
      expect(formatOverflowWarning(2, 3)).toContain('Max failure limit (2) exceeded');
    });
  });

  describe('formatHeader', () => {
    it('formats XML header', () => {
      const header = formatHeader(10, 4, 'my-project');
      expect(header).toContain('<test_run>');
      expect(header).toContain('total="10"');
      expect(header).toContain('workers="4"');
      expect(header).toContain('project="my-project"');
    });
  });

  describe('formatProgress', () => {
    it('formats XML progress heartbeat', () => {
      const progress = formatProgress(10, 2, 1, 0, 50, 15000);
      expect(progress).toContain(
        '<agentic_progress passed="10" failed="2" skipped="1" flaky="0" total="50" elapsed="15000ms" />'
      );
    });
  });

  describe('formatSummary', () => {
    it('formats XML summary', () => {
      const summary = formatSummary('passed', 10, 0, 0, 0, 100);
      expect(summary).toContain('<result_summary status="passed"');
      expect(summary).toContain('passed="10"');
      expect(summary).toContain('flaky="0"');
      expect(summary).toContain('duration="100ms"');
      expect(summary).toContain('</test_run>');
    });
  });

  describe('CDATA safety', () => {
    it('splits a ]]> sequence so it cannot terminate the section early', () => {
      const context = createFailureContext({
        stack: 'Error: payload contained ]]> and kept going',
      });

      const output = formatFailure(context, createOptions());

      // A bare terminator in the payload would close the section and corrupt
      // the rest of the document.
      expect(output).not.toContain(']]> and kept going');
      // Replaced by a section break that an XML parser reassembles verbatim.
      expect(output).toContain(']]]]><![CDATA[> and kept going');
    });

    it('leaves markdown without a terminator untouched', () => {
      const context = createFailureContext();
      const output = formatFailure(context, createOptions());
      expect(output).not.toContain(']]]]><![CDATA[>');
    });
  });

  describe('console log label', () => {
    it('omits the line count when maxLogLines is infinite', () => {
      const options = { ...createOptions(), maxLogLines: Infinity };
      const markdown = buildMarkdownContext(createFailureContext(), options);
      expect(markdown).toContain('**Console Logs:**');
      expect(markdown).not.toContain('Infinity');
    });

    it('keeps the line count when finite', () => {
      const markdown = buildMarkdownContext(createFailureContext(), createOptions());
      expect(markdown).toContain('**Console Logs (last 5):**');
    });
  });
});

describe('agent-facing output', () => {
  describe('stripAnsi', () => {
    it('removes colour and other CSI sequences', () => {
      expect(stripAnsi('\u001b[2mexpect(\u001b[22m\u001b[31mreceived\u001b[39m\u001b[?25l')).toBe(
        'expect(received'
      );
    });

    it('returns plain strings untouched and tolerates empty input', () => {
      expect(stripAnsi('plain')).toBe('plain');
      expect(stripAnsi('')).toBe('');
      expect(stripAnsi(undefined as unknown as string)).toBe('');
    });
  });

  describe('cleanStack', () => {
    it('drops the message lines that precede the first frame', () => {
      const stack =
        'Error: expect(received).toBe(expected)\nExpected: 1\nReceived: 2\n    at tests/a.spec.ts:2:45\n    at tests/a.spec.ts:1:1';
      expect(cleanStack(stack, 8)).toBe('    at tests/a.spec.ts:2:45\n    at tests/a.spec.ts:1:1');
    });

    it('does not let a long message use up the frame budget', () => {
      const callLog = Array.from({ length: 20 }, (_, i) => `  - waiting ${i}`).join('\n');
      const stack = `TimeoutError: locator.click\nCall log:\n${callLog}\n    at tests/a.spec.ts:7:56`;
      expect(cleanStack(stack, 2)).toBe('    at tests/a.spec.ts:7:56');
    });

    it('keeps user code under a folder named internal', () => {
      const stack =
        'Error\n    at fn (/app/src/internal/util.ts:3:9)\n    at node:internal/process:1:1';
      expect(cleanStack(stack, 8)).toBe('    at fn (/app/src/internal/util.ts:3:9)');
    });

    it('strips ANSI from frames', () => {
      expect(cleanStack('\u001b[2m    at a.ts:1:1\u001b[22m', 8)).toBe('    at a.ts:1:1');
    });
  });

  describe('buildMarkdownContext', () => {
    it('prints the error location, code frame, cause, further errors and page snapshot', () => {
      const markdown = buildMarkdownContext(
        createFailureContext({
          errorLocation: 'tests/a.spec.ts:3:43',
          snippet: '> 3 | expect.soft(1).toBe(2)',
          cause: 'ECONNRESET',
          additionalErrors: ['tests/a.spec.ts:3:69\nExpected: "b"'],
          pageSnapshot: '- text: hi',
          stack: '',
        }),
        createOptions()
      );

      expect(markdown).toContain('**Location:** `tests/a.spec.ts:3:43`');
      expect(markdown).toContain('**Code:**\n```text\n> 3 | expect.soft(1).toBe(2)\n```');
      expect(markdown).toContain('**Caused by:**\n```text\nECONNRESET\n```');
      expect(markdown).toContain('**Further errors (1):**\n```text\ntests/a.spec.ts:3:69');
      expect(markdown).toContain('**Page Snapshot (ARIA):**\n```yaml\n- text: hi\n```');
      expect(markdown).not.toContain('**Stack:**');
    });

    it('falls back to the test location and leaves out what the attributes carry', () => {
      const markdown = buildMarkdownContext(createFailureContext(), createOptions());

      expect(markdown).toContain('**Location:** `sample.spec.ts:12`');
      for (const repeated of [
        '**File:**',
        '**Duration:**',
        '**Project:**',
        '**Test ID:**',
        '**Failure Source:**',
      ]) {
        expect(markdown).not.toContain(repeated);
      }
      expect(markdown).not.toContain('Further errors');
    });

    it('omits an empty further-errors list', () => {
      const markdown = buildMarkdownContext(
        createFailureContext({ additionalErrors: [] }),
        createOptions()
      );
      expect(markdown).not.toContain('Further errors');
    });
  });

  describe('formatFailure', () => {
    it('prints tags and the failed step', () => {
      const output = formatFailure(
        createFailureContext({
          tags: ['@slow', '@auth'],
          failedStep: "submit › Click getByRole('button')",
        }),
        createOptions()
      );

      expect(output).toContain('tags="@slow @auth"');
      expect(output).toContain(
        '<failed_step>submit › Click getByRole(&apos;button&apos;)</failed_step>'
      );
    });

    it('omits tags when there are none', () => {
      expect(formatFailure(createFailureContext({ tags: [] }), createOptions())).not.toContain(
        'tags='
      );
    });

    it('prints a flaky test as a compact flaky_test block', () => {
      const output = formatFailure(
        createFailureContext({
          outcome: 'flaky',
          detailsPath: 'test-results/x-details.xml',
          failedStep: 'Click',
        }),
        createOptions()
      );

      expect(output.startsWith('  <flaky_test id="sample_failure"')).toBe(true);
      expect(output).toContain('<error_summary>Expected value</error_summary>');
      expect(output).toContain('<failed_step>Click</failed_step>');
      expect(output).toContain('<details_file>test-results/x-details.xml</details_file>');
      expect(output).not.toContain('context_markdown');
      expect(output.trimEnd().endsWith('</flaky_test>')).toBe(true);
    });
  });

  describe('formatGlobalError', () => {
    it('prints location, code frame and stack', () => {
      const output = formatGlobalError({
        message: 'SyntaxError: Unexpected token <',
        location: 'tests/bad.spec.ts:1:76',
        snippet: '> 1 | const a = ;',
        stack: '    at tests/bad.spec.ts:1:76',
      });

      expect(output).toContain('<global_error location="tests/bad.spec.ts:1:76">');
      expect(output).toContain('<error_summary>SyntaxError: Unexpected token &lt;</error_summary>');
      expect(output).toContain('**Code:**');
      expect(output).toContain('**Stack:**');
      expect(output).toContain('**Hint:**');
    });

    it('works with only a message', () => {
      const output = formatGlobalError({ message: 'worker crashed' });

      expect(output).toContain('<global_error>');
      expect(output).not.toContain('**Location:**');
      expect(output).not.toContain('**Code:**');
    });
  });

  describe('header and summary', () => {
    it('puts the server in the header and omits an empty project', () => {
      expect(formatHeader(2, 1, '', 'http://localhost:3000')).toContain(
        '<suite_info total="2" workers="1" server="http://localhost:3000" />'
      );
    });

    it('reports global errors in the summary only when there are some', () => {
      expect(formatSummary('failed', 0, 0, 0, 0, 0, 2)).toContain('global_errors="2"');
      expect(formatSummary('passed', 1, 0, 0, 0, 5)).not.toContain('global_errors');
    });
  });
});

describe('0.8.0 output', () => {
  describe('truncateCallLog', () => {
    const log = (n: number) =>
      [
        'TimeoutError: locator.click: Timeout 2000ms exceeded.',
        'Call log:',
        ...Array.from({ length: n }, (_, i) => `  - line ${i}`),
      ].join('\n');

    it('keeps the first two and the last lines and says how many were dropped', () => {
      const out = truncateCallLog(log(20), 6);
      expect(out).toBe(
        [
          'TimeoutError: locator.click: Timeout 2000ms exceeded.',
          'Call log:',
          '  - line 0',
          '  - line 1',
          '  - … 14 more lines',
          '  - line 16',
          '  - line 17',
          '  - line 18',
          '  - line 19',
        ].join('\n')
      );
    });

    it('keeps what follows the call log', () => {
      const message = `${log(5)}\n\nError: element(s) not found`;
      expect(truncateCallLog(message, 3)).toContain('\n\nError: element(s) not found');
      expect(truncateCallLog(message, 3)).toContain('  - … 2 more lines');
    });

    it('says "line" for one dropped line', () => {
      expect(truncateCallLog(log(4), 3)).toContain('  - … 1 more line\n');
    });

    it('handles limits below the two head lines', () => {
      expect(truncateCallLog(log(4), 1)).toBe(
        [
          'TimeoutError: locator.click: Timeout 2000ms exceeded.',
          'Call log:',
          '  - line 0',
          '  - … 3 more lines',
        ].join('\n')
      );
      expect(truncateCallLog(log(2), -1)).toContain('  - … 2 more lines');
    });

    it('leaves short logs, messages without one, and an infinite limit alone', () => {
      expect(truncateCallLog(log(6), 6)).toBe(log(6));
      expect(truncateCallLog('plain error', 2)).toBe('plain error');
      expect(truncateCallLog(log(50), Infinity)).toBe(log(50));
      expect(truncateCallLog('', 2)).toBe('');
    });
  });

  it('prints attempts above one and the retries line', () => {
    const output = formatFailure(
      createFailureContext({
        attempts: 3,
        attemptsSummary: 'Failed all 3 attempts with the same error.',
      }),
      createOptions()
    );
    expect(output).toContain('attempts="3"');
    expect(output).toContain('**Retries:** Failed all 3 attempts with the same error.');
    expect(formatFailure(createFailureContext({ attempts: 1 }), createOptions())).not.toContain(
      'attempts='
    );
  });

  it('formats a repeated failure as one line pointing at the first', () => {
    const output = formatRepeatedFailure(
      createFailureContext({ projectName: 'firefox', detailsPath: 'test-results/x-details.xml' }),
      'first_id'
    );
    expect(output).toBe(
      '  <repeated_failure id="sample_failure" type="assertion" source="assertion" project="firefox" test_id="sample-test-id" file="sample.spec.ts" line="12" duration="34ms" retry="0" same_as="first_id" details_file="test-results/x-details.xml" />'
    );
    expect(formatRepeatedFailure(createFailureContext(), 'first_id')).not.toContain('details_file');
  });
});

function createFailureContext(overrides: Partial<FailureContext> = {}): FailureContext {
  return {
    failureId: 'sample_failure',
    errorType: 'assertion',
    projectName: 'chromium',
    testId: 'sample-test-id',
    fullTitlePath: 'sample.spec.ts › sample test',
    failureSource: { phase: 'assertion', summary: 'assertion failure' },
    fileName: 'sample.spec.ts',
    lineNumber: 12,
    duration: 34,
    retry: 0,
    errorMessage: 'Expected value',
    stack: 'Error: Expected value',
    logs: 'console output',
    attachments: '',
    hint: 'Check assertion.',
    title: 'sample test',
    reproduceCommand: 'npx playwright test sample.spec.ts:12 --project=chromium',
    ...overrides,
  };
}

function createOptions(): ResolvedOptions {
  return {
    maxFailures: 5,
    maxStackFrames: 8,
    maxLogLines: 5,
    maxLogChars: 500,
    includeAttachments: true,
    enableDetailedReport: true,
    checkPreviousReports: false,
    previousReportsPolicy: 'prompt',
    exitOnExceedingMaxFailures: false,
    outputStream: process.stdout,
    maxSnapshotChars: 1500,
    maxCallLogLines: 6,
  };
}
