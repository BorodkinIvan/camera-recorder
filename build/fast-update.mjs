import { copyFile, mkdir, open, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const blockSize = 64 * 1024;
const executable = 'CameraRecorder.exe';
const limit = 8 * 2 ** 20;

export async function readUpdateBase(version, releaseRoot) {
  const [major, minor, patch] = version.split('.').map(Number);
  const baseVersion = process.env.CAMERA_UPDATE_FROM ?? (patch ? `${major}.${minor}.${patch - 1}` : '');
  if (!baseVersion) return null;
  if (!/^\d+\.\d+\.\d+$/.test(baseVersion) || baseVersion === version) {
    throw new Error('CAMERA_UPDATE_FROM must name a different numeric release version.');
  }
  const url = `${releaseRoot}/v${baseVersion}`;
  try {
    const response = await fetch(`${url}/SHA256SUMS.txt`, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const hashes = new Map((await response.text()).split(/\r?\n/).flatMap(line => {
      const match = /^([\da-f]{64})\s+\*?([^\s]+)$/i.exec(line.trim());
      return match ? [[match[2], match[1].toLowerCase()]] : [];
    }));
    return { version: baseVersion, url, hashes };
  } catch (error) {
    console.warn(`No fast update from ${baseVersion}: ${error.message}`);
    return null;
  }
}

async function bundleFiles(folder, relative = '') {
  const entries = [];
  for (const entry of await readdir(path.join(folder, relative), { withFileTypes: true })) {
    const name = path.join(relative, entry.name);
    if (/["$\r\n]/.test(name)) throw new Error(`Unsupported installer path: ${name}`);
    if (entry.isDirectory()) entries.push(...await bundleFiles(folder, name));
    else if (entry.isFile()) entries.push(name);
    else throw new Error(`Unexpected bundle entry: ${name}`);
  }
  return entries.sort();
}

async function executableBlocks(previous, current, size, destination) {
  const old = await open(previous, 'r');
  try {
    const fresh = await open(current, 'r');
    try {
      const before = Buffer.alloc(blockSize);
      const after = Buffer.alloc(blockSize);
      const changes = [];
      for (let offset = 0; offset < size; offset += blockSize) {
        const length = Math.min(blockSize, size - offset);
        const a = before.subarray(0, length);
        const b = after.subarray(0, length);
        const [r1, r2] = await Promise.all([old.read(a, 0, length, offset), fresh.read(b, 0, length, offset)]);
        if (r1.bytesRead !== length || r2.bytesRead !== length) throw new Error('Could not read the executable.');
        if (a.equals(b)) continue;
        if ((changes.length + 1) * blockSize > limit) return null;
        const member = `block-${changes.length}`;
        await writeFile(path.join(destination, member), b);
        changes.push({ member, offset, length });
      }
      return changes;
    } finally { await fresh.close(); }
  } finally { await old.close(); }
}

export async function buildFastUpdate({ base, payload, variant, unpacked, media, staging, output, releaseUrl,
  sevenZip, run, sha256, checkedDownload }) {
  const expected = base?.hashes.get(payload);
  if (!expected) return null;
  const folder = path.join(staging, `update-${variant.id}`);
  const previous = path.join(folder, `base-${expected.slice(0, 12)}`);
  const changes = path.join(folder, 'changes');
  await Promise.all([mkdir(previous, { recursive: true }), mkdir(changes, { recursive: true })]);
  const local = path.join(output, '..', `release-${base.version}`, payload);
  const hasLocalBase = await stat(local).then(s => s.isFile()).catch(() => false);
  const oldArchive = hasLocalBase && await sha256(local) === expected ? local
    : await checkedDownload(`${base.url}/${payload}`, path.join(folder, payload), expected);
  run(sevenZip, ['x', '-y', `-o${previous}`, oldArchive]);

  const [before, after] = await Promise.all([bundleFiles(previous), bundleFiles(unpacked)]);
  if (before.length !== after.length || before.some((file, index) => file !== after[index])) return null;
  const checks = [];
  const changed = [];
  let bytes = 0;
  let installedBytes = 0;
  for (const file of after) {
    const previousFile = path.join(previous, file);
    const currentFile = path.join(unpacked, file);
    const [oldHash, newHash] = await Promise.all([sha256(previousFile), sha256(currentFile)]);
    checks.push({ file, hash: oldHash });
    if (oldHash === newHash) continue;
    const { size } = await stat(currentFile);
    const index = changed.length;
    let blocks;
    if (file === executable) {
      if ((await stat(previousFile)).size !== size) return null;
      blocks = await executableBlocks(previousFile, currentFile, size, changes);
      if (!blocks) return null;
      bytes += blocks.reduce((sum, block) => sum + block.length, 0);
    } else {
      bytes += size;
      if (bytes > limit) return null;
      await copyFile(currentFile, path.join(changes, `file-${index}`));
    }
    if (bytes > limit) return null;
    installedBytes += size;
    changed.push({ index, file, hash: newHash, blocks });
  }
  if (!changed.length) return null;

  run(sevenZip, ['x', '-y', `-o${folder}`, media.file, `${media.name}\\bin\\ffmpeg.exe`,
    `${media.name}\\bin\\ffprobe.exe`, `${media.name}\\LICENSE`]);
  for (const file of ['ffmpeg.exe', 'ffprobe.exe', 'LICENSE']) {
    const source = file === 'LICENSE' ? path.join(folder, media.name, file) : path.join(folder, media.name, 'bin', file);
    checks.push({ file: path.join('resources', 'ffmpeg', file), hash: await sha256(source) });
  }

  const name = `CameraRecorder-update-from-${base.version}-${variant.label}-x64.7z`;
  const archive = path.join(output, name);
  await rm(archive, { force: true });
  const members = changed.flatMap(file => file.blocks ? file.blocks.map(block => block.member) : [`file-${file.index}`]);
  run(sevenZip, ['a', '-t7z', '-m0=LZMA2', '-mx=5', '-mmt=2', archive, ...members], changes);
  const temporaryBytes = (await stat(archive)).size + bytes;
  const instructions = path.join(folder, 'fast.nsh');
  const family = variant.id;
  await writeFile(instructions, [
    `!define ${family}_FAST_URL "${releaseUrl}/${name}"`,
    `!define ${family}_FAST_HASH "${await sha256(archive)}"`,
    `!define ${family}_FAST_INSTALL_KIB ${Math.ceil(installedBytes / 1024) + 8192}`,
    `!define ${family}_FAST_TEMP_KIB ${Math.ceil(temporaryBytes / 1024) + 8192}`,
    `Function CheckBase_${family}`,
    ...checks.map(({ file, hash }) => `  !insertmacro CheckHash "$INSTDIR\\${file}" "${hash}" mismatch`),
    '  StrCpy $FastMode 1',
    'mismatch:',
    'FunctionEnd',
    `Function ApplyFast_${family}`,
    ...changed.flatMap(({ index, file, hash, blocks }) => [
      `  !insertmacro CopyFastFile "${blocks ? `$INSTDIR\\${file}` : `$PLUGINSDIR\\update\\file-${index}`}" "${index}"`,
      ...(blocks ?? []).map(({ member, offset, length }) =>
        `  !insertmacro WriteFastBlock "${index}" "${member}" ${offset} ${length}`),
      `  !insertmacro CheckHash "$UpdateStage\\new-${index}" "${hash}" failed`,
    ]),
    ...changed.map(({ index, file }) => `  !insertmacro ReplaceFastFile "${index}" "${file}"`),
    '  StrCpy $FastResult 1',
    '  Goto cleanup',
    'failed:',
    ...[...changed].reverse().map(({ index, file }) => `  !insertmacro RestoreFastFile "${index}" "${file}"`),
    '  StrCmp $FastResult -1 done',
    'cleanup:',
    ...changed.flatMap(({ index }) => [`  Delete "$UpdateStage\\new-${index}"`, `  Delete "$UpdateStage\\old-${index}"`]),
    '  RMDir "$UpdateStage"',
    'done:',
    'FunctionEnd',
    '',
  ].join('\n'));
  return { name, instructions };
}
