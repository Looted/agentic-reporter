import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import AgenticReporter from '../src/reporter';
import * as fs from 'fs';
import * as path from 'path';
import { PassThrough } from 'stream';

vi.mock('fs', async () => {
  const actual = await vi.importActual('fs');
  return {
    ...actual,
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    readFileSync: vi.fn(),
    readdirSync: vi.fn(),
    existsSync: vi.fn(),
    promises: {
      unlink: vi.fn().mockResolvedValue(undefined),
      mkdir: vi.fn().mockResolvedValue(undefined),
      writeFile: vi.fn().mockResolvedValue(undefined),
    },
  };
});

const ROOT = path.resolve('/repo');
const SPEC = path.join(ROOT, 'tests', 'a.spec.ts');
const ESC = '\u001b';

type Test = Parameters<AgenticReporter['onTestEnd']>[0];
type Result = Parameters<AgenticReporter['onTestEnd']>[1];
type Config = Parameters<AgenticReporter['onBegin']>[0];

function streamToString(stream: PassThrough): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    stream.on('data', (chunk) => (data += chunk.toString()));
    stream.end();
    stream.on('finish', () => resolve(data));
  });
}

function makeTest(overrides: Record<string, unknown> = {}): Test {
  return {
    id: 'test-id',
    title: 'equality',
    titlePath: () => ['', '', 'tests/a.spec.ts', 'equality'],
    location: { file: SPEC, line: 2, column: 1 },
    parent: { project: () => ({ name: 'chromium' }) },
    retries: 0,
    ...overrides,
  } as unknown as Test;
}

function makeResult(overrides: Record<string, unknown> = {}): Result {
  return {
    status: 'failed',
    duration: 7,
    retry: 0,
    error: {
      message: `Error: ${ESC}[2mexpect(${ESC}[22mreceived).toBe(expected)\n\nExpected: 2\nReceived: 1`,
      stack: `Error: expect(received).toBe(expected)\n\nExpected: 2\n    at ${SPEC}:2:45\n    at outer (${SPEC}:9:3)`,
      location: { file: SPEC, line: 2, column: 45 },
      snippet: `${ESC}[31m> 2 | expect(1).toBe(2);${ESC}[39m`,
    },
    stdout: [],
    stderr: [],
    attachments: [],
    steps: [],
    ...overrides,
  } as unknown as Result;
}

