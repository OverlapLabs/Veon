#!/usr/bin/env node
import { runCli } from '../src/cli.js';

try {
  const code = await runCli(process.argv.slice(2));
  if (typeof code === 'number' && code !== 0) {
    process.exitCode = code;
  }
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${message}\n`);
  if (process.env.VEON_DEBUG === '1' && err instanceof Error && err.stack) {
    process.stderr.write(`${err.stack}\n`);
  }
  process.exitCode = 1;
}
