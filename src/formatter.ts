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
 * Matches ANSI escape sequences (SGR colours plus the other CSI forms).
 * Playwright colours assertion messages, call logs and code frames even when
 * output is piped, and every escape is pure token cost for an agent.
 */
// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\u001b\[[0-9;?]*[A-Za-z]/g;

/**
 * Remove ANSI escape sequences from a string.
 */
export function stripAnsi(str: string): string {
  if (!str || !str.includes('\u001b')) return str ?? '';
  return str.replace(ANSI_REGEX, '');
}

/** A V8 stack frame line: `    at fn (file:1:2)` or `    at file:1:2`. */
const FRAME_REGEX = /^\s*at\s/;

/**
 * Frames that are never the test's own code. `node:internal` and a bare
 * `internal/` frame are Node; matching `internal/` anywhere would also hide user
 * code that lives under a folder of that name.
 */
function isNoiseFrame(line: string): boolean {
  return (
    line.includes('node_modules') ||
    line.includes('playwright/lib') ||
    line.includes('node:internal') ||
    /(?:\(|at\s)internal\//.test(line)
  );
}

/**
 * Clean and truncate a stack trace.
 *
 * A V8 stack starts with the full error message, which the failure block already
 * carries; a Playwright message with a call log can be longer than the frame
 * budget, leaving no frames at all. When the stack has frames, everything
 * before the first one is dropped. A stack with no V8 frames is kept as-is,
 * since then there is no telling message from frame.
 */
export function cleanStack(stack: string, maxFrames: number): string {
  if (!stack) return '';

  const all = stripAnsi(stack).split('\n');
  const firstFrame = all.findIndex((line) => FRAME_REGEX.test(line));
  const candidates = firstFrame === -1 ? all : all.slice(firstFrame);

  const lines: string[] = [];
  for (const raw of candidates) {
    if (lines.length >= maxFrames) break;
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) continue;
    if (isNoiseFrame(line)) continue;
    lines.push(line);
  }

  return lines.join('\n');
}

/**
 * Shorten the "Call log:" section of a Playwright error. A timeout can carry
 * dozens of `- waiting for…` lines; the first two say what was attempted and
 * the last ones say where it got stuck, so the middle is dropped.
 */
export function truncateCallLog(message: string, maxLines: number): string {
  if (!message || maxLines === Infinity) return message;
  const lines = message.split('\n');
  const header = lines.findIndex((line) => /^\s*Call log:\s*$/.test(line));
  if (header === -1) return message;

  let end = header + 1;
  while (end < lines.length && /^\s+\S/.test(lines[end])) end++;
  const log = lines.slice(header + 1, end);
  const keep = Math.max(0, maxLines);
  if (log.length <= keep) return message;

  const head = Math.min(2, keep);
  const tail = keep - head;
  const dropped = log.length - head - tail;
  const shortened = [
    ...log.slice(0, head),
    `  - … ${dropped} more line${dropped === 1 ? '' : 's'}`,
    ...(tail > 0 ? log.slice(-tail) : []),
  ];
  return [...lines.slice(0, header + 1), ...shortened, ...lines.slice(end)].join('\n');
}

/** Fenced code block, or nothing when the body is empty. */
function fenced(label: string, lang: string, body: string | undefined): string[] {
  if (!body) return [];
  return [label, '```' + lang, body, '```', ''];
}

/**
 * Build markdown content for the CDATA block.
 *
 * Only what the `<failure>` attributes do not already say: project, test id,
 * file, duration and failure source live in the attributes, so repeating them
 * here would only cost tokens.
 */
export function buildMarkdownContext(context: FailureContext, options: ResolvedOptions): string {
  const lines: string[] = [];
  const fullTitlePath = context.fullTitlePath ?? context.title;
  const location = context.errorLocation ?? `${context.fileName}:${context.lineNumber}`;

  lines.push(`**Test:** ${fullTitlePath}`);
  lines.push(`**Location:** \`${location}\``);
  lines.push('');

  if (context.attemptsSummary) {
    lines.push(`**Retries:** ${context.attemptsSummary}`, '');
  }

  lines.push(...fenced('**Code:**', 'text', context.snippet));
  lines.push(...fenced('**Stack:**', 'text', context.stack));
  lines.push(...fenced('**Caused by:**', 'text', context.cause));

  if (context.additionalErrors && context.additionalErrors.length > 0) {
    lines.push(`**Further errors (${context.additionalErrors.length}):**`);
    for (const extra of context.additionalErrors) {
      lines.push('```text', extra, '```');
    }
    lines.push('');
  }

  lines.push(
    ...fenced(
      options.maxLogLines === Infinity
        ? '**Console Logs:**'
        : `**Console Logs (last ${options.maxLogLines}):**`,
      'text',
      context.logs
    )
  );

  lines.push(...fenced('**Page Snapshot (ARIA):**', 'yaml', context.pageSnapshot));

  if (context.attachments) {
    lines.push('**Attachments:**');
    lines.push(context.attachments);
    lines.push('');
  }

  lines.push(`**Hint:** ${context.hint}`);

  return lines.join('\n');
}

