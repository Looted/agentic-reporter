import * as fs from 'fs';
import * as path from 'path';

// Leaves a marker so run.mjs can check that teardown still runs when the
// reporter stops the run at maxFailures.
export default async function globalTeardown(): Promise<void> {
  const dir = path.join(__dirname, 'test-results');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.teardown-ran'), '1');
}
