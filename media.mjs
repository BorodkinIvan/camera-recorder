import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function mediaExecutable(name) {
  const directory = process.env.CAMERA_FFMPEG_DIR;
  return directory ? path.join(directory, name + (process.platform === 'win32' ? '.exe' : '')) : name;
}

export function cameraInput(settings, password, demo) {
  if (demo) return ['-re', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=20'];
  const url = new URL(settings.url);
  url.username = encodeURIComponent(settings.username);
  url.password = encodeURIComponent(password);
  return ['-rtsp_transport', 'tcp', '-timeout', '8000000',
    '-analyzeduration', '1200000', '-probesize', '2000000', '-i', url.href];
}

export function capture(input, { cwd, seconds, width, fps, demo, onFrame }) {
  // The checked RedLine stream has a roughly two-second keyframe interval.
  const nativeSegmentHeadroom = 2.1;
  const archiveOutput = seconds ? [
    '-map', '0:v:0',
    ...(demo ? [
      '-c:v', 'libx264', '-threads', '4', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-force_key_frames', `expr:gte(t,n_forced*${seconds})`,
    ] : ['-c:v', 'copy']),
    '-f', 'segment', '-segment_time', demo ? String(seconds) : (seconds - nativeSegmentHeadroom).toFixed(1),
    '-reset_timestamps', '1',
    '-segment_format', 'mpegts', '-segment_list_type', 'csv', '-segment_list', 'segments.csv',
    '-segment_format_options', 'mpegts_flags=+resend_headers', 'part-%09d.ts',
  ] : [];
  const jpegOutput = [
    '-map', '0:v:0', '-vf', `fps=${fps},scale='min(${width},iw)':-2`,
    '-c:v', 'mjpeg', '-threads', '1', '-q:v', '5', '-f', 'image2pipe', 'pipe:1',
  ];
  const child = spawn(mediaExecutable('ffmpeg'), [
    '-hide_banner', '-loglevel', 'error', '-filter_threads', '2',
    ...input, ...archiveOutput, ...jpegOutput,
  ], { cwd, windowsHide: true });

  let bytes = Buffer.alloc(0);
  let error = '';
  let spawnError = false;
  child.stdin.on('error', () => {});
  child.on('error', () => { spawnError = true; });
  child.stderr.on('data', chunk => { error = (error + chunk.toString()).slice(-4096); });
  child.stdout.on('data', chunk => {
    bytes = Buffer.concat([bytes, chunk]);
    while (bytes.length > 1) {
      const start = bytes.indexOf(jpegStart);
      if (start < 0) {
        bytes = bytes.subarray(-1);
        break;
      }
      const end = bytes.indexOf(jpegEnd, start + 2);
      if (end < 0) {
        bytes = bytes.subarray(start);
        if (bytes.length > 2_000_000) bytes = Buffer.alloc(0);
        break;
      }
      onFrame(bytes.subarray(start, end + 2));
      bytes = bytes.subarray(end + 2);
    }
  });

  const done = new Promise(resolve => child.once('close', () => {
    if (spawnError) resolve('FFmpeg не найден. Проверьте, что он доступен через PATH.');
    else if (/401 Unauthorized|403 Forbidden/i.test(error)) resolve('Камера отклонила логин или пароль.');
    else if (/404 Not Found|400 Bad Request|Invalid data found/i.test(error)) resolve('Камера не открыла RTSP-путь. Проверьте адрес потока.');
    else if (/No space|Disk full|Error opening output|Permission denied/i.test(error)) resolve('Ошибка записи на диск. Проверьте место и доступ к папке.');
    else resolve('Нет видеопотока. Проверьте доступность камеры и RTSP-адрес.');
  }));
  return {
    done,
    async stop() {
      const force = setTimeout(() => child.kill(), 3000);
      child.stdin.write('q\n');
      try { await done; } finally { clearTimeout(force); }
    },
  };
}

const jpegStart = Buffer.from([0xff, 0xd8]);
const jpegEnd = Buffer.from([0xff, 0xd9]);

export async function measureRecording(file) {
  const output = await runTool('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-read_intervals', '%+#150',
    '-show_packets', '-show_streams', '-show_entries', 'stream=codec_name,width,height:packet=pts_time,size',
    '-of', 'json=compact=1', '-i', file,
  ], { signal: AbortSignal.timeout(3500), outputLimit: 131_072 });
  const { streams, packets = [] } = JSON.parse(output);
  const video = streams?.[0];
  if (!video?.codec_name || !(video.width > 0 && video.height > 0)) return null;

  const timestamps = new Set();
  let bytes = 0;
  for (const packet of packets) {
    const time = Number(packet.pts_time);
    const size = Number(packet.size);
    if (!Number.isFinite(time) || !(size > 0)) continue;
    timestamps.add(time);
    bytes += size;
  }
  const duration = Math.max(...timestamps) - Math.min(...timestamps);
  if (duration < 1 || !Number.isFinite(duration)) return null;
  const fps = (timestamps.size - 1) / duration;
  const bitrate = bytes * 8 / (duration + 1 / fps);
  return { codec: video.codec_name, width: video.width, height: video.height, fps, bitrate };
}

export async function measureDiskRate(input, demo) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'camera-rate-'));
  const sample = path.join(directory, 'sample.ts');
  const signal = AbortSignal.timeout(20_000);
  try {
    await runTool('ffmpeg', [
      '-hide_banner', '-v', 'error', '-nostdin', ...input, '-t', '6', '-map', '0:v:0',
      '-c:v', demo ? 'libx264' : 'copy', ...(demo ? ['-threads', '4', '-preset', 'ultrafast'] : []),
      '-f', 'mpegts', sample,
    ], { signal });
    const seconds = Number(await runTool('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', sample,
    ], { signal }));
    const { size } = await fs.stat(sample);
    if (!(seconds >= 1) || !size) throw new Error('В пробе недостаточно видео.');
    return size * 3600 / seconds;
  } finally {
    await fs.rm(sample, { force: true });
    await fs.rmdir(directory);
  }
}

export function runTool(command, args, { outputLimit = 8192, onStdout, ...options } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(mediaExecutable(command), args, { windowsHide: true, ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let error = '';
    child.stdout.on('data', chunk => {
      const value = chunk.toString();
      output = (output + value).slice(-outputLimit);
      onStdout?.(value);
    });
    child.stderr.on('data', chunk => { error = (error + chunk.toString()).slice(-8192); });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(output) : reject(new Error(error || `${command}: ${code}`)));
  });
}
