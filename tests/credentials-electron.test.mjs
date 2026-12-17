import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

test('Electron безопасно сохраняет пароли двух камер и читает их после перезапуска', { timeout: 90000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'camera-credentials-test-'));
  try {
    const cameras = [
      { id: '11111111-1111-4111-8111-111111111111', name: 'A', url: 'rtsp://192.0.2.1:554/live/main', username: 'admin' },
      { id: '22222222-2222-4222-8222-222222222222', name: 'B', url: 'rtsp://192.0.2.2:554/live/main', username: 'admin' },
    ];
    await fs.writeFile(path.join(root, 'cameras.json'), JSON.stringify(cameras));
    await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify({
      url: cameras[0].url, username: 'admin', cameraId: cameras[0].id, folder: path.join(root, 'recordings'),
      maxBytes: 10_000_000, seconds: 5, preview: { width: 320, fps: 1 },
    }));
    const electron = process.env.TEST_ELECTRON_PATH || path.resolve('node_modules/electron/dist/electron.exe');
    async function run(phase) {
      const env = { ...process.env, CAMERA_DATA_DIR: root, CAMERA_PORT: '18818', CREDENTIAL_TEST_PHASE: phase };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(electron, [path.resolve('tests/credentials-electron-probe.cjs')], {
        env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { output += chunk; });
      const exit = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', resolve);
      });
      assert.equal(exit, 0, output);
      assert(output.includes(`CREDENTIAL_TEST_${phase}_OK`), output);
    }
    await run('save');
    await run('restore');
    await fs.writeFile(path.join(root, 'camera-credentials.bin'), 'broken-test-data');
    await run('damaged');
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
