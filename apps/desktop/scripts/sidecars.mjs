import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { buildGrokLogin } from './build-grok-login.mjs';

const workspace = fileURLToPath(new URL('../../../', import.meta.url));
const stage = join(workspace, 'apps/desktop/src-tauri/target/sidecars');
const version = 'v1.7.0';
// Pin archive digests from https://github.com/cursor/sdk-bridge/releases/tag/v1.7.0.
// Never fetch a checksum or choose "latest" at build time.
const archives = {
  'darwin-arm64': 'c43dd0776b674f6c6641680706a136c301994361608b458f86dba5d62b6af969',
  'darwin-x64': '9b19b178aedd9b9478d05ec35ed547e9eb632192500549d6b2ab6100dbfc1eab',
  'linux-arm64': 'ad5c3d9d2e7e9f1a1494ebdd813698d9029331b097c3c2463694407dbf64cb07',
  'linux-x64': '744806cb49393a9bf1c8ac6a5fc3bad40690e4a460ecf2883da936776e4f3f6a',
  'win32-x64': 'be858b9e2ef82b57423a177bb703ef79ba90ba2056d592a2e62e1d384d0d2da3',
};
const platforms = new Map([
  ['aarch64-apple-darwin', 'darwin-arm64'],
  ['x86_64-apple-darwin', 'darwin-x64'],
  ['aarch64-unknown-linux-gnu', 'linux-arm64'],
  ['x86_64-unknown-linux-gnu', 'linux-x64'],
  ['x86_64-pc-windows-msvc', 'win32-x64'],
  ['x86_64-pc-windows-gnu', 'win32-x64'],
]);

function targetOption(args) {
  const index = args.findIndex((arg) => arg === '--target' || arg === '-t');
  if (index !== -1) {
    if (!args[index + 1]) throw new Error('Missing Rust target triple');
    return args[index + 1];
  }
  return args.find((arg) => arg.startsWith('--target='))?.slice(9)
    ?? process.env.CARGO_BUILD_TARGET;
}

function buildDaemon(target, debug) {
  if (process.env.VEON_DAEMON_BIN) return resolve(process.env.VEON_DAEMON_BIN);
  const args = ['build', '--locked', '-p', 'veon-daemon', '--message-format=json-render-diagnostics'];
  if (!debug) args.push('--release');
  if (target) args.push('--target', target);
  // Read Cargo's actual artifact path, including custom target directories.
  const output = execFileSync('cargo', args, {
    cwd: workspace, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 16 * 1024 ** 2,
  });
  for (const line of output.trim().split('\n')) {
    const event = JSON.parse(line);
    if (event.reason === 'compiler-artifact' && event.target.name === 'veon-daemon'
      && event.executable) return event.executable;
  }
  throw new Error('Cargo did not produce a veon-daemon executable');
}

async function verifiedArchive(platform, temp) {
  const name = `cursor-sdk-bridge-standalone-${platform}.tar.gz`;
  const cache = join(stage, version, name);
  const source = process.env.VEON_SDK_BRIDGE_ARCHIVE;
  const archive = source || !existsSync(cache) ? join(temp, name) : cache;
  if (source) {
    await copyFile(source, archive);
  } else if (archive !== cache) {
    if (process.env.CARGO_NET_OFFLINE === 'true' || process.env.npm_config_offline === 'true') {
      throw new Error(`Offline and missing ${cache}. Set VEON_SDK_BRIDGE_ARCHIVE to a local archive.`);
    }
    const url = `https://github.com/cursor/sdk-bridge/releases/download/${version}/${name}`;
    console.log(`Downloading ${url}`);
    const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    if (!response.ok) throw new Error(`SDK Bridge download failed (HTTP ${response.status})`);
    await pipeline(response.body, createWriteStream(archive));
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  if (hash.digest('hex') !== archives[platform]) {
    throw new Error(`SHA-256 mismatch for ${source || name}. Supply a verified ${version} archive via VEON_SDK_BRIDGE_ARCHIVE.`);
  }
  if (archive !== cache) await rename(archive, cache);
  return cache;
}

export async function prepareSidecars(args) {
  const target = targetOption(args);
  const triple = target ?? execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (\S+)/m)?.[1];
  const platform = platforms.get(triple);
  if (!platform) throw new Error(`No pinned SDK Bridge ${version} for ${triple}`);
  const ext = platform.startsWith('win32-') ? '.exe' : '';
  await mkdir(join(stage, version), { recursive: true });
  const temp = await mkdtemp(join(stage, 'prepare-'));
  try {
    const archive = await verifiedArchive(platform, temp);
    const bridge = `bin/cursor-sdk-bridge${ext}`;
    execFileSync('tar', ['-xzf', archive, '-C', temp, bridge], { stdio: 'inherit' });
    const daemon = buildDaemon(target, args.includes('--debug') || args.includes('-d'));
    await copyFile(daemon, join(temp, 'bin', `veon-daemon${ext}`));
    await buildGrokLogin(temp, platform, ext);
    const externalBin = [];
    for (const name of ['cursor-sdk-bridge', 'veon-daemon', 'veon-grok-login']) {
      const binary = join(temp, 'bin', name + ext);
      await chmod(binary, 0o755);
      await rename(binary, join(stage, `${name}-${triple}${ext}`));
      // Tauri adds the target triple and extension, then removes the triple when bundling.
      externalBin.push(`target/sidecars/${name}`);
    }
    return { bundle: { externalBin } };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
