/**
 * AgenticStream Reporter - XML/Markdown Formatter
 * Utilities for formatting test output in the XML-Markdown hybrid format.
 */

import type { FailureContext, ResolvedOptions } from './types';

const XML_CHAR_MAP: Record<string, string> = {
  '<': '&lt;',
  '>': '&gt;',
  '&': '&amp;',
  '"': '&quot;',
  "'": '&apos;',
};

const XML_REGEX = /[<>&"']/g;
const XML_TEST_REGEX = /[<>&"']/;

/**
 * Escape special XML characters in a string.
 */
export function escapeXml(str: string): string {
  if (!str) return '';
  // Optimization: If no special characters are present, return the original string.
  // This avoids the overhead of replace() and callback invocation for the common case.
  if (!XML_TEST_REGEX.test(str)) return str;
  return str.replace(XML_REGEX, (c) => XML_CHAR_MAP[c]);
}

/**
 * Make text safe to embed in a CDATA section.
 *
 * `]]>` terminates a CDATA section, so an error message, stack frame or captured
 * log containing it would silently truncate the document. Splitting the sequence
 * into two adjacent sections preserves the payload verbatim.
 */
export function escapeCdata(text: string): string {
  return text.replace(/\]\]>/g, ']]]]><![CDATA[>');
}

/**
 * FNV-1a 32-bit hash implementation.
 * Faster than crypto.createHash('sha1') for short strings and sufficient for collision avoidance.
 */
function fnv1a(str: string): string {
  let hash = 0x811c9dc5; // 2166136261 (32-bit offset basis)
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193); // 16777619 (32-bit prime)
  }
  // Force unsigned 32-bit and format as 8-char hex
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Sanitize a string for use as an XML id attribute.
 */
export function sanitizeId(str: string): string {
  const hash = fnv1a(str);
  const sanitized = str.replace(/[^a-zA-Z0-9-]+/g, '_');
  // Truncate to 200 to leave room for hash (8 chars) + separator (1 char) = 9 chars.
  // Total length <= 209 chars, well within 220 limit.
  return `${sanitized.slice(0, 200)}_${hash}`;
}

/**
 * Clean and truncate a stack trace.
 */
export function cleanStack(stack: string, maxFrames: number): string {
  if (!stack) return '';

  const lines: string[] = [];
  let startIndex = 0;

  while (lines.length < maxFrames && startIndex < stack.length) {
    let endIndex = stack.indexOf('\n', startIndex);
    if (endIndex === -1) {
      endIndex = stack.length;
    }

    const line = stack.slice(startIndex, endIndex);
    startIndex = endIndex + 1;

    const trimmed = line.trim();
    if (!trimmed) continue;
    // Remove internal Playwright/Node frames
    if (trimmed.includes('node_modules')) continue;
    if (trimmed.includes('playwright/lib')) continue;
    if (trimmed.includes('internal/')) continue;

    lines.push(line);
  }

  return lines.join('\n');
}

/**
 * Build markdown content for the CDATA block.
 */
export function buildMarkdownContext(context: FailureContext, options: ResolvedOptions): string {
  const lines: string[] = [];
  const projectName = context.projectName ?? 'unknown';
  const testId = context.testId ?? context.failureId;
  const fullTitlePath = context.fullTitlePath ?? context.title;
  const failureSource = context.failureSource ?? {
    phase: 'unknown' as const,
    summary: 'unknown failure source',
  };

  lines.push(`**Test:** ${context.title}`);
  lines.push(`**File:** \`${context.fileName}:${context.lineNumber}\``);
  lines.push(`**Duration:** ${context.duration}ms`);
  lines.push(`**Project:** ${projectName}`);
  lines.push(`**Test ID:** ${testId}`);
  lines.push(`**Title Path:** ${fullTitlePath}`);
  lines.push(`**Failure Source:** ${failureSource.summary}`);
  lines.push('');

  if (context.stack) {
    lines.push('**Error Stack:**');
    lines.push('```text');
    lines.push(context.stack);
    lines.push('```');
    lines.push('');
  }

  if (context.logs) {
    lines.push(
      options.maxLogLines === Infinity
        ? '**Console Logs:**'
        : `**Console Logs (last ${options.maxLogLines}):**`
    );
    lines.push('```text');
    lines.push(context.logs);
    lines.push('```');
    lines.push('');
  }

  if (context.attachments) {
    lines.push('**Attachments:**');
    lines.push(context.attachments);
    lines.push('');
  }

  lines.push(`**Hint:** ${context.hint}`);

  if (context.snapshotPath) {
    lines.push('');
    lines.push(`**Page Snapshot:** \`${context.snapshotPath}\``);
  }

  if (context.detailsPath) {
    lines.push('');
    lines.push(`**Full Details:** \`${context.detailsPath}\``);
  }

  return lines.join('\n');
}

