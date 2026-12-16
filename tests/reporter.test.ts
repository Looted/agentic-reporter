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

// Outside Playwright's runner nothing listens for SIGINT, so the overflow guard
// takes its fallback: finalize and exit. Pinned here so these tests do not
// depend on whether the test runner happens to install a SIGINT handler. The
// SIGINT path is covered in agentOutput.test.ts.
const realListenerCount = process.listenerCount.bind(process);
vi.spyOn(process, 'listenerCount').mockImplementation(((event: string) =>
  event === 'SIGINT' ? 0 : realListenerCount(event)) as never);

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
    expect(fs.promises.writeFile).toHaveBeenCalledWith(
      expectedPath,
      expect.stringContaining('<failure')
    );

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

  it('records failed identities but excludes flaky tests from failedTests', async () => {
    reporter.onBegin(createConfig(), createSuite([mockTest]));

    // A genuine failure on its final attempt.
    reporter.onTestEnd(mockTest as any, mockResult as any);

    // A flaky test: fails, then passes on retry.
    const flakyTest = {
      ...mockTest,
      id: 'flaky-test-id',
      retries: 1,
      titlePath: () => ['', 'chromium', 'example.spec.ts', 'flaky test'],
      results: [
        {
          status: 'failed',
          error: { message: 'Failed on first try' },
          attachments: [],
          stdout: [],
          stderr: [],
          duration: 100,
          retry: 0,
        },
        { status: 'passed', attachments: [], stdout: [], stderr: [], duration: 100, retry: 1 },
      ],
    };
    reporter.onTestEnd(flakyTest as any, { status: 'passed', retry: 1 } as any);

    await reporter.onEnd({ status: 'failed' } as unknown as Parameters<
      AgenticReporter['onEnd']
    >[0]);

    const manifest = lastManifest();
    expect(manifest).toMatchObject({
      failed: 1,
      passed: 0,
      // AC1: one test failed then passed -> flaky count and identity recorded.
      flaky: 1,
      flakyTests: ['flaky-test-id'],
      failedTests: [sanitizeId(mockTest.titlePath().join('_'))],
    });
    expect(manifest?.failedTests).not.toContain('flaky-test-id');
  });

  it('records the identity of a suppressed failure so the manifest still reconciles', () => {
    reporter = new AgenticReporter({
      outputStream,
      maxFailures: 1,
      exitOnExceedingMaxFailures: true,
    });
    reporter.onBegin(createConfig(), createSuite([]));

    // The overflow guard finalizes the manifest and then exits. `process.exit`
    // is mocked, so without throwing here execution would fall through to
    // `emitFailure` and write a detail block a real run never writes. One-shot,
    // so the shared spy keeps its normal behaviour for every other test.
    let manifestAtExit: Record<string, unknown> | undefined;
    mockExit.mockImplementationOnce((() => {
      manifestAtExit = lastManifest();
      throw new Error('__exit__');
    }) as never);

    const alpha = { ...mockTest, id: 'alpha-id' };
    const beta = {
      ...mockTest,
      id: 'beta-id',
      titlePath: () => ['', 'chromium', 'b.spec.ts', 'beta'],
    };

    reporter.onTestEnd(alpha as any, mockResult as any);
    expect(() => reporter.onTestEnd(beta as any, mockResult as any)).toThrow('__exit__');

    const manifest = manifestAtExit;
    expect(manifest).toMatchObject({ failed: 2, suppressed: 1 });

    // The invariant the README documents: every failure on a final attempt
    // yields exactly one identity, whether or not its detail block was written.
    const failedTests = manifest?.failedTests as string[];
    expect(failedTests).toEqual(['alpha-id', 'beta-id']);
    expect(manifest?.failed).toBe(failedTests.length);

    // The second failure was suppressed, so its verbose XML was never written —
    // but its identity survives, which is what lets CI tell which tests were
    // dropped rather than having to guess.
    expect(failedTests).toContain('beta-id');
  });

  // `totalTests` comes from `suite.allTests().length`; the buckets are counted
  // from `onTestEnd`. Nothing in the type system ties the two together, so a
  // change to either can silently break the sum — and a script trending
  // flakiness across runs is exactly the consumer that would notice last.
  //
  // Checked against real Playwright runs before being pinned here: with
  // `retries: 2`, two projects, a `describe.skip` block, a `test.fixme` and a
  // body-level `test.skip`, the buckets summed to `totalTests` exactly. The
  // mechanism is that an intermediate failed attempt is suppressed and a
  // pass-on-retry is reclassified as flaky, so every test lands in exactly one
  // bucket.
  describe('manifest count reconciliation', () => {
    const makeTest = (
      title: string,
      opts: { retries?: number; project?: string } = {}
    ): Record<string, unknown> => ({
      ...mockTest,
      id: `test-${title}`,
      title,
      titlePath: () => ['tests', 'example.spec.ts', title],
      retries: opts.retries ?? 0,
      parent: { project: () => ({ name: opts.project ?? 'chromium' }) },
      results: [],
    });

    const attempt = (status: string, retry: number): Record<string, unknown> => ({
      ...mockResult,
      status,
      retry,
      error: status === 'failed' ? mockResult.error : undefined,
    });

    const buckets = (manifest: Record<string, unknown> | undefined): number =>
      (manifest?.passed as number) +
      (manifest?.failed as number) +
      (manifest?.flaky as number) +
      (manifest?.skipped as number);

    it('reconciles the buckets against totalTests on a completed run', async () => {
      const passes = makeTest('passes');
      const fails = makeTest('fails', { retries: 2 });
      const flaky = makeTest('flaky', { retries: 1 });
      const skipped = makeTest('skipped');

      reporter = new AgenticReporter({ outputStream });
      reporter.onBegin(createConfig(), createSuite([passes, fails, flaky, skipped]));

      reporter.onTestEnd(passes as any, attempt('passed', 0) as any);

      // Three attempts, one failure counted: the first two are below
      // `test.retries` and are suppressed.
      reporter.onTestEnd(fails as any, attempt('failed', 0) as any);
      reporter.onTestEnd(fails as any, attempt('failed', 1) as any);
      reporter.onTestEnd(fails as any, attempt('failed', 2) as any);

      // Fails, then passes on the retry — reclassified as flaky, and the
      // earlier failure is taken back out of `failed`.
      (flaky as { results: unknown[] }).results = [{ ...mockResult, status: 'failed', retry: 0 }];
      reporter.onTestEnd(flaky as any, attempt('failed', 0) as any);
      reporter.onTestEnd(flaky as any, attempt('passed', 1) as any);

      reporter.onTestEnd(skipped as any, attempt('skipped', 0) as any);

      await reporter.onEnd({
        status: 'failed',
      } as unknown as Parameters<AgenticReporter['onEnd']>[0]);

      const manifest = lastManifest();
      expect(manifest).toMatchObject({
        totalTests: 4,
        passed: 1,
        failed: 1,
        flaky: 1,
        skipped: 1,
      });
      expect(buckets(manifest)).toBe(manifest?.totalTests);
    });

    it('counts a retried failure once, not once per attempt', async () => {
      const test = makeTest('flaky', { retries: 1 });

      reporter = new AgenticReporter({ outputStream });
      reporter.onBegin(createConfig(), createSuite([test]));

      reporter.onTestEnd(test as any, attempt('failed', 0) as any);
      reporter.onTestEnd(test as any, attempt('passed', 1) as any);

      await reporter.onEnd({
        status: 'passed',
      } as unknown as Parameters<AgenticReporter['onEnd']>[0]);

      const manifest = lastManifest();
      // The failure on attempt 0 must not survive into `failed` alongside the
      // flaky classification, or the run would report two outcomes for one test.
      expect(manifest).toMatchObject({ totalTests: 1, passed: 0, failed: 0, flaky: 1 });
      expect(buckets(manifest)).toBe(manifest?.totalTests);
    });

    // The reclassification is a safety net: a failure that was already counted
    // has to come back out of `failed` when the test later passes, or the run
    // reports two outcomes for one test. Playwright does not normally produce
    // this — a counted failure has exhausted its retries — so the scenario is
    // built rather than observed, with `retries: 0` and a pass on retry 1.
    it('takes a counted failure back out when the test later passes', async () => {
      const test = makeTest('rescued', { retries: 0 });

      reporter = new AgenticReporter({ outputStream });
      reporter.onBegin(createConfig(), createSuite([test]));

      reporter.onTestEnd(test as any, attempt('failed', 0) as any);
      reporter.onTestEnd(test as any, attempt('passed', 1) as any);

      await reporter.onEnd({
        status: 'passed',
      } as unknown as Parameters<AgenticReporter['onEnd']>[0]);

      const manifest = lastManifest();
      expect(manifest).toMatchObject({ totalTests: 1, passed: 0, failed: 0, flaky: 1 });
      // `failedTests` is kept in sync with `failed`, so it must empty out too.
      expect(manifest?.failedTests).toEqual([]);
      expect(buckets(manifest)).toBe(manifest?.totalTests);
    });

    it('scales both sides together when several projects run', async () => {
      // `suite.allTests()` yields one TestCase per (test, project) pair, so
      // `totalTests` grows with the project count. The buckets are counted per
      // result and have to grow the same way, or the sum drifts by a whole
      // project's worth.
      const tests = [
        makeTest('a', { project: 'alpha' }),
        makeTest('b', { project: 'alpha' }),
        makeTest('a', { project: 'beta' }),
        makeTest('b', { project: 'beta' }),
      ];

      reporter = new AgenticReporter({ outputStream });
      reporter.onBegin(createConfig(), createSuite(tests));

      for (const test of tests) {
        reporter.onTestEnd(test as any, attempt('passed', 0) as any);
      }

      await reporter.onEnd({
        status: 'passed',
      } as unknown as Parameters<AgenticReporter['onEnd']>[0]);

      const manifest = lastManifest();
      expect(manifest).toMatchObject({ totalTests: 4, passed: 4, failed: 0, flaky: 0, skipped: 0 });
      expect(buckets(manifest)).toBe(manifest?.totalTests);
    });
  });

  it('writes the manifest to a custom relative path', () => {
    reporter = new AgenticReporter({
      outputStream,
      enableDetailedReport: true,
      manifestPath: 'lanes/lane-1.json',
    });

    reporter.onBegin(createConfig(), createSuite([mockTest]));

    expect(fs.writeFileSync).toHaveBeenCalledWith(
      path.join('test-results-mock', 'lanes/lane-1.json'),
      expect.any(String)
    );
  });

  it('substitutes the active project into manifestPath', () => {
    reporter = new AgenticReporter({
      outputStream,
      enableDetailedReport: true,
      manifestPath: 'agentic-run-manifest.{project}.json',
    });

    reporter.onBegin(createConfig(), createSuite([mockTest]));

    expect(fs.writeFileSync).toHaveBeenCalledWith(
      path.join('test-results-mock', 'agentic-run-manifest.chromium.json'),
      expect.any(String)
    );
  });

  it('writes the manifest to an absolute manifestPath', () => {
    reporter = new AgenticReporter({
      outputStream,
      enableDetailedReport: true,
      manifestPath: '/tmp/lanes/a.json',
    });

    reporter.onBegin(createConfig(), createSuite([mockTest]));

    expect(fs.writeFileSync).toHaveBeenCalledWith('/tmp/lanes/a.json', expect.any(String));
  });

  it('prefers the active project from the suite over the config', () => {
    // `config.projects` lists every project defined in playwright.config.ts,
    // even when `--project=firefox` selected only one of them.
    reporter.onBegin(
      {
        workers: 1,
        projects: [{ name: 'chromium' }, { name: 'firefox' }],
        outputDir: 'test-results-mock',
      } as unknown as Parameters<AgenticReporter['onBegin']>[0],
      {
        allTests: () => [],
        suites: [{ project: () => ({ name: 'firefox' }) }],
      } as unknown as Parameters<AgenticReporter['onBegin']>[1]
    );

    expect(lastManifest()?.project).toBe('firefox');
  });

  it('reads stale-artifact warnings from the configured manifest path', () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue(['old-details.xml'] as any);
    reporter = new AgenticReporter({
      outputStream,
      enableDetailedReport: true,
      manifestPath: 'lane.json',
    });

    reporter.onBegin(createConfig(), createSuite([mockTest]));

    expect(fs.readFileSync).toHaveBeenCalledWith(
      path.join('test-results-mock', 'lane.json'),
      'utf-8'
    );
  });

  it('finalizes the manifest when maxFailures is exceeded', () => {
    reporter = new AgenticReporter({
      outputStream,
      enableDetailedReport: true,
      maxFailures: 1,
      exitOnExceedingMaxFailures: true,
    });

    const otherTest = {
      ...mockTest,
      title: 'second failure',
      titlePath: () => ['tests', 'other.spec.ts', 'second failure'],
    };

    reporter.onBegin(createConfig(), createSuite([mockTest, otherTest]));
    reporter.onTestEnd(mockTest as any, mockResult as any);
    reporter.onTestEnd(otherTest as any, mockResult as any);

    expect(mockExit).toHaveBeenCalledWith(1);

    const manifest = lastManifest();
    expect(manifest).toMatchObject({
      status: 'failed',
      failed: 2,
      suppressed: 1,
    });
    // `failed` and `failedTests.length` must agree even on the overflow path.
    expect(manifest?.failedTests).toHaveLength(2);
  });

  // The manifest is the durable record a CI script trends against, so two
  // things about it are easy to get quietly wrong: which projects it claims to
  // cover, and whether every test in `totalTests` has an outcome.
  describe('manifest scope and accounting', () => {
    /** A suite whose top-level suites are one per project, as Playwright builds it. */
    function createProjectSuite(
      tests: unknown[],
      projectNames: string[]
    ): Parameters<AgenticReporter['onBegin']>[1] {
      return {
        allTests: () => tests,
        suites: projectNames.map((name) => ({
          project: () => ({ name }),
          suites: [],
        })),
      } as unknown as Parameters<AgenticReporter['onBegin']>[1];
    }

    const inProject = (name: string, id: string): Record<string, unknown> => ({
      ...mockTest,
      id,
      parent: { project: () => ({ name }) },
    });

    it('lists every active project, not just the first', () => {
      reporter = new AgenticReporter({ outputStream });
      reporter.onBegin(
        createConfig(),
        createProjectSuite([inProject('alpha', 'a'), inProject('beta', 'b')], ['alpha', 'beta'])
      );

      const manifest = lastManifest();
      // `project` is kept for consumers written against the single-project
      // manifest; `projects` is the field that says what actually ran.
      expect(manifest).toMatchObject({
        project: 'alpha',
        projects: ['alpha', 'beta'],
      });
    });

    it('lists only the project a filtered run selected', () => {
      // `--project=alpha` leaves `config.projects` holding every project defined
      // in playwright.config.ts, so the suite is the only place the selection is
      // visible. Reading the config instead would list both and overstate the
      // run's scope.
      const config = {
        ...createConfig(),
        projects: [{ name: 'alpha' }, { name: 'beta' }],
      } as Parameters<AgenticReporter['onBegin']>[0];

      reporter = new AgenticReporter({ outputStream });
      reporter.onBegin(config, createProjectSuite([inProject('alpha', 'a')], ['alpha']));

      expect(lastManifest()).toMatchObject({ project: 'alpha', projects: ['alpha'] });
    });

    it('reports notRun as zero once every test has an outcome', async () => {
      // Distinct title paths: `failureId` is derived from one, and two tests
      // sharing it would collide in the flaky reclassification.
      const named = (id: string): Record<string, unknown> => ({
        ...mockTest,
        id,
        titlePath: () => ['tests', 'example.spec.ts', id],
      });

      const passes = named('pass');
      const fails = named('fail');
      const flaky = {
        ...named('flaky'),
        retries: 1,
        results: [
          { ...mockResult, status: 'failed', retry: 0 },
          { ...mockResult, status: 'passed', retry: 1 },
        ],
      };
      const skips = named('skip');

      reporter = new AgenticReporter({ outputStream });
      reporter.onBegin(createConfig(), createSuite([passes, fails, flaky, skips]));

      reporter.onTestEnd(passes as any, { ...mockResult, status: 'passed' } as any);
      reporter.onTestEnd(fails as any, mockResult as any);
      // Fails, then passes on the retry. The first attempt is below
      // `test.retries`, so it is suppressed and only the flaky bucket moves.
      reporter.onTestEnd(flaky as any, mockResult as any);
      reporter.onTestEnd(flaky as any, { ...mockResult, status: 'passed', retry: 1 } as any);
      reporter.onTestEnd(skips as any, { ...mockResult, status: 'skipped' } as any);

      await reporter.onEnd({
        status: 'failed',
      } as unknown as Parameters<AgenticReporter['onEnd']>[0]);

      // All four buckets are populated on purpose: `notRun` sums them, and a
      // bucket left at zero can be dropped from that sum without any test
      // noticing.
      expect(lastManifest()).toMatchObject({
        totalTests: 4,
        passed: 1,
        failed: 1,
        flaky: 1,
        skipped: 1,
        notRun: 0,
      });
    });

    it('uses the configured project when the suite carries none', () => {
      // The suite is the normal source of the project name; `config.projects`
      // is the fallback. Asserting a name other than the default is what
      // distinguishes "read the config" from "hardcode chromium".
      const config = {
        ...createConfig(),
        projects: [{ name: 'firefox' }],
      } as Parameters<AgenticReporter['onBegin']>[0];

      reporter = new AgenticReporter({ outputStream });
      reporter.onBegin(config, createSuite([]));

      expect(lastManifest()).toMatchObject({ project: 'firefox', projects: ['firefox'] });
    });

    it('falls back to an empty project name when none is available', () => {
      // Degenerate, but the reporter is built from user config and the fallback
      // exists precisely for a missing name. An undefined project would silently
      // drop out of the manifest — and throw on `{project}` substitution in
      // `manifestPath`.
      const cases: Array<Record<string, unknown>[]> = [[], [{}]];

      for (const projects of cases) {
        reporter = new AgenticReporter({ outputStream });
        reporter.onBegin(
          { ...createConfig(), projects } as Parameters<AgenticReporter['onBegin']>[0],
          createSuite([])
        );

        // An unnamed project is not called "chromium"; naming one that does
        // not exist would make `--project=chromium` in a reproduce command fail.
        expect(lastManifest()).toMatchObject({ project: '', projects: [''] });
      }
    });

    it('counts the tests a cut-short run never reached', () => {
      // The overflow guard exits the process, so the tests behind it never get
      // an `onTestEnd`. They are in `totalTests` and in no bucket, which makes a
      // pass rate computed from the manifest silently wrong — `1/3` here reads
      // as "a third passed" when the truth is "one passed, two failed, one
      // never ran".
      const passed = { ...mockTest, id: 'p', titlePath: () => ['a.spec.ts', 'p'] };
      const failed = { ...mockTest, id: 'f', titlePath: () => ['a.spec.ts', 'f'] };
      const overflow = { ...mockTest, id: 'o', titlePath: () => ['a.spec.ts', 'o'] };
      const unreached = { ...mockTest, id: 'u', titlePath: () => ['a.spec.ts', 'u'] };

      reporter = new AgenticReporter({
        outputStream,
        maxFailures: 1,
        exitOnExceedingMaxFailures: true,
      });
      reporter.onBegin(createConfig(), createSuite([passed, failed, overflow, unreached]));

      // Captured at the exit rather than afterwards, so the assertion is about
      // the manifest the reporter actually left behind mid-run.
      let manifestAtExit: Record<string, unknown> | undefined;
      mockExit.mockImplementationOnce((() => {
        manifestAtExit = lastManifest();
        return undefined as never;
      }) as never);

      reporter.onTestEnd(passed as any, { ...mockResult, status: 'passed' } as any);
      reporter.onTestEnd(failed as any, mockResult as any);
      reporter.onTestEnd(overflow as any, mockResult as any);

      expect(mockExit).toHaveBeenCalledWith(1);
      expect(manifestAtExit).toMatchObject({
        totalTests: 4,
        passed: 1,
        failed: 2,
        suppressed: 1,
        notRun: 1,
      });
      // The invariant a consumer can rely on, on any run including a truncated one.
      const m = manifestAtExit!;
      expect(
        (m.passed as number) +
          (m.failed as number) +
          (m.flaky as number) +
          (m.skipped as number) +
          (m.notRun as number)
      ).toBe(m.totalTests);
    });

    it('leaves the manifest unfinalized on overflow when exitOnExceedingMaxFailures is false', async () => {
      // The overflow guard used to end the run, so finalizing the manifest there
      // was the only thing that could be done. Making the exit optional splits
      // that in two: with the exit suppressed the run carries on, and the
      // manifest has to stay open until `onEnd` can report the real totals.
      // Finalizing at the guard would freeze it at the first overflow and hide
      // every failure after it.
      const passed = { ...mockTest, id: 'p', titlePath: () => ['a.spec.ts', 'p'] };
      const failed = { ...mockTest, id: 'f', titlePath: () => ['a.spec.ts', 'f'] };
      const overflow1 = { ...mockTest, id: 'o1', titlePath: () => ['a.spec.ts', 'o1'] };
      const overflow2 = { ...mockTest, id: 'o2', titlePath: () => ['a.spec.ts', 'o2'] };
      const unreached = { ...mockTest, id: 'u', titlePath: () => ['a.spec.ts', 'u'] };

      reporter = new AgenticReporter({
        outputStream,
        maxFailures: 1,
        exitOnExceedingMaxFailures: false,
      });
      reporter.onBegin(
        createConfig(),
        createSuite([passed, failed, overflow1, overflow2, unreached])
      );

      // The `onBegin` snapshot: everything zero, status still running.
      expect(lastManifest()).toMatchObject({ status: 'running', passed: 0, failed: 0 });

      reporter.onTestEnd(passed as any, { ...mockResult, status: 'passed' } as any);
      reporter.onTestEnd(failed as any, mockResult as any);
      reporter.onTestEnd(overflow1 as any, mockResult as any);
      reporter.onTestEnd(overflow2 as any, mockResult as any);

      // The run was not cut short, so nothing has been finalized yet.
      expect(mockExit).not.toHaveBeenCalled();
      expect(lastManifest()).toMatchObject({ status: 'running', passed: 0, failed: 0 });

      await reporter.onEnd({ status: 'failed' } as any);

      // `onEnd` is what finalizes, and it reports the run as it actually went:
      // both past-limit failures counted, the second one still suppressed.
      expect(lastManifest()).toMatchObject({
        status: 'failed',
        totalTests: 5,
        passed: 1,
        failed: 3,
        suppressed: 2,
        notRun: 1,
      });

      const m = lastManifest()!;
      expect(
        (m.passed as number) +
          (m.failed as number) +
          (m.flaky as number) +
          (m.skipped as number) +
          (m.notRun as number)
      ).toBe(m.totalTests);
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

    await new Promise((resolve) => setTimeout(resolve, 0));
    const output = await streamToString(outputStream);
    const expectedFileName = `${sanitizeId(mockTest.titlePath().join('_'))}-details.xml`;
    const expectedPath = path.join('test-results-mock', expectedFileName);

    expect(output).toContain(`<details_file>${expectedPath}</details_file>`);
    // Named once, in the tag; the markdown no longer repeats it.
    expect(output).not.toContain('**Full Details:**');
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

  it('exits when max failures are exceeded outside Playwright\'s runner', () => {
    reporter = new AgenticReporter({
      outputStream,
      maxFailures: 1,
      exitOnExceedingMaxFailures: true,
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

  it('keeps running but suppresses details when exitOnExceedingMaxFailures is false', async () => {
    reporter = new AgenticReporter({
      outputStream,
      maxFailures: 1,
      exitOnExceedingMaxFailures: false,
    });
    const config = { workers: 1, projects: [] } as any;

    reporter.onBegin(config, { allTests: () => [] } as any);

    // Within the limit, then two past it.
    reporter.onTestEnd(mockTest as any, mockResult as any);
    reporter.onTestEnd(mockTest as any, mockResult as any);
    reporter.onTestEnd(mockTest as any, mockResult as any);

    expect(mockExit).not.toHaveBeenCalled();

    await reporter.onEnd({ status: 'failed' } as any);

    // Only the failure inside the limit produced a detail block. The write is
    // queued behind an async mkdir, so it lands once onEnd drains pending ops.
    expect(fs.promises.writeFile).toHaveBeenCalledTimes(1);

    const output = await streamToString(outputStream);

    // Announced once, in the footer, rather than once per suppressed failure.
    expect(output.match(/Max failure limit \(1\) exceeded/g)).toHaveLength(1);
    expect(output).not.toContain('[AgenticReporter] Max failures');
    // Both past-limit failures are still accounted for.
    expect(output).toContain('<overflow_warning suppressed="2">');
    // The run was not aborted, so the warning must not claim it was.
    expect(output).not.toContain('Execution aborted');
    expect(output).toContain('Further failure details were suppressed');
  });

  it('checks custom hint patterns before the built-in ones', async () => {
    reporter = new AgenticReporter({
      outputStream,
      hintPatterns: [
        { pattern: /Test failed/i, hint: 'Custom hint for this suite.', type: 'unknown' },
      ],
    });
    const config = { workers: 1, projects: [] } as any;

    reporter.onBegin(config, { allTests: () => [] } as any);
    reporter.onTestEnd(mockTest as any, mockResult as any);

    const output = await streamToString(outputStream);
    expect(output).toContain('Custom hint for this suite.');
  });

  it('deletes an existing failure report when the test passes', async () => {
    reporter = new AgenticReporter({ outputStream, enableDetailedReport: true });
    const config = {
      workers: 1,
      projects: [{ name: 'chromium' }],
      outputDir: 'test-results-mock',
    } as any;

    const expectedFileName = `${sanitizeId(mockTest.titlePath().join('_'))}-details.xml`;
    const expectedPath = path.join('test-results-mock', expectedFileName);

    // scanExistingReports reads the directory synchronously during onBegin.
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockReturnValue([expectedFileName] as any);

    await reporter.onBegin(config, { allTests: () => [] } as any);

    // Passing test
    const passedResult = { ...mockResult, status: 'passed' };
    reporter.onTestEnd(mockTest as any, passedResult as any);

    await reporter.onEnd({ status: 'passed' } as any);

    expect(fs.promises.unlink).toHaveBeenCalledWith(expectedPath);
    expect(fs.promises.unlink).toHaveBeenCalledTimes(1);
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

    await reporter.onEnd({ status: 'passed' } as unknown as Parameters<
      AgenticReporter['onEnd']
    >[0]);

    expect(fs.promises.unlink).not.toHaveBeenCalled();
  });

  it('reports flaky tests in a compact flaky_test block, with details on disk', async () => {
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
        {
          status: 'failed',
          error: { message: 'Failed on first try' },
          attachments: [],
          stdout: [],
          stderr: [],
          duration: 100,
          retry: 0,
        },
        { status: 'passed', attachments: [], stdout: [], stderr: [], duration: 100, retry: 1 },
      ],
    };

    const passedResult = { status: 'passed', retry: 1 };
    reporter.onTestEnd(flakyTest as any, passedResult as any);

    await new Promise((resolve) => setTimeout(resolve, 0));
    const output = await streamToString(outputStream);

    expect(output).toContain('<error_summary>Failed on first try</error_summary>');
    // Distinct from a real failure, and without the markdown context: a flaky
    // test needs no fix now, and a full block reads exactly like one that does.
    expect(output).toContain('<flaky_test id=');
    expect(output).not.toContain('<failure id=');
    expect(output).not.toContain('context_markdown');
    expect(output).toContain('<details_file>');
    // The details file keeps the full block.
    await reporter.onEnd({ status: 'passed' } as any);
    const written = vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string;
    expect(written).toContain('<failure id=');
    expect(written).toContain('context_markdown');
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

    await new Promise((resolve) => setTimeout(resolve, 0));
    const output = await streamToString(outputStream);

    expect(output).toContain(
      '<reproduce_command>custom run tests/example.spec.ts:10 --p=chromium</reproduce_command>'
    );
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

    await new Promise((resolve) => setTimeout(resolve, 0));
    const output = await streamToString(outputStream);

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
      expect(output).toContain(
        '<agentic_progress passed="0" failed="0" skipped="0" flaky="0" total="3" elapsed="5000ms" />'
      );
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
    await reporter.onEnd({ status: 'failed' } as unknown as Parameters<
      AgenticReporter['onEnd']
    >[0]);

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
    await reporter.onEnd({ status: 'passed' } as unknown as Parameters<
      AgenticReporter['onEnd']
    >[0]);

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
    await reporter.onEnd({ status: 'failed' } as unknown as Parameters<
      AgenticReporter['onEnd']
    >[0]);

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

    // The type is only spelled out when it differs from the name.
    expect(output).toContain('- trace (exists): `trace.zip`');
    expect(output).toContain('- attachment (screenshot, missing): `screenshot.png`');
    expect(output).toContain('- error-context (missing): `error-context.md`');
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

    expect(output).toContain('- video (exists): `video.webm`');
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

    // Project and test id live in the attributes only; the title path is
    // printed once, in the markdown.
    expect(output).toContain('project="chromium"');
    expect(output).toContain('test_id="project-file-test-id"');
    expect(output).not.toContain('<project>');
    expect(output).not.toContain('<test_id>');
    expect(output).toContain('**Test:** root › suite › should fail');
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

    const phaseOf = async (steps: unknown[], error: Record<string, string>): Promise<string> => {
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
    ])('maps a %s step titled %j to %s', async (category, title, phase, summary) => {
      const message = 'Error: boom';
      const result = await phaseOf([step(category, title, { message })], { message });
      expect(result).toBe(`${phase}|${summary}`);
    });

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
      expect(await phaseOf([], { message: 'Error: boom' })).toBe('unknown|unknown failure source');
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

      // Per run, not per failure: it lives in the header.
      expect(output).toContain('server="http://localhost:3000"');
      expect(output).not.toContain('<working_server>');
    });

    it('falls back to the first project baseURL', async () => {
      const output = await failOnce({
        ...createConfig(),
        projects: [{ name: 'chromium', use: { baseURL: 'http://localhost:4000' } }],
      });

      expect(output).toContain('server="http://localhost:4000"');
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
    await reporter.onEnd({ status: 'failed' } as unknown as Parameters<
      AgenticReporter['onEnd']
    >[0]);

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
    await reporter.onEnd({ status: 'passed' } as unknown as Parameters<
      AgenticReporter['onEnd']
    >[0]);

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

    expect(output).toContain('project="firefox"');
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
    suites: [],
  } as unknown as Parameters<AgenticReporter['onBegin']>[1];
}

/** Reads the most recent run-manifest write made to the default mocked outputDir. */
function lastManifest(): Record<string, unknown> | undefined {
  const manifestPath = path.join('test-results-mock', 'agentic-run-manifest.json');
  const writes = vi
    .mocked(fs.writeFileSync)
    .mock.calls.filter(([filePath]) => filePath === manifestPath)
    .map(([, content]) => JSON.parse(String(content)) as Record<string, unknown>);
  return writes.at(-1);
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
