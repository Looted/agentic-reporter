import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import AgenticReporter from '../src/reporter';
import { sanitizeId } from '../src/formatter';
import * as fs from 'fs';
import * as path from 'path';
import { PassThrough } from 'stream';

// Mock fs
vi.mock('fs', async () => {
  const actual = await vi.importActual('fs');
  return {
    ...actual,
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    readFileSync: vi.fn(),
    readdirSync: vi.fn(),
    readSync: vi.fn(),
    existsSync: vi.fn(),
    unlinkSync: vi.fn(),
    promises: {
      unlink: vi.fn().mockResolvedValue(undefined),
      mkdir: vi.fn().mockResolvedValue(undefined),
      writeFile: vi.fn().mockResolvedValue(undefined),
      stat: vi.fn().mockResolvedValue({ isDirectory: () => true }),
      readdir: vi.fn().mockResolvedValue([]),
    },
  };
});

// Mock process.exit
const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => {
  return undefined as never;
});

describe('AgenticReporter', () => {
  let outputStream: PassThrough;
  let reporter: AgenticReporter;

  beforeEach(() => {
    outputStream = new PassThrough();
    reporter = new AgenticReporter({ outputStream, enableDetailedReport: true });
    mockExit.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const mockTest = {
    title: 'should fail',
    titlePath: () => ['tests', 'example.spec.ts', 'should fail'],
    location: { file: 'tests/example.spec.ts', line: 10 },
    parent: {
      project: () => ({ name: 'chromium' }),
    },
  };

  const mockResult = {
    status: 'failed',
    duration: 100,
    retry: 0,
    error: {
      message: 'Test failed',
      stack: 'Error: Test failed\n    at tests/example.spec.ts:10:5',
    },
    stdout: ['console log 1\n', 'console log 2\n'],
    stderr: ['console error 1\n'],
    attachments: [],
  };

  it('writes detailed report file on failure', async () => {
    // Setup
    const config = {
      workers: 1,
      projects: [{ name: 'chromium' }],
      outputDir: 'test-results-mock',
    } as any;

    reporter.onBegin(config, { allTests: () => [mockTest] } as any);
    reporter.onTestEnd(mockTest as any, mockResult as any);
    await reporter.onEnd({ status: 'failed' } as any);

    // Verify file write
    const expectedFileName = `${sanitizeId(mockTest.titlePath().join('_'))}-details.xml`;
    const expectedPath = path.join('test-results-mock', expectedFileName);

    expect(fs.promises.mkdir).toHaveBeenCalledWith('test-results-mock', { recursive: true });
    expect(fs.promises.writeFile).toHaveBeenCalledWith(expectedPath, expect.stringContaining('<failure'));

    // Verify file content has full logs
    const callArgs = vi.mocked(fs.promises.writeFile).mock.calls[0];
    const fileContent = callArgs[1] as string;
    expect(fileContent).toContain('console log 1');
    expect(fileContent).toContain('console log 2');
    expect(fileContent).toContain('console error 1');
  });

  it('writes a run manifest at begin and finalizes it at end', () => {
    const config = createConfig();

    reporter.onBegin(config, createSuite([mockTest]));
    reporter.onEnd({ status: 'failed' } as unknown as Parameters<AgenticReporter['onEnd']>[0]);

    const manifestPath = path.join('test-results-mock', 'agentic-run-manifest.json');
    const manifestWrites = vi
      .mocked(fs.writeFileSync)
      .mock.calls.filter(([filePath]) => filePath === manifestPath)
      .map(([, content]) => JSON.parse(String(content)) as Record<string, unknown>);

    expect(manifestWrites).toHaveLength(2);
    expect(manifestWrites[0]).toMatchObject({
      project: 'chromium',
      status: 'running',
      totalTests: 1,
      workers: 1,
    });
    expect(manifestWrites[0].runId).toEqual(expect.stringMatching(/^agentic-/));
    expect(manifestWrites[1]).toMatchObject({
      runId: manifestWrites[0].runId,
      status: 'failed',
      failed: 0,
      passed: 0,
      skipped: 0,
    });
  });

  it('uses project outputDir and test-results fallback for manifests', () => {
    reporter.onBegin(
      {
        workers: 1,
        projects: [{ name: 'chromium', outputDir: 'project-results' }],
      } as unknown as Parameters<AgenticReporter['onBegin']>[0],
      createSuite([])
    );

    expect(fs.writeFileSync).toHaveBeenCalledWith(
      path.join('project-results', 'agentic-run-manifest.json'),
      expect.any(String)
    );

    vi.clearAllMocks();
    reporter = new AgenticReporter({ outputStream, enableDetailedReport: true });
    reporter.onBegin(
      { workers: 1, projects: [] } as unknown as Parameters<AgenticReporter['onBegin']>[0],
      createSuite([])
    );

    expect(fs.writeFileSync).toHaveBeenCalledWith(
      path.join('test-results', 'agentic-run-manifest.json'),
      expect.any(String)
    );
  });

  it('includes details file link in standard output', async () => {
    const config = {
      workers: 1,
      projects: [{ name: 'chromium' }],
      outputDir: 'test-results-mock',
    } as any;

    reporter.onBegin(config, { allTests: () => [mockTest] } as any);
    reporter.onTestEnd(mockTest as any, mockResult as any);

    await new Promise(resolve => setTimeout(resolve, 0)); const output = await streamToString(outputStream);
    const expectedFileName = `${sanitizeId(mockTest.titlePath().join('_'))}-details.xml`;
    const expectedPath = path.join('test-results-mock', expectedFileName);

    expect(output).toContain(`<details_file>${expectedPath}</details_file>`);
    expect(output).toContain(`**Full Details:** \`${expectedPath}\``);
  });

  it('does not write file if enableDetailedReport is false', async () => {
    reporter = new AgenticReporter({ outputStream, enableDetailedReport: false });
    const config = {
      workers: 1,
      projects: [{ name: 'chromium' }],
      outputDir: 'test-results-mock',
    } as any;

    reporter.onBegin(config, { allTests: () => [mockTest] } as any);
    reporter.onTestEnd(mockTest as any, mockResult as any);
    await reporter.onEnd({ status: 'failed' } as any);

    expect(fs.promises.writeFile).not.toHaveBeenCalled();
  });

  it('exits immediately when max failures exceeded (default behavior)', () => {
    reporter = new AgenticReporter({
      outputStream,
      maxFailures: 1,
    });
    const config = { workers: 1, projects: [] } as any;

    reporter.onBegin(config, { allTests: () => [] } as any);

    // First failure
    reporter.onTestEnd(mockTest as any, mockResult as any);
    expect(mockExit).not.toHaveBeenCalled();

    // Second failure - should trigger exit
    reporter.onTestEnd(mockTest as any, mockResult as any);
    expect(mockExit).toHaveBeenCalledWith(1);
  });

  it('does not exit by default (maxFailures is false/Infinity)', () => {
    // Default options
    reporter = new AgenticReporter({
      outputStream,
    });
    const config = { workers: 1, projects: [] } as any;

    reporter.onBegin(config, { allTests: () => [] } as any);

    // 10 failures
    for (let i = 0; i < 10; i++) {
        reporter.onTestEnd(mockTest as any, mockResult as any);
    }

    expect(mockExit).not.toHaveBeenCalled();
  });

  it('does not exit if maxFailures is explicitly false', () => {
    reporter = new AgenticReporter({
      outputStream,
      maxFailures: false,
    });
    const config = { workers: 1, projects: [] } as any;

    reporter.onBegin(config, { allTests: () => [] } as any);

    // 10 failures
    for (let i = 0; i < 10; i++) {
        reporter.onTestEnd(mockTest as any, mockResult as any);
    }

    expect(mockExit).not.toHaveBeenCalled();
  });

  it('deletes existing failure report and snapshot when test passes', async () => {
    reporter = new AgenticReporter({ outputStream, enableDetailedReport: true });
    const config = {
      workers: 1,
      projects: [{ name: 'chromium' }],
      outputDir: 'test-results-mock',
    } as any;

    const expectedFileName = `${sanitizeId(mockTest.titlePath().join('_'))}-details.xml`;
    const expectedPath = path.join('test-results-mock', expectedFileName);
    const expectedSnapshotName = `${sanitizeId(mockTest.titlePath().join('_'))}-snapshot.html`;
    const expectedSnapshotPath = path.join('test-results-mock', expectedSnapshotName);

    // Mock file existence in fs.promises.readdir during onBegin
    vi.mocked(fs.promises.stat).mockResolvedValue({ isDirectory: () => true } as any);
    vi.mocked(fs.promises.readdir).mockResolvedValue([expectedFileName, expectedSnapshotName] as any);

    await reporter.onBegin(config, { allTests: () => [] } as any);

    // Passing test
    const passedResult = { ...mockResult, status: 'passed' };
    reporter.onTestEnd(mockTest as any, passedResult as any);

    await reporter.onEnd({ status: 'passed' } as any);

    expect(fs.promises.unlink).toHaveBeenCalledWith(expectedPath);
    expect(fs.promises.unlink).toHaveBeenCalledWith(expectedSnapshotPath);
  });

  it('reports flaky tests as failures and emits details', async () => {
    reporter = new AgenticReporter({ outputStream, enableDetailedReport: true });
    const config = {
      workers: 1,
      projects: [{ name: 'chromium' }],
      outputDir: 'test-results-mock',
    } as any;

    await reporter.onBegin(config, { allTests: () => [mockTest] } as any);

    const flakyTest = {
      ...mockTest,
      retries: 1,
      results: [
        { status: 'failed', error: { message: 'Failed on first try' }, attachments: [], stdout: [], stderr: [], duration: 100, retry: 0 },
        { status: 'passed', attachments: [], stdout: [], stderr: [], duration: 100, retry: 1 }
      ]
    };

    const passedResult = { status: 'passed', retry: 1 };
    reporter.onTestEnd(flakyTest as any, passedResult as any);

    await new Promise(resolve => setTimeout(resolve, 0)); const output = await streamToString(outputStream);

    expect(output).toContain('<error_summary>Failed on first try</error_summary>');
    expect(output).toContain('failure id=');
  });

  it('warns about previous reports but continues', async () => {
    reporter = new AgenticReporter({
      outputStream,
      checkPreviousReports: true,
      previousReportsPolicy: 'warn',
    });
    const config = {
      workers: 1,
      projects: [{ name: 'chromium' }],
      outputDir: 'test-results-mock',
    } as any;

    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue(['test-details.xml'] as any);

    reporter.onBegin(config, { allTests: () => [] } as any);

    const output = await streamToString(outputStream);

    expect(output).toContain('<agentic-prompt type="warning">');
    expect(output).toContain('test-details.xml');


    // Should NOT exit and NOT ask for input
    expect(mockExit).not.toHaveBeenCalled();
    expect(fs.readSync).not.toHaveBeenCalled();
  });

  it('uses custom reproduce command if provided', async () => {
    reporter = new AgenticReporter({
      outputStream,
      getReproduceCommand: (data) => `custom run ${data.file}:${data.line} --p=${data.project}`,
    });
    const config = {
      workers: 1,
      projects: [{ name: 'chromium' }],
      outputDir: 'test-results-mock',
    } as any;

    reporter.onBegin(config, { allTests: () => [mockTest] } as any);
    reporter.onTestEnd(mockTest as any, mockResult as any);

    await new Promise(resolve => setTimeout(resolve, 0)); const output = await streamToString(outputStream);

    expect(output).toContain('<reproduce_command>custom run tests/example.spec.ts:10 --p=chromium</reproduce_command>');
  });

  it('correctly resolves project name from test parent', async () => {
    reporter = new AgenticReporter({ outputStream });
    const config = {
      workers: 1,
      projects: [{ name: 'chromium' }, { name: 'firefox' }],
      outputDir: 'test-results-mock',
    } as any;

    const firefoxTest = {
      ...mockTest,
      parent: {
        project: () => ({ name: 'firefox' }),
      },
    };

    reporter.onBegin(config, { allTests: () => [firefoxTest] } as any);
    reporter.onTestEnd(firefoxTest as any, mockResult as any);

    await new Promise(resolve => setTimeout(resolve, 0)); const output = await streamToString(outputStream);

    expect(output).toContain('--project=firefox');
  });

  describe('Progress Heartbeat', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      // Ensure Date.now() starts at a known time
      vi.setSystemTime(1000);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('emits progress periodically', async () => {
      reporter = new AgenticReporter({
        outputStream,
        progressInterval: 5000,
      });

      const config = { workers: 1, projects: [] } as any;
      await reporter.onBegin(config, { allTests: () => [1, 2, 3] } as any);

      // Advance time by 5s to trigger interval
      vi.advanceTimersByTime(5000);

      // We use a small timeout to let the event loop process the write before streamToString captures it
      await reporter.onEnd({ status: 'passed' } as any);

      const output = await streamToString(outputStream);
      expect(output).toContain('<agentic_progress passed="0" failed="0" skipped="0" flaky="0" total="3" elapsed="5000ms" />');
    });

    it('does not emit progress if interval is disabled', async () => {
      reporter = new AgenticReporter({
        outputStream,
        progressInterval: false,
      });

      const config = { workers: 1, projects: [] } as any;
      await reporter.onBegin(config, { allTests: () => [1, 2, 3] } as any);

      vi.advanceTimersByTime(100000);
      await reporter.onEnd({ status: 'passed' } as any);

      const output = await streamToString(outputStream);
      expect(output).not.toContain('<agentic_progress');
    });
  });

  it('validates invalid numeric options and falls back to defaults', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    reporter = new AgenticReporter({
      outputStream,
      maxFailures: 0,
      maxStackFrames: 0,
    });

    reporter.onBegin(createConfig(), createSuite([]));

    expect(warnSpy).toHaveBeenCalledWith(
      '[AgenticReporter] maxFailures must be >= 1 or false, using default'
    );
    expect(warnSpy).toHaveBeenCalledWith(
      '[AgenticReporter] maxStackFrames must be >= 1, using default'
    );

    warnSpy.mockRestore();
    vi.mocked(fs.promises.writeFile).mockReset();
  });

  it('uses process stdout as the default output stream option', () => {
    const defaultReporter = new AgenticReporter();

    expect(defaultReporter).toBeInstanceOf(AgenticReporter);
  });

  it('uses chromium fallback when first project has no name', async () => {
    reporter.onBegin(
      { ...createConfig(), projects: [{ name: '' }] } as unknown as Parameters<
        AgenticReporter['onBegin']
      >[0],
      createSuite([mockTest])
    );
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      mockResult as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );
    await reporter.onEnd({ status: 'failed' } as unknown as Parameters<AgenticReporter['onEnd']>[0]);

    const output = await streamToString(outputStream);

    expect(output).toContain('--project=chromium');
  });

  it('swallows stdout and stderr hook events', async () => {
    reporter.onStdOut('ignored stdout');
    reporter.onStdErr(Buffer.from('ignored stderr'));

    const output = await streamToString(outputStream);

    expect(output).toBe('');
  });

  it('counts skipped tests and emits final summary', async () => {
    reporter.onBegin(createConfig(), createSuite([mockTest]));
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      { ...mockResult, status: 'skipped' } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );
    await reporter.onEnd({ status: 'passed' } as unknown as Parameters<AgenticReporter['onEnd']>[0]);

    const output = await streamToString(outputStream);

    expect(output).toContain('skipped="1"');
    expect(output).toContain('<result_summary status="passed"');
  });

  it('emits overflow warning in final summary when failures were suppressed', async () => {
    reporter = new AgenticReporter({ outputStream, maxFailures: 1 });
    reporter.onBegin(createConfig(), createSuite([mockTest]));
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      mockResult as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      mockResult as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );
    await reporter.onEnd({ status: 'failed' } as unknown as Parameters<AgenticReporter['onEnd']>[0]);

    const output = await streamToString(outputStream);

    expect(output).toContain('<overflow_warning suppressed="1">');
    expect(output).toContain('failed="2"');
  });

  it('handles missing error objects with unknown fallback context', async () => {
    reporter.onBegin(createConfig(), createSuite([mockTest]));
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      { ...mockResult, error: undefined } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );

    const output = await streamToString(outputStream);

    expect(output).toContain('<error_summary>Unknown error</error_summary>');
    expect(output).toContain('type="unknown"');
  });

  it('classifies attachment paths and reports whether each path exists', async () => {
    vi.mocked(fs.existsSync).mockImplementation((targetPath) =>
      String(targetPath).endsWith('trace.zip')
    );

    reporter.onBegin(createConfig(), createSuite([mockTest]));
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      {
        ...mockResult,
        attachments: [
          { name: 'trace', path: 'trace.zip' },
          { path: 'screenshot.png' },
          { name: 'error-context', path: 'error-context.md' },
          { name: 'body-only' },
        ],
      } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );

    const output = await streamToString(outputStream);

    expect(output).toContain('- trace (trace, exists): `trace.zip`');
    expect(output).toContain('- attachment (screenshot, missing): `screenshot.png`');
    expect(output).toContain('- error-context (error-context, missing): `error-context.md`');
    expect(output).not.toContain('body-only');
  });

  it('classifies video snapshot console and generic attachments', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    reporter.onBegin(createConfig(), createSuite([mockTest]));
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      {
        ...mockResult,
        attachments: [
          { name: 'video', path: 'video.webm' },
          { name: 'snapshot', path: 'snapshot.html' },
          { name: 'console', path: 'failure.console.log' },
          { name: 'custom', path: 'artifact.dat' },
        ],
      } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );

    const output = await streamToString(outputStream);

    expect(output).toContain('- video (video, exists): `video.webm`');
    expect(output).toContain('- snapshot (snapshot-html, exists): `snapshot.html`');
    expect(output).toContain('- console (console-log, exists): `failure.console.log`');
    expect(output).toContain('- custom (attachment, exists): `artifact.dat`');
  });

  it('summarizes failure source and includes project/test metadata', async () => {
    const testWithId = {
      ...mockTest,
      id: 'project-file-test-id',
      titlePath: () => ['root', 'suite', 'should fail'],
    };
    const message = 'Test timeout of 60000ms exceeded while running "beforeEach" hook.';

    reporter.onBegin(createConfig(), createSuite([testWithId]));
    reporter.onTestEnd(
      testWithId as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      {
        ...mockResult,
        steps: [
          {
            category: 'hook',
            title: 'Before Hooks',
            error: { message },
            steps: [{ category: 'hook', title: 'beforeEach hook', error: { message }, steps: [] }],
          },
        ],
        error: { message, stack: 'Error: timeout\n    at tests/example.spec.ts:10:5' },
      } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );

    const output = await streamToString(outputStream);

    expect(output).toContain('<project>chromium</project>');
    expect(output).toContain('<test_id>project-file-test-id</test_id>');
    expect(output).toContain('<full_title_path>root › suite › should fail</full_title_path>');
    expect(output).toContain('<failure_source phase="setup">beforeEach hook</failure_source>');
  });

  // The phase now comes from Playwright's own step categories instead of from
  // substring-matching the error text. The trees below are shaped like the ones
  // Playwright really produces — checked by running genuine failures through a
  // probe reporter — where a failure is attached to every step on the path from
  // the failing step up to the root, so the deepest match is the origin.
  describe('failure source classification', () => {
    const step = (
      category: string,
      title: string,
      error?: Record<string, string>
    ): Record<string, unknown> => ({ category, title, error, steps: [] });

    const wrap = (parent: Record<string, unknown>, ...children: unknown[]): unknown => ({
      ...parent,
      steps: children,
    });

    const phaseOf = async (
      steps: unknown[],
      error: Record<string, string>
    ): Promise<string> => {
      const stream = new PassThrough();
      const isolated = new AgenticReporter({ outputStream: stream, enableDetailedReport: false });

      isolated.onBegin(createConfig(), createSuite([mockTest]));
      isolated.onTestEnd(
        mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
        { ...mockResult, steps, error } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
      );

      const output = await streamToString(stream);
      const match = /<failure_source phase="([^"]+)">([^<]*)<\/failure_source>/.exec(output);
      expect(match, 'expected a <failure_source> element').not.toBeNull();
      return `${match?.[1]}|${match?.[2]}`;
    };

    it.each([
      ['hook', 'beforeEach hook', 'setup', 'beforeEach hook'],
      ['hook', 'beforeAll hook', 'setup', 'beforeAll hook'],
      // The title is user content and goes through `escapeXml` like everything
      // else, so a fixture named with quotes or angle brackets cannot break the
      // XML. The escaped form is the expectation, not a workaround.
      ['fixture', 'Fixture "auth"', 'setup', 'Fixture &quot;auth&quot;'],
      ['expect', 'Expect "toBe"', 'assertion', 'assertion failure'],
      ['pw:api', 'Click', 'runtime', 'test runtime'],
      ['test.step', 'seed the database', 'runtime', 'test runtime'],
      ['test.attach', 'attach screenshot', 'runtime', 'test runtime'],
      // A category this reporter has never seen is not evidence of a phase it
      // does know, so it falls back to the test's own code.
      ['some-future-category', 'Whatever', 'runtime', 'test runtime'],
      // `STEP_PHASES` is a plain object, so a bare index would also answer for
      // anything on `Object.prototype`. `constructor` and `toString` are the
      // two that would otherwise return a function instead of `undefined`.
      ['constructor', 'Whatever', 'runtime', 'test runtime'],
      ['toString', 'Whatever', 'runtime', 'test runtime'],
    ])(
      'maps a %s step titled %j to %s',
      async (category, title, phase, summary) => {
        const message = 'Error: boom';
        const result = await phaseOf([step(category, title, { message })], { message });
        expect(result).toBe(`${phase}|${summary}`);
      }
    );

    // A setup step's title is the useful part, so it is trimmed rather than
    // passed through raw. A blank title says nothing and falls back to the
    // generic summary; a padded one must not leak its padding into the XML.
    it.each([
      ['   ', 'setup hook'],
      ['  beforeEach hook  ', 'beforeEach hook'],
    ])('handles a setup step titled %j', async (title, summary) => {
      const message = 'Error: boom';
      const result = await phaseOf([step('hook', title, { message })], { message });
      expect(result).toBe(`setup|${summary}`);
    });

    // `title` is required on a real TestStep, but a partial one must not take
    // the whole failure block down with a TypeError.
    it('handles a setup step with no title', async () => {
      const message = 'Error: boom';
      const orphan = { category: 'hook', error: { message } };
      const result = await phaseOf([orphan], { message });
      expect(result).toBe('setup|setup hook');
    });

    // `steps` is required on a real TestStep, but a synthetic or partial result
    // need not have it, and a missing child list must not throw.
    it('tolerates a step with no child list', async () => {
      const message = 'Error: boom';
      const orphan = { category: 'expect', title: 'Expect "toBe"', error: { message } };
      const result = await phaseOf([orphan], { message });
      expect(result).toBe('assertion|assertion failure');
    });

    // The old classifier read the error message and the stack. Each of these
    // messages contains a substring it matched, and each was relabelled into a
    // phase the step tree contradicts. The category decides now, so the text
    // cannot move the answer — which is the whole point of the change.
    it.each([
      ['to be', 'Error: there is to be no retry for this test'],
      ['locator', 'Error: locator resolved to 3 elements, expected 1'],
      ['fixture', 'Error: cannot read /fixtures/user.ts'],
      ['seed', 'Error: random seed 42 produced an empty list'],
      ['test data', 'Error: test data factory returned undefined'],
      ['duplicate annotations', 'Error: duplicate annotations for test "x"'],
      ['expect(', 'Error: expect(received) was never called'],
    ])('ignores the misleading substring %j in a runtime failure', async (_label, message) => {
      const result = await phaseOf([step('pw:api', 'Click', { message })], { message });
      expect(result).toBe('runtime|test runtime');
    });

    // Playwright attaches the failure to every step on the path to the root.
    // The deepest one is the origin, so an outer wrapper must not win.
    it('prefers the deepest step carrying the error', async () => {
      const message = 'Error: expect(received).toBe(expected)';
      const steps = [
        wrap(
          step('test.step', 'outer', { message }),
          wrap(
            step('test.step', 'inner', { message }),
            step('expect', 'Expect "toBe"', { message })
          )
        ),
      ];

      expect(await phaseOf(steps, { message })).toBe('assertion|assertion failure');
    });

    // A timeout is recorded on the result, not on any step: the test body was
    // mid-`await` when the clock ran out. An unrelated error thrown by
    // `afterEach` *is* on a step, and must not be mistaken for the failure.
    // Matching on the message is what keeps the two apart.
    it('does not attribute a timeout to an unrelated afterEach error', async () => {
      const message = 'Test timeout of 300ms exceeded.';
      const steps = [
        wrap(
          step('hook', 'After Hooks', { message: 'Error: afterEach boom' }),
          step('hook', 'afterEach hook', { message: 'Error: afterEach boom' })
        ),
      ];

      expect(await phaseOf(steps, { message })).toBe('runtime|test runtime');
    });

    it('reports runtime when steps exist but none carries the error', async () => {
      const steps = [step('hook', 'Before Hooks'), step('hook', 'After Hooks')];
      expect(await phaseOf(steps, { message: 'Error: kaboom' })).toBe('runtime|test runtime');
    });

    // A step whose error object carries neither a message nor a value cannot be
    // correlated with anything, so it must not be treated as the origin.
    it('ignores a step whose error carries no message', async () => {
      const steps = [step('expect', 'Expect "toBe"', {}), step('hook', 'Before Hooks')];
      expect(await phaseOf(steps, { message: 'Error: kaboom' })).toBe('runtime|test runtime');
    });

    // Defensive: a result with no error at all has nothing to correlate a step
    // against. Matching on the empty string would latch onto whichever step
    // happened to carry a failure.
    it('reports runtime when the result carries no error', async () => {
      const stream = new PassThrough();
      const isolated = new AgenticReporter({ outputStream: stream, enableDetailedReport: false });

      isolated.onBegin(createConfig(), createSuite([mockTest]));
      isolated.onTestEnd(
        mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
        {
          ...mockResult,
          steps: [step('expect', 'Expect "toBe"', { message: 'Error: something' })],
          error: undefined,
        } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
      );

      const output = await streamToString(stream);
      expect(output).toContain('<failure_source phase="runtime">test runtime</failure_source>');
    });

    it('reports unknown when no step was recorded at all', async () => {
      expect(await phaseOf([], { message: 'Error: boom' })).toBe(
        'unknown|unknown failure source'
      );
    });

    // `value` is what Playwright records when anything other than an Error was
    // thrown, in which case there is no `message` to compare.
    it('matches a thrown non-Error value', async () => {
      const result = await phaseOf([step('expect', 'Expect "toBe"', { value: 'not an error' })], {
        value: 'not an error',
      });
      expect(result).toBe('assertion|assertion failure');
    });
  });

  it('omits attachment output when includeAttachments is false', async () => {
    reporter = new AgenticReporter({ outputStream, includeAttachments: false });
    reporter.onBegin(createConfig(), createSuite([mockTest]));
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      {
        ...mockResult,
        attachments: [{ name: 'trace', path: 'trace.zip' }],
      } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );

    const output = await streamToString(outputStream);

    expect(output).not.toContain('trace.zip');
  });

  it('warns and still emits failure when detailed report file write fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(fs.promises.writeFile).mockRejectedValueOnce(new Error('disk full'));

    reporter.onBegin(createConfig(), createSuite([mockTest]));
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      mockResult as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );
    await reporter.onEnd({ status: 'failed' } as unknown as Parameters<AgenticReporter['onEnd']>[0]);

    const output = await streamToString(outputStream);

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[AgenticReporter] Failed to write detailed report'),
      expect.any(Error)
    );
    expect(output).toContain('<failure');

    warnSpy.mockRestore();
    vi.mocked(fs.promises.writeFile).mockReset();
  });

  it('warns and continues when manifest write fails', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(fs.writeFileSync).mockImplementation((filePath) => {
      if (String(filePath).endsWith('agentic-run-manifest.json')) {
        throw new Error('manifest disk full');
      }
    });

    reporter.onBegin(createConfig(), createSuite([]));

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[AgenticReporter] Failed to write run manifest'),
      expect.any(Error)
    );

    warnSpy.mockRestore();
    vi.mocked(fs.writeFileSync).mockReset();
  });

  it('continues when previous report input cannot be read', async () => {
    reporter = new AgenticReporter({ outputStream, checkPreviousReports: true });
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue(['test-details.xml'] as never);
    vi.mocked(fs.readSync).mockImplementation(() => {
      throw new Error('no stdin');
    });

    reporter.onBegin(createConfig(), createSuite([]));

    const output = await streamToString(outputStream);

    expect(output).toContain('[AgenticReporter] Failed to read input');
    expect(mockExit).not.toHaveBeenCalled();
  });

  it('supports non-interactive previous report warn policy', async () => {
    reporter = new AgenticReporter({
      outputStream,
      checkPreviousReports: true,
      previousReportsPolicy: 'warn',
    });
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue(['test-details.xml'] as never);

    reporter.onBegin(createConfig(), createSuite([]));

    const output = await streamToString(outputStream);

    expect(output).toContain('<agentic-prompt type="warning">');
    expect(output).toContain('<policy>warn</policy>');
    expect(fs.readSync).not.toHaveBeenCalled();
    expect(mockExit).not.toHaveBeenCalled();
  });

  it('supports non-interactive previous report fail policy', () => {
    reporter = new AgenticReporter({
      outputStream,
      checkPreviousReports: true,
      previousReportsPolicy: 'fail',
    });
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue(['test-details.xml'] as never);

    reporter.onBegin(createConfig(), createSuite([]));

    expect(fs.readSync).not.toHaveBeenCalled();
    expect(mockExit).toHaveBeenCalledWith(1);
  });

  it('does not write manifests or stale warnings when detailed reports are disabled', async () => {
    reporter = new AgenticReporter({ outputStream, enableDetailedReport: false });
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue(['old-details.xml'] as never);

    reporter.onBegin(createConfig(), createSuite([mockTest]));
    await reporter.onEnd({ status: 'passed' } as unknown as Parameters<AgenticReporter['onEnd']>[0]);

    const output = await streamToString(outputStream);

    expect(output).not.toContain('<stale_artifact_warning');
    expect(fs.writeFileSync).not.toHaveBeenCalled();
  });

  it('does not emit stale warnings when previousReportsPolicy is ignore', async () => {
    reporter = new AgenticReporter({ outputStream, previousReportsPolicy: 'ignore' });
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue(['old-details.xml'] as never);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ runId: 'old&run' }) as never);

    reporter.onBegin(createConfig(), createSuite([]));

    const output = await streamToString(outputStream);

    expect(output).not.toContain('<stale_artifact_warning');
  });

  it('escapes stale warning manifest ids and filenames', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue(['bad&name-details.xml'] as never);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ runId: 'old&run' }) as never);

    reporter.onBegin(createConfig(), createSuite([]));

    const output = await streamToString(outputStream);

    expect(output).toContain('previous_run_id="old&amp;run"');
    expect(output).toContain('<failure>bad&amp;name-details.xml</failure>');
  });

  it('uses unknown when stale manifest has no run id', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue(['old-details.xml'] as never);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ status: 'failed' }) as never);

    reporter.onBegin(createConfig(), createSuite([]));

    const output = await streamToString(outputStream);

    expect(output).toContain('previous_run_id="unknown"');
  });

  it('skips stale warning when manifest is missing or no stale detail files exist', async () => {
    vi.mocked(fs.existsSync).mockImplementation(
      (filePath) => String(filePath) === 'test-results-mock'
    );

    reporter.onBegin(createConfig(), createSuite([]));

    let output = await streamToString(outputStream);
    expect(output).not.toContain('<stale_artifact_warning');

    outputStream = new PassThrough();
    reporter = new AgenticReporter({ outputStream, enableDetailedReport: true });
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue(['not-a-detail.txt'] as never);

    reporter.onBegin(createConfig(), createSuite([]));
    output = await streamToString(outputStream);

    expect(output).not.toContain('<stale_artifact_warning');
  });

  it('reports stale artifact inspection failures without throwing', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue(['old-details.xml'] as never);
    vi.mocked(fs.readFileSync).mockReturnValue('not-json' as never);

    reporter.onBegin(createConfig(), createSuite([]));

    const output = await streamToString(outputStream);

    expect(output).toContain('[AgenticReporter] Failed to inspect stale artifacts');
  });

  it('ignores previous reports without prompting when checkPreviousReports uses ignore policy', async () => {
    reporter = new AgenticReporter({
      outputStream,
      checkPreviousReports: true,
      previousReportsPolicy: 'ignore',
    });
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue(['old-details.xml'] as never);

    reporter.onBegin(createConfig(), createSuite([]));

    const output = await streamToString(outputStream);

    expect(output).not.toContain('Previous Failure Reports Detected');
    expect(fs.readSync).not.toHaveBeenCalled();
  });

  it('uses the test project for metadata and reproduce commands when available', async () => {
    const projectTest = {
      ...mockTest,
      parent: {
        project: () => ({ name: 'firefox' }),
      },
    };

    reporter.onBegin(createConfig(), createSuite([projectTest]));
    reporter.onTestEnd(
      projectTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      mockResult as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );

    const output = await streamToString(outputStream);

    expect(output).toContain('<project>firefox</project>');
    expect(output).toContain('--project=firefox');
  });

  it('does not prompt when previous report directory is missing', async () => {
    reporter = new AgenticReporter({ outputStream, checkPreviousReports: true });
    vi.mocked(fs.existsSync).mockReturnValue(false);

    reporter.onBegin(createConfig(), createSuite([]));

    const output = await streamToString(outputStream);

    expect(output).not.toContain('<agentic-prompt');
  });

  it('does not delete reports when detailed reports are disabled', () => {
    reporter = new AgenticReporter({ outputStream, enableDetailedReport: false });

    reporter.onBegin(createConfig(), createSuite([]));
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      { ...mockResult, status: 'passed' } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );

    expect(fs.unlinkSync).not.toHaveBeenCalled();
  });

  it('ignores deletion failures for stale detailed reports', () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.promises.unlink).mockRejectedValueOnce(new Error('locked'));

    reporter.onBegin(createConfig(), createSuite([]));
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      { ...mockResult, status: 'passed' } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );

    expect(fs.promises.unlink).toHaveBeenCalled();
  });
});

function streamToString(stream: PassThrough): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    stream.on('data', (chunk) => {
      data += chunk.toString();
    });
    stream.end();
    stream.on('finish', () => {
      resolve(data);
    });
  });
}

function createConfig(): Parameters<AgenticReporter['onBegin']>[0] {
  return {
    workers: 1,
    projects: [{ name: 'chromium' }],
    outputDir: 'test-results-mock',
  } as unknown as Parameters<AgenticReporter['onBegin']>[0];
}

function createSuite(tests: unknown[]): Parameters<AgenticReporter['onBegin']>[1] {
  return {
    allTests: () => tests,
  } as unknown as Parameters<AgenticReporter['onBegin']>[1];
}

function writeMockInput(buffer: NodeJS.ArrayBufferView, value: string): void {
  Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength).write(value);
}

function mockReadInput(value: string): void {
  const readSyncMock = vi.mocked(fs.readSync) as unknown as {
    mockImplementation(
      implementation: (
        fd: number,
        buffer: NodeJS.ArrayBufferView,
        offset: number,
        length: number,
        position: fs.ReadPosition | null
      ) => number
    ): void;
  };

  readSyncMock.mockImplementation((_fd, buffer) => {
    writeMockInput(buffer, value);
    return 1;
  });
}
