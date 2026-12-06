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

    // scanExistingReports reads the directory synchronously during onBegin.
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue([expectedFileName, expectedSnapshotName] as any);

    await reporter.onBegin(config, { allTests: () => [] } as any);

    // Passing test
    const passedResult = { ...mockResult, status: 'passed' };
    reporter.onTestEnd(mockTest as any, passedResult as any);

    await reporter.onEnd({ status: 'passed' } as any);

    expect(fs.promises.unlink).toHaveBeenCalledWith(expectedPath);
    expect(fs.promises.unlink).toHaveBeenCalledWith(expectedSnapshotPath);
  });

  it('does not queue deletions for tests that never failed', async () => {
    // An empty output directory means there is nothing to clean up, so a green
    // run must not issue any unlink syscalls at all.
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue([] as any);

    reporter.onBegin(createConfig(), createSuite([]));
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      { ...mockResult, status: 'passed' } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );

    await reporter.onEnd({ status: 'passed' } as unknown as Parameters<AgenticReporter['onEnd']>[0]);

    expect(fs.promises.unlink).not.toHaveBeenCalled();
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
    const beforeEachResult = {
      ...mockResult,
      error: {
        message: 'Test timeout of 60000ms exceeded while running "beforeEach" hook.',
        stack: 'Error: timeout\n    at tests/example.spec.ts:10:5',
      },
    };

    reporter.onBegin(createConfig(), createSuite([testWithId]));
    reporter.onTestEnd(
      testWithId as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      beforeEachResult as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );

    const output = await streamToString(outputStream);

    expect(output).toContain('<project>chromium</project>');
    expect(output).toContain('<test_id>project-file-test-id</test_id>');
    expect(output).toContain('<full_title_path>root › suite › should fail</full_title_path>');
    expect(output).toContain('<failure_source phase="setup"');
    expect(output).toContain('beforeEach hook');
  });

  it('classifies seed and assertion failures by source', async () => {
    reporter.onBegin(createConfig(), createSuite([mockTest]));

    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      {
        ...mockResult,
        error: {
          message: 'Error: Failed to seed duplicate annotations: duplicate timeKey',
          stack: 'Error: Failed to seed duplicate annotations\n    at tests/example.spec.ts:62:22',
        },
      } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      {
        ...mockResult,
        error: {
          message: 'Error: expect(locator).toBeVisible() failed',
          stack: 'Error: expect(locator).toBeVisible() failed\n    at tests/example.spec.ts:216:9',
        },
      } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );

    const output = await streamToString(outputStream);

    expect(output).toContain('<failure_source phase="data_setup"');
    expect(output).toContain('seed failure');
    expect(output).toContain('<failure_source phase="assertion"');
    expect(output).toContain('assertion failure');
  });

  it('classifies fixture setup runtime and unknown failure sources', async () => {
    reporter.onBegin(createConfig(), createSuite([mockTest]));
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      {
        ...mockResult,
        error: {
          message: 'Fixture "$tags" failed',
          stack: 'Error: fixture failure',
        },
      } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      {
        ...mockResult,
        error: {
          message: 'Application crashed unexpectedly',
          stack: 'Error: app crash',
        },
      } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      {
        ...mockResult,
        error: {
          message: '',
          stack: '',
        },
      } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );

    const output = await streamToString(outputStream);

    expect(output).toContain('<failure_source phase="setup">setup hook</failure_source>');
    expect(output).toContain('<failure_source phase="runtime">test runtime</failure_source>');
    expect(output).toContain(
      '<failure_source phase="unknown">unknown failure source</failure_source>'
    );
  });

  it('checks each attachment path once per failure', async () => {
    reporter = new AgenticReporter({ outputStream });
    const checked: string[] = [];
    vi.mocked(fs.existsSync).mockImplementation((targetPath) => {
      checked.push(String(targetPath));
      return false;
    });

    reporter.onBegin(createConfig(), createSuite([mockTest]));
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      {
        ...mockResult,
        attachments: [
          { name: 'a', path: 'attach-a.png' },
          { name: 'b', path: 'attach-b.png' },
          { name: 'c', path: 'attach-c.png' },
        ],
      } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );

    await streamToString(outputStream);

    // The detailed report and the stdout block share one attachment scan. Each
    // path is a blocking stat, so this used to cost two syscalls per failure.
    const attachmentChecks = checked.filter((p) => p.startsWith('attach-'));
    expect(attachmentChecks).toHaveLength(3);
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

  describe('working server resolution', () => {
    const failOnce = async (config: unknown): Promise<string> => {
      reporter.onBegin(
        config as Parameters<AgenticReporter['onBegin']>[0],
        createSuite([mockTest])
      );
      reporter.onTestEnd(
        mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
        mockResult as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
      );
      return streamToString(outputStream);
    };

    it('prefers the webServer url', async () => {
      const output = await failOnce({
        ...createConfig(),
        webServer: { url: 'http://localhost:3000' },
        projects: [{ name: 'chromium', use: { baseURL: 'http://localhost:4000' } }],
      });

      expect(output).toContain('<working_server>http://localhost:3000</working_server>');
    });

    it('falls back to the first project baseURL', async () => {
      const output = await failOnce({
        ...createConfig(),
        projects: [{ name: 'chromium', use: { baseURL: 'http://localhost:4000' } }],
      });

      expect(output).toContain('<working_server>http://localhost:4000</working_server>');
    });

    it('omits the tag when no server is configured', async () => {
      const output = await failOnce(createConfig());

      expect(output).not.toContain('<working_server>');
    });
  });

  it('reports only the final attempt of a retried failure', async () => {
    reporter = new AgenticReporter({ outputStream, maxFailures: false });
    const retried = { ...mockTest, retries: 2 };

    reporter.onBegin(createConfig(), createSuite([retried]));
    // Two intermediate attempts, then the one that counts.
    reporter.onTestEnd(
      retried as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      { ...mockResult, retry: 0 } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );
    reporter.onTestEnd(
      retried as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      { ...mockResult, retry: 1 } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );
    reporter.onTestEnd(
      retried as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      { ...mockResult, retry: 2 } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );

    const output = await streamToString(outputStream);

    expect(output.match(/<failure id=/g)).toHaveLength(1);
  });

  it('treats a test with no retries value as having none', async () => {
    reporter = new AgenticReporter({ outputStream });
    // mockTest defines no `retries`, so the `?? 0` fallback is what runs.
    reporter.onBegin(createConfig(), createSuite([mockTest]));
    reporter.onTestEnd(
      mockTest as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      { ...mockResult, retry: 0 } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );

    const output = await streamToString(outputStream);

    expect(output).toContain('<failure id=');
  });

  it('corrects the failure count when a counted test later passes on retry', async () => {
    reporter = new AgenticReporter({ outputStream, maxFailures: false });
    const withResults = { ...mockTest, retries: 0, results: [] };

    reporter.onBegin(createConfig(), createSuite([withResults]));
    // Counted as a failure...
    reporter.onTestEnd(
      withResults as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      mockResult as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );
    // ...then passes on a retry. The defensive correction path exists because
    // failureId is derived from titlePath alone, so a test running in more than
    // one project shares an id and can reach this state.
    reporter.onTestEnd(
      withResults as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      {
        ...mockResult,
        status: 'passed',
        retry: 1,
      } as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );
    await reporter.onEnd({ status: 'ok' } as any);

    const output = await streamToString(outputStream);

    // Reclassified as flaky and subtracted from the failure count.
    expect(output).toContain('failed="0"');
    expect(output).toContain('flaky="1"');
  });

  it('falls back to the configured project name when the test has no project', async () => {
    reporter = new AgenticReporter({ outputStream });
    const parentless = { ...mockTest, parent: undefined };

    reporter.onBegin(createConfig(), createSuite([parentless]));
    reporter.onTestEnd(
      parentless as unknown as Parameters<AgenticReporter['onTestEnd']>[0],
      mockResult as unknown as Parameters<AgenticReporter['onTestEnd']>[1]
    );

    const output = await streamToString(outputStream);

    expect(output).toContain('project="chromium"');
  });

  it('ignores an output directory it cannot read', async () => {
    // scanExistingReports bails before readdirSync unless the directory exists,
    // so both halves have to be set up or the catch is never reached.
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockImplementation(() => {
      throw new Error('EACCES');
    });

    expect(() => reporter.onBegin(createConfig(), createSuite([mockTest]))).not.toThrow();

    outputStream.end();
  });

  describe('interactive prompt', () => {
    const promptReporter = (): AgenticReporter =>
      new AgenticReporter({ outputStream, checkPreviousReports: true });

    const withPreviousReports = (): void => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readdirSync).mockReturnValue(['old-details.xml'] as any);
    };

    // The prompt is only reachable when stdin is a terminal, so the tests that
    // exercise the interactive branch have to say so.
    let originalIsTTY: boolean | undefined;

    beforeEach(() => {
      originalIsTTY = process.stdin.isTTY;
      process.stdin.isTTY = true;
    });

    afterEach(() => {
      process.stdin.isTTY = originalIsTTY;
    });

    it('continues when the user answers yes', async () => {
      reporter = promptReporter();
      withPreviousReports();
      mockReadInput('y');

      reporter.onBegin(createConfig(), { allTests: () => [] } as any);

      expect(mockExit).not.toHaveBeenCalled();
      const output = await streamToString(outputStream);
      expect(output).toContain('<agentic-prompt type="decision">');
      expect(output).toContain('old-details.xml');
    });

    it('exits when the user answers no', async () => {
      reporter = promptReporter();
      withPreviousReports();
      mockReadInput('n');

      reporter.onBegin(createConfig(), { allTests: () => [] } as any);

      expect(mockExit).toHaveBeenCalledWith(1);
      const output = await streamToString(outputStream);
      expect(output).toContain('Exiting...');
    });

    it('proceeds when input cannot be read', async () => {
      reporter = promptReporter();
      withPreviousReports();
      vi.mocked(fs.readSync).mockImplementation(() => {
        throw new Error('EBADF');
      });

      reporter.onBegin(createConfig(), { allTests: () => [] } as any);

      expect(mockExit).not.toHaveBeenCalled();
      const output = await streamToString(outputStream);
      expect(output).toContain('Failed to read input');
      expect(output).toContain('Proceeding...');
    });

    // Regression: on a non-TTY stdin `readSync` returns 0 bytes, the buffer stays
    // zero-filled, and the old code read that as an answer of "no" and called
    // process.exit(1) — failing CI runs with a bare "Exiting..." and no reason.
    it('degrades to a warning instead of prompting when stdin is not a terminal', async () => {
      process.stdin.isTTY = false;
      reporter = promptReporter();
      withPreviousReports();

      reporter.onBegin(createConfig(), { allTests: () => [] } as any);

      // Nobody can answer, so it must not block on a prompt or abort the run.
      expect(fs.readSync).not.toHaveBeenCalled();
      expect(mockExit).not.toHaveBeenCalled();

      const output = await streamToString(outputStream);
      expect(output).toContain('<agentic-prompt type="warning">');
      expect(output).toContain('old-details.xml');
      expect(output).not.toContain('<agentic-prompt type="decision">');
    });

    // The `warn` policy must still win over the TTY check: it is an explicit
    // request for the non-interactive path, so it should not depend on one.
    it('honours the warn policy without consulting stdin', async () => {
      process.stdin.isTTY = false;
      reporter = new AgenticReporter({
        outputStream,
        checkPreviousReports: true,
        previousReportsPolicy: 'warn',
      });
      withPreviousReports();

      reporter.onBegin(createConfig(), { allTests: () => [] } as any);

      expect(mockExit).not.toHaveBeenCalled();
      const output = await streamToString(outputStream);
      expect(output).toContain('<agentic-prompt type="warning">');
    });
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
    // Reaching the read at all requires a terminal.
    const originalIsTTY = process.stdin.isTTY;
    process.stdin.isTTY = true;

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

    process.stdin.isTTY = originalIsTTY;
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
    const expectedFileName = `${sanitizeId(mockTest.titlePath().join('_'))}-details.xml`;
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue([expectedFileName] as any);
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
