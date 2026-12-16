// End-to-end smoke test: runs the built reporter under a real Playwright and
// checks the output an agent would see. Unit tests mock Playwright's objects;
// this catches the shapes they get wrong. No browser is needed.
//
//   node e2e/run.mjs            # uses e2e/node_modules, else the repo's Playwright
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, 'package.json'));
const cli = require.resolve('@playwright/test/cli');
const version = require('@playwright/test/package.json').version;
const [major, minor] = version.split('.').map(Number);
const atLeast = (m) => major > 1 || minor >= m;

function run(testDir, env = {}) {
  rmSync(path.join(here, 'test-results'), { recursive: true, force: true });
  const result = spawnSync(process.execPath, [cli, 'test', '-c', 'playwright.config.ts'], {
    cwd: here,
    encoding: 'utf-8',
    env: { ...process.env, E2E_TEST_DIR: testDir, FORCE_COLOR: '1', CI: '', ...env },
  });
  return { output: result.stdout + result.stderr, status: result.status };
}
const teardownRan = () => existsSync(path.join(here, 'test-results', '.teardown-ran'));

const failures = [];
function check(name, condition) {
  if (!condition) failures.push(name);
}

const { output: out } = run('fixtures');
check('no ANSI escapes', !out.includes('\u001b'));
check('passing test is silent', !out.includes('passes'));
check('summary counts', /<result_summary status="failed" passed="1" failed="3" skipped="0" flaky="1"/.test(out));
check('numeric mismatch is an assertion', /plain_assertion[^>]*type="assertion"/.test(out));
check('relative file path', out.includes('file="fixtures/sample.spec.ts"'));
check('message not repeated in stack', !/\*\*Stack:\*\*\n```text\nError:/.test(out));
check('flaky test is a flaky_test block', /<flaky_test [^>]*>/.test(out) && out.includes('ECONNRESET on first attempt'));
check('both soft assertions reported', out.includes('**Further errors (1):**') && out.includes('Received: "a"'));
check('failed step named', out.includes('<failed_step>submit form</failed_step>'));
if (atLeast(42)) check('code frame', out.includes('**Code:**'));

const { output: broken } = run('broken');
check('syntax error reported as global_error', broken.includes('<global_error'));
check('global error counted', /global_errors="[1-9]/.test(broken));

// maxFailures stops the run the way Ctrl-C does, so teardown still runs. It
// used to call process.exit, which skipped it.
const stopped = run('fixtures', { E2E_MAX_FAILURES: '1' });
check('maxFailures: teardown still runs', teardownRan());
check('maxFailures: run reported as failed', stopped.output.includes('<result_summary status="failed"'));
check('maxFailures: overflow announced', stopped.output.includes('<overflow_warning suppressed="1">'));
check('maxFailures: non-zero exit', stopped.status !== 0);

// Two projects, two retries: an identical failure in the second project is a
// one-line reference, and each block says whether its retries agreed.
const multi = run('multi', { E2E_PROJECTS: 'alpha,beta', E2E_RETRIES: '2' }).output;
check('repeat across projects is one line', /<repeated_failure [^>]*project="beta"[^>]*same_as="[^"]+"/.test(multi));
check('only one full block per distinct failure', (multi.match(/<failure /g) ?? []).length === 2);
check('consistent retries noted', multi.includes('Failed all 3 attempts with the same error'));
check('inconsistent retries noted', multi.includes('3 different errors') && multi.includes('- Error: attempt 0 failed'));
check('attempts attribute', multi.includes('attempts="3"'));

console.log(`Playwright ${version}: ${failures.length === 0 ? 'ok' : 'FAILED'}`);
if (failures.length > 0) {
  console.log(out);
  console.log(broken);
  console.log(stopped.output);
  console.log(multi);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
