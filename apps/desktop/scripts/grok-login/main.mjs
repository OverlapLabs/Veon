import { Cursor } from '@cursor/sdk';
import { run } from './auth.mjs';

try {
  const result = await run(process.argv.slice(2), Cursor.auth, process.stdout.isTTY);
  process.stdout.write(result + '\n');
} catch {
  // Never forward provider errors, browser URLs or account details to the logs.
  process.exitCode = 1;
}
