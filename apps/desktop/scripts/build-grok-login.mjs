import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

function installLockedPackages(dir) {
  // Run in a disposable directory, independently from the frontend's node_modules.
  const args = ['ci', '--prefix', dir, '--ignore-scripts', '--no-audit', '--no-fund',
    '--include=optional', '--loglevel=error'];
  const offline = process.env.CARGO_NET_OFFLINE === 'true' || process.env.npm_config_offline === 'true';
  args.push(offline ? '--offline' : '--prefer-offline');
  const npm = process.env.npm_execpath;
  const opts = { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] };
  if (npm) execFileSync(process.execPath, [npm, ...args], opts);
  else execFileSync('npm', args, opts);
}

async function compile(dir, destination, env) {
  await mkdir(dir);
  for (const file of ['package.json', 'package-lock.json', 'main.mjs', 'auth.mjs']) {
    await copyFile(new URL('./grok-login/' + file, import.meta.url), join(dir, file));
  }
  installLockedPackages(dir);
  const os = process.platform === 'win32' ? 'windows' : process.platform;
  const arch = process.arch === 'arm64' ? 'aarch64' : process.arch;
  const exe = process.platform === 'win32' ? 'bun.exe' : 'bun';
  const bun = join(dir, 'node_modules', '@oven', `bun-${os}-${arch}`, 'bin', exe);
  if (!existsSync(bun)) throw new Error('Missing pinned Bun compiler. Warm the npm cache on this platform or set VEON_GROK_LOGIN_BIN.');
  execFileSync(bun, [
    'build', '--compile', '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig',
    '--outfile', destination, 'main.mjs',
  ], { cwd: dir, env, stdio: ['ignore', 'ignore', 'inherit'] });
  await rm(dir, { recursive: true, force: true });
}

export async function buildGrokLogin(temp, platform, ext) {
  const destination = join(temp, 'bin', 'veon-grok-login' + ext);
  const native = platform === `${process.platform}-${process.arch}`;
  const home = join(temp, 'login-check');
  await mkdir(home);
  // Do not pass provider keys, shell startup files or account settings to Bun.
  const env = { HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    NO_OPEN_BROWSER: '1', BUN_INSTALL_AUTO: 'disable' };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  if (process.env.VEON_GROK_LOGIN_BIN) {
    await copyFile(process.env.VEON_GROK_LOGIN_BIN, destination);
  } else if (native) {
    await compile(join(temp, 'login-build'), destination, env);
  } else {
    throw new Error(`Cross-compiling for ${platform} requires a matching VEON_GROK_LOGIN_BIN`);
  }
  if (native) {
    await chmod(destination, 0o755);
    const check = spawnSync(destination, ['--self-test'], {
      cwd: home, env, encoding: 'utf8', timeout: 20_000, maxBuffer: 4096,
    });
    if (check.status !== 0 || check.stdout !== 'ok\n' || check.stderr) {
      throw new Error('Packaged veon-grok-login failed its isolated SDK self-test');
    }
  }
}
