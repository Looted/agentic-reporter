// A plain object rather than `defineConfig`, so the same file loads on every
// Playwright version the smoke test runs against.
import * as path from 'path';

export default {
  testDir: process.env.E2E_TEST_DIR ?? 'fixtures',
  outputDir: path.join(__dirname, 'test-results'),
  retries: Number(process.env.E2E_RETRIES ?? (process.env.E2E_MAX_FAILURES ? 0 : 1)),
  // Two projects for the cross-project repeat check; one otherwise.
  projects: (process.env.E2E_PROJECTS ?? 'one').split(',').map((name) => ({ name })),
  workers: 1,
  globalTeardown: path.join(__dirname, 'teardown.ts'),
  reporter: [
    [
      path.join(__dirname, '..', 'dist', 'reporter.js'),
      {
        progressInterval: false,
        maxFailures: process.env.E2E_MAX_FAILURES ? Number(process.env.E2E_MAX_FAILURES) : false,
      },
    ],
  ],
};
