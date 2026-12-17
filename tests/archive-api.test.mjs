import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { newSession } from '../archive.mjs';

const cameraA = '11111111-1111-4111-8111-111111111111';
const cameraB = '22222222-2222-4222-8222-222222222222';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('архивы камер и старый архив изолированы при просмотре и после привязки', { timeout: 60000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'camera-api-test-'));
  const folder = path.join(root, 'recordings');
  const data = path.join(root, 'profile');
  const port = 18817;
  let child;
  try {
    await fs.mkdir(data, { recursive: true });
    const cameras = [
      { id: cameraA, name: 'A', url: 'rtsp://192.0.2.1:554/live/main', username: 'admin' },
      { id: cameraB, name: 'B', url: 'rtsp://192.0.2.2:554/live/main', username: 'admin' },
    ];
    await fs.writeFile(path.join(data, 'cameras.json'), JSON.stringify(cameras));
    await fs.writeFile(path.join(data, 'settings.json'), JSON.stringify({
      folder, url: cameras[0].url, username: 'admin', cameraId: cameraA,
      maxBytes: 10_000_000, seconds: 5, preview: { width: 320, fps: 1 },
    }));
    const base = Date.parse('2026-12-10T09:00:00Z');
    async function addClip(camera, id, offset, color) {
      const directory = await newSession(folder, id, camera);
      const name = 'part-000000000.ts';
      const file = path.join(directory, name);
      execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=${color}:size=160x90:rate=5`,
        '-t', '2', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-f', 'mpegts', file], { windowsHide: true });
      await fs.writeFile(path.join(directory, 'anchor.txt'), String(base + offset));
      await fs.writeFile(path.join(directory, 'segments.csv'), `${name},0,2\n`);
      return { file, id: `${path.basename(directory)}/${name}` };
    }
    const old = await addClip(null, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 0, 'blue');
    const a = await addClip(cameraA, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 10_000, 'red');
    const b = await addClip(cameraB, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 20_000, 'green');
    const oldBefore = await fs.readFile(old.file);
    child = spawn(process.execPath, ['server.mjs', '--demo'], {
      env: { ...process.env, CAMERA_DATA_DIR: data, CAMERA_PORT: String(port) }, windowsHide: true, stdio: 'ignore',
    });
    const rootUrl = `http://127.0.0.1:${port}`;
    async function api(url, payload) {
      const response = await fetch(rootUrl + url, payload === undefined ? undefined : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      const result = await response.json();
      assert.equal(response.status, 200, result.message);
      return result;
    }
    let state;
    for (let i = 0; i < 80; i++) {
      try { state = await api('/api/state'); break; } catch { await pause(100); }
    }
    assert(state);
    assert.equal(state.legacyBinding.pending, true);
    assert.equal(state.legacyStorage.count, 1);
    const replacement = await fetch(rootUrl + '/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...state.settings, url: cameras[1].url, password: '' }),
    });
    assert.equal(replacement.status, 409);
    assert.equal((await api('/api/state')).settings.url, cameras[0].url);
    assert.deepEqual((await api('/api/archive/day?date=2026-12-10')).segments.map(x => x.id), [a.id]);
    assert.deepEqual((await api('/api/archive/day?date=2026-12-10&scope=legacy')).segments.map(x => x.id), [old.id]);
    await api('/api/archive/bind-legacy', { cameraId: cameraB });
    assert.deepEqual((await api('/api/archive/day?date=2026-12-10')).segments.map(x => x.id), [a.id]);
    await api('/api/camera/switch', { id: cameraB });
    assert.deepEqual((await api('/api/archive/day?date=2026-12-10')).segments.map(x => x.id), [old.id, b.id]);
    const oldPlayback = await fetch(rootUrl + '/api/archive/video?id=' + encodeURIComponent(old.id));
    assert.equal(oldPlayback.status, 200);
    await oldPlayback.arrayBuffer();
    await api('/api/archive/bind-legacy', { cameraId: '' });
    assert.deepEqual((await api('/api/archive/day?date=2026-12-10')).segments.map(x => x.id), [b.id]);
    const detachedPlayback = await fetch(rootUrl + '/api/archive/video?id=' + encodeURIComponent(old.id));
    assert.equal(detachedPlayback.status, 404);
    const inaccessible = await fetch(rootUrl + '/api/archive/video?id=' + encodeURIComponent(a.id));
    assert.equal(inaccessible.status, 404);
    const request = await fetch(rootUrl + '/api/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ start: base - 1000, end: base + 30_000, scope: 'camera' }),
    });
    assert.equal(request.status, 202);
    const { id } = await request.json();
    for (let i = 0; i < 100; i++) {
      state = await api('/api/state');
      if (state.export?.state !== 'working') break;
      await pause(100);
    }
    assert.equal(state.export?.state, 'ready', state.export?.message);
    const download = await fetch(rootUrl + '/api/download?id=' + encodeURIComponent(id));
    assert.equal(download.status, 200);
    const result = path.join(root, 'export.mp4');
    await fs.writeFile(result, Buffer.from(await download.arrayBuffer()));
    const pixel = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', result,
      '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { windowsHide: true });
    assert(pixel[1] > pixel[0] + 30 && pixel[1] > pixel[2] + 30, `В выгрузке другой источник: ${[...pixel]}`);
    await api('/api/record', { enabled: true });
    const switchingWhileRecording = await fetch(rootUrl + '/api/camera/switch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: cameraA }),
    });
    assert.equal(switchingWhileRecording.status, 409);
    assert.equal((await api('/api/state')).settings.cameraId, cameraB);
    await api('/api/record', { enabled: false });
    assert.deepEqual(await fs.readFile(old.file), oldBefore);
    const saved = JSON.parse(await fs.readFile(path.join(data, 'legacy-archive-bindings.json'), 'utf8'));
    assert.deepEqual(Object.values(saved), ['']);
  } finally {
    if (child) {
      child.kill();
      if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve));
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
