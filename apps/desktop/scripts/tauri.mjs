import { prepareSidecars } from './sidecars.mjs';

// Only packaged builds need the SDK. Keep dev, help, and frontend-only builds offline.
const args = process.argv.slice(2);
const options = args.slice(0, args.includes('--') ? args.indexOf('--') : args.length);
const prepareOnly = options.includes('--prepare-only');
const build = options[0] === 'build' && !options.some((arg) =>
  ['--no-bundle', '--help', '-h'].includes(arg));

try {
  if (build || prepareOnly) {
    const config = await prepareSidecars(options);
    if (prepareOnly) console.log(JSON.stringify(config));
    else args.splice(1, 0, '--config', JSON.stringify(config));
  }
  if (!prepareOnly) {
    const { default: cli } = await import('@tauri-apps/cli');
    await cli.run(args, 'npm run tauri');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
