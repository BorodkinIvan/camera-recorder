const { app, safeStorage } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');

app.whenReady().then(async () => {
  assert(safeStorage.isEncryptionAvailable());
  assert.equal(typeof [].findLast, 'function');
  assert.equal(typeof AbortSignal.timeout, 'function');
  const server = await import('../server.mjs');
  const api = (endpoint, payload) => new Promise((resolve, reject) => {
    const request = http.request(server.origin + endpoint, payload === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
    }, response => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { raw += chunk; });
      response.on('end', () => {
        try {
          const body = JSON.parse(raw);
          assert.equal(response.statusCode, 200, body.message);
          resolve(body);
        } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.end(payload === undefined ? undefined : JSON.stringify(payload));
  });
  const one = '11111111-1111-4111-8111-111111111111';
  const two = '22222222-2222-4222-8222-222222222222';
  const secretA = 'test-secret-one-9852';
  const secretB = 'test-secret-two-7261';
  const current = await api('/api/state');
  if (process.env.CREDENTIAL_TEST_PHASE === 'save') {
    assert.equal(current.passwordSet, false);
    await api('/api/settings', { ...current.settings, cameraId: one, password: secretA });
    const requested = await api('/api/camera/switch', { id: two });
    assert.equal(requested.passwordRequired, true);
    await api('/api/camera/switch', { id: two, password: secretB });
    const switched = await api('/api/camera/switch', { id: one });
    assert.equal(switched.state.passwordSet, true);
    const encrypted = await fs.readFile(path.join(process.env.CAMERA_DATA_DIR, 'camera-credentials.bin'));
    assert(!encrypted.includes(Buffer.from(secretA)) && !encrypted.includes(Buffer.from(secretB)));
    assert(encrypted.length > 0);
  } else if (process.env.CREDENTIAL_TEST_PHASE === 'restore') {
    assert.equal(current.credentialsIssue, '');
    assert.equal(current.settings.cameraId, one);
    assert.equal(current.passwordSet, true);
    const switched = await api('/api/camera/switch', { id: two });
    assert.equal(switched.state.passwordSet, true);
    assert.equal(switched.state.settings.cameraId, two);
    const back = await api('/api/camera/switch', { id: one });
    assert.equal(back.state.passwordSet, true);
  } else {
    assert(current.credentialsIssue);
    await api('/api/settings', { ...current.settings, password: secretA });
    assert.deepEqual(await fs.readFile(path.join(process.env.CAMERA_DATA_DIR, 'camera-credentials.bin')), Buffer.from('broken-test-data'));
  }
  await server.shutdown();
  console.log(`CREDENTIAL_TEST_${process.env.CREDENTIAL_TEST_PHASE}_OK`);
  app.exit(0);
}).catch(error => {
  console.error(error.stack || error.message);
  app.exit(1);
});
