import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

test('ожидающее расписание защищает выбранную камеру и папку записи', { timeout: 30000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'camera-schedule-test-'));
  let child;
  try {
    const id = '11111111-1111-4111-8111-111111111111';
    const other = '22222222-2222-4222-8222-222222222222';
    const cameras = [
      { id, name: 'A', url: 'rtsp://192.0.2.1:554/live/main', username: 'admin' },
      { id: other, name: 'B', url: 'rtsp://192.0.2.2:554/live/main', username: 'admin' },
    ];
    const settings = { folder: path.join(root, 'recordings'), url: cameras[0].url, username: 'admin', cameraId: id,
      maxBytes: 10_000_000, seconds: 5, preview: { width: 320, fps: 1 } };
    await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify(settings));
    await fs.writeFile(path.join(root, 'cameras.json'), JSON.stringify(cameras));
    await fs.writeFile(path.join(root, 'schedule.json'), JSON.stringify({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', phase: 'scheduled', start: Date.now() + 3600000,
      end: Date.now() + 7200000, folderName: 'planned', key: 'fixture', rate: 1, total: 1, required: 1,
    }));
    child = spawn(process.execPath, ['server.mjs', '--demo'], {
      env: { ...process.env, CAMERA_DATA_DIR: root, CAMERA_PORT: '18819' }, windowsHide: true, stdio: 'ignore',
    });
    const url = 'http://127.0.0.1:18819';
    let response;
    for (let i = 0; i < 80; i++) {
      try { response = await fetch(url + '/api/state'); break; } catch { await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    const state = await response.json();
    assert.equal(state.schedule.phase, 'scheduled');
    const post = (route, body) => fetch(url + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post('/api/camera/switch', { id: other })).status, 409);
    assert.equal((await post('/api/settings', { ...settings, url: cameras[1].url, cameraId: other, password: '' })).status, 409);
    assert.equal((await post('/api/settings', { ...settings, folder: path.join(root, 'other'), password: '' })).status, 409);
    assert.equal((await post('/api/settings', { ...settings, maxBytes: 20_000_000, password: '' })).status, 200);
  } finally {
    if (child) {
      child.kill();
      if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve));
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
