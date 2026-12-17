import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { buildFastUpdate, readUpdateBases, writeFastCatalog } from './fast-update.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const metadata = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const version = metadata.version;
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Build on Windows x64.');
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Use a numeric major.minor.patch version.');

const cache = path.join(root, '.build-cache');
const staging = path.join(cache, `release-${version}`);
const output = path.join(root, 'dist', `release-${version}`);
await Promise.all([mkdir(staging, { recursive: true }), mkdir(output, { recursive: true })]);

const releaseRoot = 'https://github.com/BorodkinIvan/camera-recorder/releases/download';
const releaseUrl = `${releaseRoot}/v${version}`;
const variants = [
  { id: 'modern', label: 'win10-win11', electron: metadata.devDependencies.electron, mediaVersion: '9.0.2',
    mediaHash: '4705843ccaaf54257c16ad90f3e952ece33c17df964ecf7bfdbb0f49c7171077' },
  { id: 'legacy', label: 'win7-win8', electron: '22.3.27', mediaVersion: '7.0',
    mediaHash: 'ab1177002ea1d2d73f412572d1321b490ae578c436671ccabf2653915010c6fa' },
];

const builderBinaries = 'https://github.com/electron-userland/electron-builder-binaries/releases/download';
const tools = [
  { tag: 'nsis-3.0.4.1', hash: '9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa' },
  { tag: 'nsis-resources-3.4.1', hash: '593a9a92ef958321293ac6a2ee61e64bf1bd543142a5bd6b3d310709cc924103' },
];
const sevenZip = path.join(path.dirname(require.resolve('electron-winstaller/package.json')), 'vendor', '7z.exe');
const builder = require.resolve('electron-builder/out/cli/cli');
const releaseFiles = new Set();
const releaseFolders = new Set();

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, {
    cwd, stdio: 'inherit', windowsHide: true,
    env: { ...process.env, ELECTRON_BUILDER_CACHE: path.join(cache, 'builder') },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(command)} exited with ${result.status}.`);
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function checkedDownload(url, file, expected) {
  const existing = await stat(file).catch(() => null);
  if (existing?.isFile() && await sha256(file) === expected) return file;
  const partial = `${file}.part`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`Download returned HTTP ${response.status}: ${url}`);
    await pipeline(response.body, createWriteStream(partial));
    if (await sha256(partial) !== expected) throw new Error(`SHA-256 mismatch: ${url}`);
    await rename(partial, file);
    return file;
  } finally {
    await rm(partial, { force: true });
  }
}

async function electronArchive({ electron }) {
  const base = `https://github.com/electron/electron/releases/download/v${electron}`;
  const name = `electron-v${electron}-win32-x64.zip`;
  const response = await fetch(`${base}/SHASUMS256.txt`, { signal: AbortSignal.timeout(25_000) });
  if (!response.ok) throw new Error(`Missing Electron checksums for ${electron}.`);
  const checksum = (await response.text()).split(/\r?\n/).map(line => line.trim().split(/\s+/))
    .find(([, file]) => file === name || file === `*${name}`)?.[0];
  if (!/^[\da-f]{64}$/.test(checksum ?? '')) throw new Error(`Missing SHA-256 for ${name}.`);
  return checkedDownload(`${base}/${name}`, path.join(cache, name), checksum);
}

async function nsisTools() {
  return Promise.all(tools.map(async ({ tag, hash }) => {
    const file = await checkedDownload(`${builderBinaries}/${tag}/${tag}.7z`, path.join(cache, `${tag}.7z`), hash);
    const folder = path.join(staging, tag);
    run(sevenZip, ['x', '-y', `-o${folder}`, file]);
    return folder;
  }));
}

async function runtimeFiles(folder, relative = '') {
  let bytes = 0;
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const target = `${relative}${entry.name}`;
    if (entry.isDirectory()) {
      releaseFolders.add(target);
      bytes += await runtimeFiles(path.join(folder, entry.name), `${target}\\`);
    } else if (entry.isFile()) {
      releaseFiles.add(target);
      bytes += (await stat(path.join(folder, entry.name))).size;
    } else {
      throw new Error(`Unexpected item in Windows bundle: ${target}`);
    }
  }
  return bytes;
}