/** Attributes shared by `<failure>` and `<flaky_test>`. */
function failureAttributes(context: FailureContext): string {
  const failureSource = context.failureSource ?? {
    phase: 'unknown' as const,
    summary: 'unknown failure source',
  };
  const testId = context.testId ?? context.failureId;
  const project = context.projectName ? ` project="${escapeXml(context.projectName)}"` : '';
  const tags =
    context.tags && context.tags.length > 0 ? ` tags="${escapeXml(context.tags.join(' '))}"` : '';
  const attempts =
    context.attempts && context.attempts > 1 ? ` attempts="${context.attempts}"` : '';

  return `id="${context.failureId}" type="${context.errorType}" source="${failureSource.phase}"${project} test_id="${escapeXml(testId)}" file="${escapeXml(context.fileName)}" line="${context.lineNumber}" duration="${context.duration}ms" retry="${context.retry}"${attempts}${tags}`;
}

/**
 * Format a failure as an XML block with CDATA-wrapped markdown.
 *
 * A flaky test (one that recovered on a retry) gets a compact `<flaky_test>`
 * block instead: it needs no fix right now, and a full `<failure>` block reads
 * to an agent exactly like one that does.
 */
export function formatFailure(context: FailureContext, options: ResolvedOptions): string {
  const failureSource = context.failureSource ?? {
    phase: 'unknown' as const,
    summary: 'unknown failure source',
  };
  const stepTag = context.failedStep
    ? `\n    <failed_step>${escapeXml(context.failedStep)}</failed_step>`
    : '';
  const detailsTag = context.detailsPath
    ? `\n    <details_file>${escapeXml(context.detailsPath)}</details_file>`
    : '';
  const summary = `<error_summary>${escapeXml(context.errorMessage)}</error_summary>`;
  const sourceTag = `<failure_source phase="${failureSource.phase}">${escapeXml(failureSource.summary)}</failure_source>`;
  const reproduceTag = `<reproduce_command>${escapeXml(context.reproduceCommand)}</reproduce_command>`;

  if (context.outcome === 'flaky') {
    return `  <flaky_test ${failureAttributes(context)}>
    ${summary}
    ${sourceTag}${stepTag}
    ${reproduceTag}${detailsTag}
  </flaky_test>`;
  }

  const markdown = buildMarkdownContext(context, options);

  return `  <failure ${failureAttributes(context)}>
    ${summary}
    ${sourceTag}${stepTag}
    <context_markdown><![CDATA[
${escapeCdata(markdown)}
    ]]></context_markdown>
    ${reproduceTag}${detailsTag}
  </failure>`;
}

/**
 * A failure identical to one already printed: the same test failing with the
 * same error in another project. One line pointing at the first block instead
 * of the whole block again.
 */
export function formatRepeatedFailure(context: FailureContext, sameAs: string): string {
  const detailsAttr = context.detailsPath
    ? ` details_file="${escapeXml(context.detailsPath)}"`
    : '';
  return `  <repeated_failure ${failureAttributes(context)} same_as="${sameAs}"${detailsAttr} />`;
}

/**
 * Format an error raised outside any test: a test file that fails to load, a
 * failing `globalSetup`, a worker that crashed between tests.
 */
export function formatGlobalError(error: {
  message: string;
  location?: string;
  snippet?: string;
  stack?: string;
}): string {
  const lines: string[] = [];
  if (error.location) lines.push(`**Location:** \`${error.location}\``, '');
  lines.push(...fenced('**Code:**', 'text', error.snippet));
  lines.push(...fenced('**Stack:**', 'text', error.stack));
  lines.push(
    '**Hint:** No test could report this error. Fix it first: until it is fixed, the tests it affects do not run at all.'
  );

  const locationAttr = error.location ? ` location="${escapeXml(error.location)}"` : '';
  return `  <global_error${locationAttr}>
    <error_summary>${escapeXml(error.message)}</error_summary>
    <context_markdown><![CDATA[
${escapeCdata(lines.join('\n'))}
    ]]></context_markdown>
  </global_error>`;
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
export function formatHeader(
  totalTests: number,
  workers: number,
  project: string,
  server?: string
): string {
  const projectAttr = project ? ` project="${escapeXml(project)}"` : '';
  const serverAttr = server ? ` server="${escapeXml(server)}"` : '';
  return `<test_run>
  <suite_info total="${totalTests}" workers="${workers}"${projectAttr}${serverAttr} />`;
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
  duration: number,
  globalErrors = 0
): string {
  const errorsAttr = globalErrors > 0 ? ` global_errors="${globalErrors}"` : '';
  return `  <result_summary status="${status}" passed="${passed}" failed="${failed}" skipped="${skipped}" flaky="${flaky}"${errorsAttr} duration="${duration}ms" />
</test_run>`;
}
