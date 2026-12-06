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
      const stack = 'node_modules\ninternal/\nplaywright/lib';
      const cleaned = cleanStack(stack, 10);
      expect(cleaned).toBe('');
    });

    it('handles stack ending with newline', () => {
      const stack = 'a\nb\n';
      const cleaned = cleanStack(stack, 10);
      expect(cleaned).toBe('a\nb');
    });

    it('skips blank lines while preserving meaningful frames', () => {
      const stack = 'Error\n\n    at app/test.ts:1:1';
      expect(cleanStack(stack, 10)).toBe('Error\n    at app/test.ts:1:1');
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

      expect(output).toContain('<project>unknown</project>');
      expect(output).toContain('<test_id>sample_failure</test_id>');
      expect(output).toContain(
        '<failure_source phase="unknown">unknown failure source</failure_source>'
      );
      expect(output).toContain('**Title Path:** sample test');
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
      expect(progress).toContain('<agentic_progress passed="10" failed="2" skipped="1" flaky="0" total="50" elapsed="15000ms" />');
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
  };
}