describe('agent-facing reporter output', () => {
  let outputStream: PassThrough;
  let reporter: AgenticReporter;

  const config = (overrides: Record<string, unknown> = {}): Config =>
    ({
      workers: 1,
      configFile: path.join(ROOT, 'playwright.config.ts'),
      rootDir: path.join(ROOT, 'tests'),
      outputDir: path.join(ROOT, 'test-results'),
      projects: [{ name: 'chromium' }],
      ...overrides,
    }) as unknown as Config;

  const suite = (tests: Test[] = []) =>
    ({ allTests: () => tests, suites: [] }) as unknown as Parameters<AgenticReporter['onBegin']>[1];

  const run = async (
    result: Result,
    test: Test = makeTest(),
    options: ConstructorParameters<typeof AgenticReporter>[0] = {}
  ): Promise<string> => {
    reporter = new AgenticReporter({ outputStream, progressInterval: false, ...options });
    reporter.onBegin(config(), suite([test]));
    reporter.onTestEnd(test, result);
    await reporter.onEnd({ status: 'failed' } as Parameters<AgenticReporter['onEnd']>[0]);
    return streamToString(outputStream);
  };

  beforeEach(() => {
    outputStream = new PassThrough();
    vi.mocked(fs.existsSync).mockReturnValue(false);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('strips ANSI, prints the code frame and keeps only frames the frame does not show', async () => {
    const output = await run(makeResult());

    expect(output).not.toContain(ESC);
    expect(output).toContain('**Location:** `tests/a.spec.ts:2:45`');
    expect(output).toContain('> 2 | expect(1).toBe(2);');
    // The message is not repeated in the stack, and the frame at the error
    // location is covered by the code frame.
    expect(output).toContain('**Stack:**\n```text\n    at outer (tests/a.spec.ts:9:3)\n```');
    expect(output).not.toContain(`${SPEC}:2:45`);
  });

  it('uses paths relative to the config directory', async () => {
    const output = await run(makeResult());

    expect(output).toContain('file="tests/a.spec.ts"');
    expect(output).toContain(
      '<reproduce_command>npx playwright test tests/a.spec.ts:2 --project=chromium</reproduce_command>'
    );
    expect(output).toContain(`<details_file>${path.join('test-results', '')}`);
    expect(output).not.toContain(ROOT + path.sep);
  });

  it('leaves paths outside the config directory absolute', async () => {
    const outside = path.resolve('/elsewhere/b.spec.ts');
    const output = await run(
      makeResult({ attachments: [{ name: 'trace', path: outside }] }),
      makeTest({ location: { file: outside, line: 4, column: 1 } })
    );

    expect(output).toContain(`file="${outside}"`);
    expect(output).toContain(`\`${outside}\``);
  });

  it('falls back to the working directory when there is no config file', async () => {
    reporter = new AgenticReporter({ outputStream, progressInterval: false });
    reporter.onBegin(config({ configFile: undefined }), suite());
    const cwdSpec = path.join(process.cwd(), 'tests', 'c.spec.ts');
    reporter.onTestEnd(
      makeTest({ location: { file: cwdSpec, line: 1, column: 1 } }),
      makeResult({ error: { message: 'boom' } })
    );
    const output = await streamToString(outputStream);

    expect(output).toContain(`file="${path.join('tests', 'c.spec.ts')}"`);
  });

  it('drops empty title segments', async () => {
    const output = await run(makeResult());
    expect(output).toContain('**Test:** tests/a.spec.ts › equality');
  });

  it('reports every soft assertion with its own location and code frame', async () => {
    const first = makeResult().error!;
    const second = {
      message: 'Expected: "b"\nReceived: "a"',
      location: { file: SPEC, line: 3, column: 69 },
      snippet: '> 3 | expect.soft("a").toBe("b")',
    };
    const output = await run(makeResult({ errors: [first, second] }));

    expect(output).toContain('**Further errors (1):**');
    expect(output).toContain(
      'tests/a.spec.ts:3:69\nExpected: "b"\nReceived: "a"\n\n> 3 | expect.soft("a").toBe("b")'
    );
  });

  it('does not repeat the primary error when result.errors holds a copy of it', async () => {
    const primary = makeResult().error!;
    const output = await run(makeResult({ errors: [{ ...primary }] }));
    expect(output).not.toContain('Further errors');
  });

  it('keeps two identical soft failures as two', async () => {
    const repeated = { message: 'Expected: 1', location: { file: SPEC, line: 5, column: 3 } };
    const output = await run(makeResult({ error: repeated, errors: [repeated, { ...repeated }] }));
    expect(output).toContain('**Further errors (1):**');
  });

  it('caps a long further error and handles one with neither location nor message', async () => {
    const output = await run(
      makeResult({
        errors: [makeResult().error, { message: 'x'.repeat(1200) }, { value: 'thrown string' }, {}],
      })
    );

    expect(output).toContain('**Further errors (3):**');
    expect(output).toContain(`${'x'.repeat(1000)}[...truncated]`);
    expect(output).toContain('thrown string');
    expect(output).toContain('Unknown error');
  });

  it('falls back to result.errors when result.error is missing, and to a thrown value', async () => {
    const output = await run(
      makeResult({ error: undefined, errors: [{ value: 'a string was thrown' }] })
    );
    expect(output).toContain('<error_summary>a string was thrown</error_summary>');
  });

  it('prints the cause chain, three levels at most', async () => {
    const cause = {
      message: 'level 1',
      cause: { value: 'level 2', cause: { cause: { message: 'level 4' } } },
    };
    const output = await run(makeResult({ error: { message: 'wrapper', cause } }));

    expect(output).toContain('**Caused by:**\n```text\nlevel 1\nlevel 2\nUnknown error\n```');
    expect(output).not.toContain('level 4');
  });

  it('prints tags when the test has some', async () => {
    const output = await run(makeResult(), makeTest({ tags: ['@slow'] }));
    expect(output).toContain('tags="@slow"');
  });

  it('quotes a project name the shell would split', async () => {
    const output = await run(
      makeResult(),
      makeTest({ parent: { project: () => ({ name: 'Mobile Safari' }) } })
    );
    expect(output).toContain('--project=&quot;Mobile Safari&quot;');
  });

  it('leaves out --project for an unnamed project', async () => {
    reporter = new AgenticReporter({ outputStream, progressInterval: false });
    reporter.onBegin(config({ projects: [{ name: '' }] }), suite());
    reporter.onTestEnd(makeTest({ parent: { project: () => ({ name: '' }) } }), makeResult());
    const output = await streamToString(outputStream);

    expect(output).toContain('<suite_info total="0" workers="1" />');
    expect(output).toContain(
      '<reproduce_command>npx playwright test tests/a.spec.ts:2</reproduce_command>'
    );
    expect(output).not.toContain(' project="');
  });

  it('handles a primary error with neither message nor value', async () => {
    const output = await run(makeResult({ error: {}, errors: [{}] }));
    expect(output).toContain('<error_summary>Unknown error</error_summary>');
    expect(output).not.toContain('Further errors');
  });

  it('handles a result with no error at all', async () => {
    const output = await run(makeResult({ error: undefined, errors: [] }));
    expect(output).toContain('<error_summary>Unknown error</error_summary>');
  });

  describe('failed step', () => {
    const message = 'locator.click: Timeout 1000ms exceeded.';

    const withSteps = (steps: unknown[]) => makeResult({ error: { message }, steps });

    it('names the wrapping test.step and the action with its subtitle', async () => {
      const wrapper: Record<string, unknown> = {
        category: 'test.step',
        title: 'submit form',
        error: { message },
      };
      const action = {
        category: 'pw:api',
        title: 'Click',
        subtitle: "getByRole('button')",
        error: { message },
        parent: wrapper,
        steps: [],
      };
      wrapper.steps = [action];
      const output = await run(withSteps([wrapper]));

      expect(output).toContain(
        '<failed_step>submit form › Click getByRole(&apos;button&apos;)</failed_step>'
      );
    });

    it('uses params.locator when there is no subtitle (Playwright 1.64 without subtitle)', async () => {
      const action = {
        category: 'pw:api',
        title: 'Click',
        params: { locator: '#save' },
        error: { message },
        steps: [],
      };
      const output = await run(withSteps([action]));
      expect(output).toContain('<failed_step>Click #save</failed_step>');
    });

    it('uses the title alone on older Playwright', async () => {
      const action = {
        category: 'pw:api',
        title: 'locator.click(#save)',
        params: { locator: 42 },
        error: { message },
        steps: [],
      };
      const output = await run(withSteps([action]));
      expect(output).toContain('<failed_step>locator.click(#save)</failed_step>');
    });

    it('ignores untitled and non-step ancestors', async () => {
      const hook: Record<string, unknown> = {
        category: 'hook',
        title: 'beforeEach hook',
        error: { message },
        // A step with no title at all, above the hook.
        parent: { category: 'test.step', error: { message } },
      };
      const blank: Record<string, unknown> = {
        category: 'test.step',
        title: '  ',
        error: { message },
        parent: hook,
      };
      const action = {
        category: 'pw:api',
        title: 'Fill',
        error: { message },
        parent: blank,
        steps: [],
      };
      blank.steps = [action];
      hook.steps = [blank];
      const output = await run(withSteps([hook]));
      expect(output).toContain('<failed_step>Fill</failed_step>');
    });

    it('leaves out a bare expect step, which only restates the error', async () => {
      const step = { category: 'expect', title: 'Expect "toBe"', error: { message }, steps: [] };
      const output = await run(withSteps([step]));
      expect(output).not.toContain('<failed_step>');
    });

    it('keeps an expect step inside a test.step', async () => {
      const wrapper: Record<string, unknown> = {
        category: 'test.step',
        title: 'checkout',
        error: { message },
      };
      const step = {
        category: 'expect',
        title: 'Expect "toBe"',
        error: { message },
        parent: wrapper,
        steps: [],
      };
      wrapper.steps = [step];
      const output = await run(withSteps([wrapper]));
      expect(output).toContain('<failed_step>checkout › Expect &quot;toBe&quot;</failed_step>');
    });

    it('omits the tag when the step has no title at all', async () => {
      const step = { category: 'pw:api', error: { message }, steps: [] };
      const output = await run(withSteps([step]));
      expect(output).not.toContain('<failed_step>');
    });
  });

  describe('page snapshot', () => {
    const errorContext = (yaml: string) =>
      `# Instructions\n\n# Error details\n\n\`\`\`\nError\n\`\`\`\n\n\`\`\`yaml\n${yaml}\n\`\`\`\n\n# Test source\n`;

    it('inlines the ARIA snapshot from error-context.md', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(errorContext('- button "Save" [ref=e2]'));
      const output = await run(
        makeResult({
          attachments: [
            { name: 'error-context', path: path.join(ROOT, 'test-results', 'error-context.md') },
          ],
        })
      );

      expect(output).toContain('**Page Snapshot (ARIA):**\n```yaml\n- button "Save" [ref=e2]\n```');
    });

    it('reads it from the attachment body on versions that inline it', async () => {
      const output = await run(
        makeResult({
          attachments: [{ name: 'error-context', body: Buffer.from(errorContext('- text: hi')) }],
        })
      );
      expect(output).toContain('- text: hi');
    });

    it('truncates it on stdout and keeps it whole in the details file', async () => {
      const long = Array.from({ length: 50 }, (_, i) => `- listitem: item ${i}`).join('\n');
      vi.mocked(fs.readFileSync).mockReturnValue(errorContext(long));
      const output = await run(
        makeResult({ attachments: [{ name: 'error-context', path: 'error-context.md' }] }),
        makeTest(),
        { maxSnapshotChars: 100 }
      );

      expect(output).toContain('# [...truncated, full snapshot in the details file]');
      expect(output).not.toContain('item 49');
      const details = vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string;
      expect(details).toContain('item 49');
    });

    it('is omitted when maxSnapshotChars is 0', async () => {
      const output = await run(
        makeResult({
          attachments: [{ name: 'error-context', body: Buffer.from(errorContext('- text: hi')) }],
        }),
        makeTest(),
        { maxSnapshotChars: 0 }
      );
      expect(output).not.toContain('Page Snapshot');
    });

    it.each([
      ['the file cannot be read', { name: 'error-context', path: 'missing.md' }],
      ['the attachment has neither body nor path', { name: 'error-context' }],
      ['there is no yaml block', { name: 'error-context', body: Buffer.from('# Error details\n') }],
      ['the yaml block is empty', { name: 'error-context', body: Buffer.from('```yaml\n \n```') }],
    ])('is omitted when %s', async (_, attachment) => {
      vi.mocked(fs.readFileSync).mockImplementation(() => {
        throw new Error('ENOENT');
      });
      const output = await run(makeResult({ attachments: [attachment] }));
      expect(output).not.toContain('Page Snapshot');
    });

    it('is omitted when there is no error-context attachment', async () => {
      const output = await run(makeResult({ attachments: undefined }));
      expect(output).not.toContain('Page Snapshot');
    });
  });

  describe('global errors', () => {
    it('reports an error outside any test, and counts it', async () => {
      reporter = new AgenticReporter({ outputStream, progressInterval: false });
      reporter.onBegin(config(), suite());
      reporter.onError({
        message: `SyntaxError: ${path.join(ROOT, 'tests', 'bad.spec.ts')}: Unexpected token (1:75)`,
        location: { file: path.join(ROOT, 'tests', 'bad.spec.ts'), line: 1, column: 76 },
        snippet: `${ESC}[31m> 1 | const a = ;${ESC}[39m`,
        stack: `SyntaxError: Unexpected token\n    at ${path.join(ROOT, 'tests', 'bad.spec.ts')}:1:76\n    at load (${path.join(ROOT, 'loader.ts')}:5:5)`,
      });
      await reporter.onEnd({ status: 'failed' } as Parameters<AgenticReporter['onEnd']>[0]);
      const output = await streamToString(outputStream);

      expect(output).toContain('<global_error location="tests/bad.spec.ts:1:76">');
      expect(output).toContain(
        '<error_summary>SyntaxError: tests/bad.spec.ts: Unexpected token (1:75)</error_summary>'
      );
      expect(output).toContain('> 1 | const a = ;');
      expect(output).toContain('    at load (loader.ts:5:5)');
      expect(output).not.toContain(ESC);
      expect(output).toContain('global_errors="1"');

      const manifest = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.at(-1)![1] as string);
      expect(manifest.globalErrors).toBe(1);
    });

    it('handles an error with nothing but a thrown value', async () => {
      reporter = new AgenticReporter({ outputStream, progressInterval: false });
      reporter.onError({ value: 'worker exited' });
      reporter.onError({});
      const output = await streamToString(outputStream);

      expect(output).toContain('<error_summary>worker exited</error_summary>');
      expect(output).toContain('<error_summary>Unknown error</error_summary>');
      expect(output).not.toContain('**Stack:**');
    });

    it('keeps the stack when there is no code frame to cover the error location', async () => {
      reporter = new AgenticReporter({ outputStream, progressInterval: false });
      reporter.onError({
        message: 'boom',
        stack: 'Error: boom\n    at setup (global-setup.ts:3:9)',
      });
      const output = await streamToString(outputStream);
      expect(output).toContain('    at setup (global-setup.ts:3:9)');
    });
  });

  describe('stopping at maxFailures', () => {
    // Under Playwright's runner something always listens for SIGINT (checked on
    // 1.40 and 1.66). Emitting it stops the run the way Ctrl-C does, so
    // globalTeardown and onEnd still run.
    const underRunner = () => {
      const listeners = vi
        .spyOn(process, 'listenerCount')
        .mockImplementation(((event: string) => (event === 'SIGINT' ? 1 : 0)) as never);
      const emit = vi.spyOn(process, 'emit').mockImplementation((() => true) as never);
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      return {
        emit,
        exit,
        restore: () => {
          listeners.mockRestore();
          emit.mockRestore();
          exit.mockRestore();
        },
      };
    };

    it('asks Playwright to stop instead of exiting the process', async () => {
      const spies = underRunner();
      try {
        reporter = new AgenticReporter({ outputStream, progressInterval: false, maxFailures: 1 });
        reporter.onBegin(config(), suite([makeTest(), makeTest(), makeTest(), makeTest()]));
        reporter.onTestEnd(makeTest({ id: 'a' }), makeResult());
        expect(spies.emit).not.toHaveBeenCalled();

        reporter.onTestEnd(makeTest({ id: 'b' }), makeResult());
        reporter.onTestEnd(makeTest({ id: 'c' }), makeResult());

        // Once, however many failures follow; a second SIGINT force-quits.
        expect(spies.emit).toHaveBeenCalledTimes(1);
        expect(spies.emit).toHaveBeenCalledWith('SIGINT', 'SIGINT');
        expect(spies.exit).not.toHaveBeenCalled();

        // The test that was running when the stop landed did not fail.
        reporter.onTestEnd(makeTest({ id: 'd' }), makeResult({ status: 'interrupted' }));

        await reporter.onEnd({ status: 'interrupted' } as Parameters<AgenticReporter['onEnd']>[0]);
        const output = await streamToString(outputStream);

        // The footer comes from onEnd, after teardown, and the stop reads as a failure.
        expect(output.match(/<result_summary/g)).toHaveLength(1);
        expect(output).toContain('<result_summary status="failed" passed="0" failed="3"');
        expect(output).toContain('Execution aborted');

        const manifest = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.at(-1)![1] as string);
        expect(manifest).toMatchObject({ status: 'failed', failed: 3, suppressed: 2, notRun: 1 });
      } finally {
        spies.restore();
      }
    });

    it('reports an interruption it did not cause as interrupted', async () => {
      const spies = underRunner();
      try {
        reporter = new AgenticReporter({ outputStream, progressInterval: false, maxFailures: 1 });
        reporter.onBegin(config(), suite([makeTest()]));
        reporter.onTestEnd(makeTest(), makeResult({ status: 'interrupted' }));
        await reporter.onEnd({ status: 'interrupted' } as Parameters<AgenticReporter['onEnd']>[0]);
        const output = await streamToString(outputStream);

        expect(spies.emit).not.toHaveBeenCalled();
        expect(output).toContain('<result_summary status="interrupted" passed="0" failed="1"');
      } finally {
        spies.restore();
      }
    });

    it('keeps the run going when exitOnExceedingMaxFailures is false', () => {
      const spies = underRunner();
      try {
        reporter = new AgenticReporter({
          outputStream,
          progressInterval: false,
          maxFailures: 1,
          exitOnExceedingMaxFailures: false,
        });
        reporter.onBegin(config(), suite());
        reporter.onTestEnd(makeTest(), makeResult());
        reporter.onTestEnd(makeTest({ id: 'other' }), makeResult());

        expect(spies.emit).not.toHaveBeenCalled();
        expect(spies.exit).not.toHaveBeenCalled();
      } finally {
        spies.restore();
      }
    });
  });
  describe('0.8.0: repeats, retries, call logs and the manifest', () => {
    const manifest = () =>
      JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.at(-1)![1] as string) as Record<
        string,
        unknown
      > & { failures: Array<Record<string, unknown>> };
    const inProject = (project: string, overrides: Record<string, unknown> = {}) =>
      makeTest({
        id: `${project}-id`,
        titlePath: () => ['', project, 'tests/a.spec.ts', 'equality'],
        parent: { project: () => ({ name: project }) },
        ...overrides,
      });

    it('prints an identical failure in another project as a one-line repeat', async () => {
      reporter = new AgenticReporter({ outputStream, progressInterval: false });
      reporter.onBegin(config(), suite());
      reporter.onTestEnd(inProject('chromium'), makeResult());
      reporter.onTestEnd(inProject('firefox'), makeResult());
      reporter.onTestEnd(
        inProject('webkit'),
        makeResult({ error: { message: 'a different error' } })
      );
      await reporter.onEnd({ status: 'failed' } as Parameters<AgenticReporter['onEnd']>[0]);
      const output = await streamToString(outputStream);

      expect(output.match(/<failure /g)).toHaveLength(2);
      expect(output).toMatch(
        /<repeated_failure [^>]*project="firefox"[^>]*same_as="[^"]*chromium[^"]*"/
      );
      // The title path leaves out the project, which the attribute carries.
      expect(output).toContain('**Test:** tests/a.spec.ts › equality');

      const failures = manifest().failures;
      expect(failures).toHaveLength(3);
      expect(failures[1].sameAs).toEqual(expect.stringContaining('chromium'));
      expect(failures[0].sameAs).toBeUndefined();
      expect(failures[2].sameAs).toBeUndefined();
    });

    it('records each failure in the manifest, including suppressed ones', async () => {
      reporter = new AgenticReporter({
        outputStream,
        progressInterval: false,
        maxFailures: 1,
        exitOnExceedingMaxFailures: false,
      });
      reporter.onBegin(config(), suite());
      reporter.onTestEnd(inProject('chromium'), makeResult());
      reporter.onTestEnd(
        inProject('chromium', {
          id: 'second',
          title: 'second',
          location: { file: SPEC, line: 9, column: 1 },
        }),
        makeResult({ error: { message: 'boom' } })
      );
      await reporter.onEnd({ status: 'failed' } as Parameters<AgenticReporter['onEnd']>[0]);

      const failures = manifest().failures;
      expect(failures[0]).toMatchObject({
        testId: 'chromium-id',
        title: 'tests/a.spec.ts › equality',
        project: 'chromium',
        file: 'tests/a.spec.ts',
        line: 2,
        location: 'tests/a.spec.ts:2:45',
        errorType: 'assertion',
        message: expect.stringContaining('Expected: 2'),
        attempts: 1,
        detailsPath: expect.stringContaining('-details.xml'),
      });
      expect(failures[0].message).not.toContain(ESC);
      // Past the ceiling: recorded, but no details file was written.
      expect(failures[1]).toMatchObject({ testId: 'second', message: 'boom' });
      expect(failures[1].detailsPath).toBeUndefined();
    });

    it('drops a failure from the manifest when the test later passes on retry', async () => {
      reporter = new AgenticReporter({ outputStream, progressInterval: false });
      reporter.onBegin(config(), suite());
      const failed = makeResult({ retry: 0 });
      const flaky = inProject('chromium', { retries: 0 });
      reporter.onTestEnd(flaky, failed);
      const passed = makeResult({ status: 'passed', retry: 1 });
      reporter.onTestEnd(inProject('chromium', { results: [failed, passed] }), passed);
      await reporter.onEnd({ status: 'passed' } as Parameters<AgenticReporter['onEnd']>[0]);

      expect(manifest().failures).toEqual([]);
      expect(manifest().flakyTests).toEqual(['chromium-id']);
    });

    it('says when every retry failed the same way', async () => {
      const attempts = [0, 1, 2].map((retry) => makeResult({ retry }));
      const output = await run(attempts[2], makeTest({ retries: 2, results: attempts }));

      expect(output).toContain('attempts="3"');
      expect(output).toContain('**Retries:** Failed all 3 attempts with the same error');
    });

    it('lists earlier errors when retries failed differently, three at most', async () => {
      const attempts = [0, 1, 2, 3, 4].map((retry) =>
        makeResult({
          retry,
          error:
            retry === 4
              ? { message: 'final' }
              : retry === 0
                ? { value: 'x'.repeat(300) }
                : { message: `attempt ${retry}\nsecond line` },
        })
      );
      const output = await run(attempts[4], makeTest({ retries: 4, results: attempts }));

      expect(output).toContain('Failed 5 attempts with 5 different errors');
      expect(output).toContain(`- ${'x'.repeat(200)}[...truncated]`);
      expect(output).toContain('- attempt 1\n');
      expect(output).not.toContain('second line');
      expect(output).not.toContain('- attempt 3');
      expect(output).not.toContain('- final');
    });

    it('counts an attempt with no error as unknown, and ignores later or passed results', async () => {
      const first = makeResult({ retry: 0, error: undefined });
      const final = makeResult({ retry: 1 });
      const later = makeResult({ retry: 2 });
      const skipped = makeResult({ retry: 0, status: 'skipped' });
      const output = await run(final, makeTest({ retries: 1, results: [skipped, first, later] }));

      expect(output).toContain('attempts="2"');
      expect(output).toContain('- Unknown error');
    });

    it('shortens a long call log on stdout and keeps it whole in the details file', async () => {
      const callLog = Array.from({ length: 30 }, (_, i) => `  - retry ${i}`).join('\n');
      const message = `TimeoutError: locator.click: Timeout 2000ms exceeded.\nCall log:\n${callLog}`;
      const output = await run(
        makeResult({
          error: { message },
          errors: [{ message }, { message: `second\nCall log:\n${callLog}` }],
        })
      );

      expect(output).toContain('  - … 24 more lines');
      expect(output).not.toContain('retry 10');
      const details = vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string;
      expect(details).toContain('retry 10');
      expect(details).not.toContain('more lines');
      expect(manifest().failures[0].message).toContain('  - … 24 more lines');
    });

    it('leaves the error-context attachment out when its snapshot is inline', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      const attachments = [
        { name: 'error-context', body: undefined, path: 'error-context.md' },
        { name: 'trace', path: 'trace.zip' },
      ];
      vi.mocked(fs.readFileSync).mockReturnValue('```yaml\n- text: hi\n```');
      const shown = await run(makeResult({ attachments }));
      expect(shown).not.toContain('- error-context');
      expect(shown).toContain('- trace (exists)');

      outputStream = new PassThrough();
      const hidden = await run(makeResult({ attachments }), makeTest(), { maxSnapshotChars: 0 });
      expect(hidden).toContain('- error-context (exists)');
    });
  });
});