/**
 * Format a failure as an XML block with CDATA-wrapped markdown.
 */
export function formatFailure(context: FailureContext, options: ResolvedOptions): string {
  const markdown = buildMarkdownContext(context, options);
  const projectName = context.projectName ?? 'unknown';
  const testId = context.testId ?? context.failureId;
  const fullTitlePath = context.fullTitlePath ?? context.title;
  const failureSource = context.failureSource ?? {
    phase: 'unknown' as const,
    summary: 'unknown failure source',
  };
  const detailsTag = context.detailsPath
    ? `\n    <details_file>${escapeXml(context.detailsPath)}</details_file>`
    : '';
  const snapshotTag = context.snapshotPath
    ? `\n    <snapshot_file>${escapeXml(context.snapshotPath)}</snapshot_file>`
    : '';
  const serverTag = context.workingServerUrl
    ? `\n    <working_server>${escapeXml(context.workingServerUrl)}</working_server>`
    : '';

  return `  <failure id="${context.failureId}" type="${context.errorType}" source="${failureSource.phase}" project="${escapeXml(projectName)}" test_id="${escapeXml(testId)}" file="${escapeXml(context.fileName)}" line="${context.lineNumber}" duration="${context.duration}ms" retry="${context.retry}">
    <error_summary>${escapeXml(context.errorMessage)}</error_summary>
    <project>${escapeXml(projectName)}</project>
    <test_id>${escapeXml(testId)}</test_id>
    <full_title_path>${escapeXml(fullTitlePath)}</full_title_path>
    <failure_source phase="${failureSource.phase}">${escapeXml(failureSource.summary)}</failure_source>
    <context_markdown><![CDATA[
${escapeCdata(markdown)}
    ]]></context_markdown>
    <reproduce_command>${escapeXml(context.reproduceCommand)}</reproduce_command>${serverTag}${snapshotTag}${detailsTag}
  </failure>`;
}

/**
 * Format a progress heartbeat block.
 */
export function formatProgress(
  passed: number,
  failed: number,
  skipped: number,
  flaky: number,
  total: number,
  elapsed: number
): string {
  return `  <agentic_progress passed="${passed}" failed="${failed}" skipped="${skipped}" flaky="${flaky}" total="${total}" elapsed="${elapsed}ms" />`;
}

/**
 * Format the test run header.
 */
export function formatHeader(totalTests: number, workers: number, project: string): string {
  return `<test_run>
  <suite_info total="${totalTests}" workers="${workers}" project="${escapeXml(project)}" />`;
}

/**
 * Format the overflow warning.
 */
export function formatOverflowWarning(
  maxFailures: number,
  suppressedCount: number,
  aborted = true
): string {
  const outcome = aborted
    ? 'Execution aborted. Fix the above issues first.'
    : 'Further failure details were suppressed. Fix the above issues first.';
  return `  <overflow_warning suppressed="${suppressedCount}">
    Max failure limit (${maxFailures}) exceeded. ${outcome}
  </overflow_warning>`;
}

/**
 * Format the result summary.
 */
export function formatSummary(
  status: string,
  passed: number,
  failed: number,
  skipped: number,
  flaky: number,
  duration: number
): string {
  return `  <result_summary status="${status}" passed="${passed}" failed="${failed}" skipped="${skipped}" flaky="${flaky}" duration="${duration}ms" />
</test_run>`;
}