async function mediaSizes(url, name, hash) {
  const file = await checkedDownload(url, path.join(cache, `${name}.7z`), hash);
  const result = spawnSync(sevenZip, ['l', '-slt', '-ba', file], { encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Could not read the FFmpeg archive: ${name}`);

  const sizes = new Map();
  for (const entry of result.stdout.split(/\r?\n\r?\n/)) {
    const member = /^Path = ([^\r\n]+)$/m.exec(entry)?.[1]?.replaceAll('/', '\\');
    const size = /^Size = (\d+)$/m.exec(entry)?.[1];
    if (member && size !== undefined) sizes.set(member, Number(size));
  }
  const installed = ['LICENSE', 'bin\\ffmpeg.exe', 'bin\\ffprobe.exe'].map(member => sizes.get(`${name}\\${member}`));
  if (installed.some(size => !size)) throw new Error(`The FFmpeg archive is missing installed files: ${name}`);
  return {
    file,
    name,
    installed: installed.reduce((sum, size) => sum + size, 0),
    temporary: (await stat(file)).size + [...sizes.values()].reduce((sum, size) => sum + size, 0),
  };
}

const [electronZips, [nsis, nsisPlugins], updateBases] = await Promise.all([
  Promise.all(variants.map(electronArchive)), nsisTools(), readUpdateBases(version, releaseRoot),
]);
const versionedSetup = `CameraRecorder-Setup-${version}.exe`;
const defines = { VERSION: version, SETUP_FILE: path.join(output, versionedSetup),
  PLUGINS: path.join(nsisPlugins, 'plugins', 'x86-unicode') };
const files = [versionedSetup, 'CameraRecorder-Setup.exe'];
const fastUpdates = [];
const makensis = path.join(nsis, 'Bin', 'makensis.exe');
defines.DISK_SPACE_HELPER = path.join(staging, 'CameraRecorder-DiskSpace.exe');
run(makensis, [`/DDISK_SPACE_HELPER=${defines.DISK_SPACE_HELPER}`, 'disk-space.nsi'], path.join(root, 'build'));

for (const [index, variant] of variants.entries()) {
  const bundle = path.join(staging, variant.id);
  const configFile = `${bundle}.json`;
  const { nsis: _offline, extraResources: _media, ...config } = metadata.build;
  await writeFile(configFile, JSON.stringify({
    ...config,
    executableName: 'CameraRecorder',
    electronVersion: variant.electron,
    electronDist: electronZips[index],
    asar: variant.id !== 'legacy',
    directories: { output: bundle },
  }));
  run(process.execPath, [builder, '--win', '--x64', '--dir', '--publish', 'never', '--config', configFile]);

  const unpacked = path.join(bundle, 'win-unpacked');
  const payload = `CameraRecorder-${variant.label}-x64.7z`;
  const archive = path.join(output, payload);
  await rm(archive, { force: true });
  run(sevenZip, ['a', '-t7z', '-m0=LZMA2', '-mx=5', '-mmt=2', archive, '.\\*'], unpacked);
  files.push(payload);
  const runtimeBytes = await runtimeFiles(unpacked);

  const prefix = variant.id.toUpperCase();
  const mediaDir = `ffmpeg-${variant.mediaVersion}-essentials_build`;
  defines[`${prefix}_URL`] = `${releaseUrl}/${payload}`;
  defines[`${prefix}_HASH`] = await sha256(archive);
  defines[`${prefix}_MEDIA_DIR`] = mediaDir;
  defines[`${prefix}_MEDIA_URL`] = `https://github.com/GyanD/codexffmpeg/releases/download/${variant.mediaVersion}/${mediaDir}.7z`;
  defines[`${prefix}_MEDIA_HASH`] = variant.mediaHash;
  const media = await mediaSizes(defines[`${prefix}_MEDIA_URL`], mediaDir, variant.mediaHash);
  // Round each volume allowance up to MiB and leave room for filesystem and installer overhead.
  const overheadMiB = 8;
  const sizeInKiB = bytes => (Math.ceil(bytes / 2 ** 20) + overheadMiB) * 1024;
  defines[`${prefix}_INSTALL_KIB`] = sizeInKiB(runtimeBytes + media.installed);
  defines[`${prefix}_TEMP_KIB`] = sizeInKiB(runtimeBytes + (await stat(archive)).size + media.temporary);

  for (const updateBase of updateBases) {
    const fast = await buildFastUpdate({ base: updateBase, payload, variant, unpacked, media, staging, output,
      releaseUrl, sevenZip, run, sha256, checkedDownload }).catch(error => {
      console.warn(`No fast update for ${variant.label}: ${error.message}`);
      return null;
    });
    if (fast) {
      fastUpdates.push(fast);
      files.push(fast.name);
    }
  }
}

if (fastUpdates.length) {
  defines.FAST_CATALOG_INCLUDE = path.join(staging, 'fast-catalog.nsh');
  await writeFastCatalog(defines.FAST_CATALOG_INCLUDE, fastUpdates);
}

for (const file of ['ffmpeg.exe', 'ffprobe.exe', 'LICENSE']) releaseFiles.add(`resources\\ffmpeg\\${file}`);
releaseFiles.add('resources\\CameraRecorder-DiskSpace.exe');
releaseFolders.add('resources\\ffmpeg');
const removal = path.join(staging, 'remove-runtime.nsh');
await writeFile(removal, [
  ...[...releaseFiles].sort().map(file => `Delete "$INSTDIR\\${file}"`),
  ...[...releaseFolders].sort((a, b) => b.length - a.length).map(folder => `RMDir "$INSTDIR\\${folder}"`),
].join('\n') + '\n');
defines.REMOVE_RUNTIME = removal;

run(makensis, [
  '/INPUTCHARSET', 'UTF8', ...Object.entries(defines).map(([name, value]) => `/D${name}=${value}`), 'setup.nsi',
], path.join(root, 'build'));
// Older installed versions look for this exact name when checking GitHub.
await copyFile(path.join(output, versionedSetup), path.join(output, 'CameraRecorder-Setup.exe'));

const checksums = await Promise.all(files.map(async file => `${await sha256(path.join(output, file))}  ${file}`));
await writeFile(path.join(output, 'SHA256SUMS.txt'), `${checksums.join('\n')}\n`);
