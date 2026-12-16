// A plain object rather than `defineConfig`, so the same file loads on every
// Playwright version the smoke test runs against.
import * as path from 'path';

export default {
  testDir: process.env.E2E_TEST_DIR ?? 'fixtures',
  outputDir: path.join(__dirname, 'test-results'),
  retries: 1,
  workers: 1,
  reporter: [[path.join(__dirname, '..', 'dist', 'reporter.js'), { progressInterval: false }]],
};
