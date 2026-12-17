import { createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { runTool } from './media.mjs';

const archiveName = 'Camera Archive';
const sessionName = /^session-\d{13}-[0-9a-f-]{36}$/;
const partName = /^part-\d{9}\.ts$/;
const startFile = 'part-000000000.ts';
const filesOrEmpty = async directory => {
  try { return await fs.readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
};

async function readOptional(file) {
  try { return await fs.readFile(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

export async function archivePath(folder, create = false, cameraId = null) {
  if (create) await fs.mkdir(folder, { recursive: true });
  const base = path.join(folder, archiveName);
  if (create) await fs.mkdir(base, { recursive: true });
  const baseInfo = await fs.lstat(base).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (baseInfo && !baseInfo.isDirectory()) throw new Error('В папке архива ожидается обычный каталог Camera Archive.');
  if (cameraId !== null && !/^[0-9a-f-]{36}$/.test(cameraId)) throw new Error('Недопустимый идентификатор камеры.');
  const root = cameraId ? path.join(base, `camera-${cameraId}`) : base;
  if (create && cameraId) await fs.mkdir(root, { recursive: true });
  const info = await fs.lstat(root).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (info && !info.isDirectory()) throw new Error('В папке архива ожидается обычный каталог Camera Archive.');
  return root;
}

export async function newSession(folder, id = randomUUID(), cameraId = null) {
  const root = await archivePath(folder, true, cameraId);
  const directory = path.join(root, `session-${Date.now()}-${id}`);
  await fs.mkdir(directory);
  return directory;
}

export function segmentLimit(settings) {
  return Math.min(settings.seconds, Math.floor(settings.maxBytes / 1_400_000));
}

export async function inventory(folder, active, cameraId = null, readOnly = false) {
  const root = await archivePath(folder, false, cameraId);
  const clips = [];
  let overhead = 0;
  for (const session of await filesOrEmpty(root)) {
    if (!session.isDirectory() || !sessionName.test(session.name)) continue;
    const directory = path.join(root, session.name);
    const entries = await filesOrEmpty(directory);
    const parts = [];
    for (const entry of entries) {
      if (!entry.isFile() || !partName.test(entry.name)) continue;
      const file = path.join(directory, entry.name);
      const stat = await fs.lstat(file).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (stat?.isFile()) parts.push({ file, name: entry.name, stat });
    }
    parts.sort((left, right) => left.name.localeCompare(right.name));

    if (parts.length === 0 && directory !== active) {
      if (!readOnly) await cleanSession(directory);
      continue;
    }
    if (parts.length === 0) continue;

    const anchorPath = path.join(directory, 'anchor.txt');
    let anchor = Number(await readOptional(anchorPath));
    if (!anchor) {
      anchor = parts.find(part => part.name === startFile)?.stat.birthtimeMs
        ?? Number(session.name.slice(8, 21));
      if (!readOnly) await fs.writeFile(anchorPath, String(anchor));
    }
    const csv = await readOptional(path.join(directory, 'segments.csv'));
    overhead += Buffer.byteLength(csv) + String(anchor).length;
    const closed = new Map();
    let lastEnd = 0;
    for (const line of csv.split(/\r?\n/)) {
      const [name, begin, end] = line.split(',');
      const from = Number(begin);
      const to = Number(end);
      if (!partName.test(name) || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) continue;
      closed.set(name, { from, to });
      lastEnd = to;
    }

    for (const { file, name, stat } of parts) {
      const segment = closed.get(name);
      const start = anchor + (segment?.from ?? lastEnd) * 1000;
      const end = segment ? anchor + segment.to * 1000 : Math.max(start, stat.mtimeMs);
      clips.push({
        file, directory, start, end, size: stat.size,
        closed: Boolean(segment), writing: !segment && directory === active,
      });
    }
  }
  clips.sort((left, right) => left.start - right.start || left.file.localeCompare(right.file));
  return { clips, overhead };
}

export async function inventoryCameras(folder, active) {
  const root = await archivePath(folder);
  const archives = [];
  for (const entry of await filesOrEmpty(root)) {
    const match = /^camera-([0-9a-f-]{36})$/.exec(entry.name);
    if (!entry.isDirectory() || !match) continue;
    const archive = await inventory(folder, active, match[1]);
    archives.push(archive);
  }
  return {
    clips: archives.flatMap(archive => archive.clips).sort((a, b) => a.start - b.start || a.file.localeCompare(b.file)),
    overhead: archives.reduce((total, archive) => total + archive.overhead, 0),
  };
}

async function cleanSession(directory) {
  for (const name of ['anchor.txt', 'segments.csv']) await fs.rm(path.join(directory, name), { force: true });
  await fs.rmdir(directory).catch(error => {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  });
}

export function summarize({ clips, overhead }) {
  const usable = clips.filter(clip => clip.size > 0 && clip.end > clip.start);
  return {
    bytes: clips.reduce((total, clip) => total + clip.size, overhead),
    count: usable.length,
    durationMs: usable.reduce((total, clip) => total + clip.end - clip.start, 0),
    first: usable[0]?.start ?? null,
    last: usable.length ? usable.reduce((last, clip) => Math.max(last, clip.end), 0) : null,
  };
}

export async function rotate(archive, limit, recording, keep) {
  let { bytes } = summarize(archive);
  if (bytes <= limit) return;
  const target = limit - (recording ? Math.min(1_500_000, limit * 0.1) : 0);
  const affected = new Set();
  for (let index = 0; index < archive.clips.length && bytes > target;) {
    const clip = archive.clips[index];
    if (clip.writing || keep?.(clip)) {
      index++;
      continue;
    }
    await fs.unlink(clip.file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    affected.add(clip.directory);
    archive.clips.splice(index, 1);
    bytes -= clip.size;
  }
  for (const directory of affected) {
    if (directory !== recording && !archive.clips.some(clip => clip.directory === directory)) {
      await cleanSession(directory);
    }
  }
}

export async function snapshot(archive, start, end, cacheDirectory = os.tmpdir()) {
  const clips = archive.clips.filter(clip => clip.size >= 188 && clip.start < end
    && (clip.end > start || !clip.closed));
  const directory = await fs.mkdtemp(path.join(cacheDirectory, 'camera-export-'));
  const pending = [];
  try {
    for (const [index, clip] of clips.entries()) {
      clip.snapshot = `video-${index}.ts`;
      const copy = path.join(directory, clip.snapshot);
      if (!clip.writing) {
        try {
          await fs.link(clip.file, copy);
          continue;
        }
        catch (error) {
          if (!['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'EMLINK', 'UNKNOWN'].includes(error.code)) throw error;
        }
      }
      // An open handle survives circular deletion. Copy only the TS packets seen by the scan.
      pending.push({ handle: await fs.open(clip.file, 'r'), copy, size: clip.size - clip.size % 188 });
    }
    return { directory, clips, pending };
  } catch (error) {
    await Promise.allSettled(pending.map(item => item.handle.close()));
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function copyPending(pending, signal) {
  for (const { handle, copy, size } of pending) {
    await pipeline(handle.createReadStream({ start: 0, end: size - 1, autoClose: false }),
      createWriteStream(copy, { flags: 'wx' }), { signal });
    await handle.close();
  }
}

async function releaseSnapshot({ directory, clips, pending }) {
  await Promise.allSettled(pending.map(item => item.handle.close()));
  await Promise.allSettled(clips.map(clip => fs.rm(path.join(directory, clip.snapshot), { force: true })));
}

export async function playbackMp4(staged, signal) {
  const { directory, clips, pending } = staged;
  try {
    await copyPending(pending, signal);
    await runTool('ffmpeg', [
      '-hide_banner', '-v', 'error', '-nostdin', '-i', clips[0].snapshot,
      '-map', '0:v:0', '-c:v', 'copy', '-movflags', '+faststart', 'playback.mp4',
    ], { cwd: directory, signal });
    return path.join(directory, 'playback.mp4');
  } finally {
    await releaseSnapshot(staged);
  }
}

export async function exportMp4(staged, start, end, signal, reportProgress = () => {}, region) {
  const { directory, clips, pending } = staged;
  try {
    await copyPending(pending, signal);
    return await encodeMp4(directory, clips, start, end, signal, reportProgress, region);
  } finally {
    await releaseSnapshot(staged);
    await fs.rm(path.join(directory, 'index.ffconcat'), { force: true });
  }
}

async function encodeMp4(directory, clips, start, end, signal, reportProgress, region) {
  for (const clip of clips.filter(clip => !clip.closed)) {
    try {
      const seconds = Number(await runTool('ffprobe', [
        '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', clip.snapshot,
      ], { cwd: directory, signal }));
      clip.end = clip.start + (Number.isFinite(seconds) ? seconds * 1000 : 0);
    } catch (error) {
      if (signal.aborted) throw error;
      clip.end = clip.start;
    }
  }
  const chosen = clips.filter(clip => clip.start < end && clip.end > start && clip.end > clip.start);
  if (chosen.length === 0) return null;

  const manifest = ['ffconcat version 1.0'];
  let available = 0;
  let sourceSize = 0;
  const gaps = [];
  let coveredThrough = start;
  for (const clip of chosen) {
    manifest.push(`file ${clip.snapshot}`, `duration ${((clip.end - clip.start) / 1000).toFixed(6)}`);
    if (clip.start > coveredThrough) gaps.push({ start: coveredThrough, end: clip.start });
    const from = Math.max(coveredThrough, clip.start);
    const to = Math.min(end, clip.end);
    if (to > from) sourceSize += clip.size * (to - from) / (clip.end - clip.start);
    coveredThrough = Math.max(coveredThrough, to);
    available += Math.min(end, clip.end) - Math.max(start, clip.start);
  }
  if (coveredThrough < end) gaps.push({ start: coveredThrough, end });
  await fs.writeFile(path.join(directory, 'index.ffconcat'), manifest.join('\n') + '\n');
  const offset = (Math.max(0, start - chosen[0].start) / 1000).toFixed(3);
  const seconds = (available / 1000).toFixed(3);
  const totalMs = Math.round(available);
  let encodedMs = 0;
  let partialLine = '';
  const filter = region ? ['-vf', [
    `crop=w=trunc(iw*${region.size}/200)*2`,
    `h=trunc(ih*${region.size}/200)*2`,
    `x=trunc(iw*${region.x}/2)*2`,
    `y=trunc(ih*${region.y}/2)*2`,
    'keep_aspect=1',
  ].join(':')] : [];
  reportProgress({ stage: 'encoding', totalMs, encodedMs });
  await runTool('ffmpeg', [
    '-hide_banner', '-v', 'error', '-nostdin', '-nostats', '-stats_period', '0.5', '-progress', 'pipe:1',
    '-f', 'concat',
    '-i', 'index.ffconcat', '-ss', offset, '-t', seconds, '-map', '0:v:0',
    ...filter,
    '-c:v', 'libx264', '-threads', '4', '-preset', 'ultrafast', '-crf', '21',
    '-fps_mode', 'vfr', '-enc_time_base', '1:1000',
    '-movflags', '+faststart', 'export.mp4',
  ], {
    cwd: directory,
    signal,
    onStdout(chunk) {
      const lines = (partialLine + chunk).split('\n');
      partialLine = lines.pop();
      for (const line of lines) {
        const [key, value] = line.trim().split('=', 2);
        if (key === 'out_time_us' && Number.isFinite(Number(value))) {
          encodedMs = Math.min(totalMs, Math.max(encodedMs, Math.floor(Number(value) / 1000)));
        }
        if (key === 'progress' && value === 'continue') reportProgress({ stage: 'encoding', totalMs, encodedMs });
      }
    },
  });
  reportProgress({ stage: 'finishing' });
  const exported = Number(await runTool('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', 'export.mp4',
  ], { cwd: directory, signal }));
  if (!(exported > 0)) return null;
  const { size } = await fs.stat(path.join(directory, 'export.mp4'));
  return { available: Math.round(exported * 1000), size, sourceSize, gaps };
}
