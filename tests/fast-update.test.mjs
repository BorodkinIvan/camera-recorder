import test from 'node:test';
import assert from 'node:assert/strict';
import { isOlderVersion, readUpdateBases } from '../build/fast-update.mjs';

test('выбор предыдущих выпусков учитывает числовой порядок версий', () => {
  assert.equal(isOlderVersion('1.1.9', '1.1.13'), true);
  assert.equal(isOlderVersion('1.0.99', '1.1.0'), true);
  assert.equal(isOlderVersion('1.1.13', '1.1.13'), false);
  assert.equal(isOlderVersion('1.1.14', '1.1.13'), false);
  assert.equal(isOlderVersion('1.1.01', '1.1.13'), false);
  assert.equal(isOlderVersion('1.1.10-rc1', '1.1.13'), false);
});

test('обнаружение баз пропускает черновики, будущие выпуски и отсутствующие суммы', async () => {
  const originalFetch = globalThis.fetch;
  const originalConfig = process.env.CAMERA_UPDATE_FROM;
  delete process.env.CAMERA_UPDATE_FROM;
  try {
    const release = (tag_name, extra = {}) => ({ tag_name, draft: false, prerelease: false,
      assets: [{ name: 'SHA256SUMS.txt' }], ...extra });
    globalThis.fetch = async url => {
      if (String(url).includes('/repos/')) return { ok: true, json: async () => [
        release('v1.1.12'), release('v1.1.10'), release('v1.1.10'), release('v1.1.13'),
        release('v1.1.9', { prerelease: true }), release('v1.1.8', { draft: true }),
        release('v1.1.7', { assets: [] }), release('not-a-version'),
      ] };
      if (String(url).includes('/v1.1.10/')) return { ok: false, status: 404 };
      return { ok: true, text: async () => `${'a'.repeat(64)}  CameraRecorder-win7-win8-x64.7z\n` };
    };
    const bases = await readUpdateBases('1.1.13', 'https://example.test/releases/download');
    assert.deepEqual(bases.map(base => base.version), ['1.1.12']);
    assert.equal(bases[0].hashes.get('CameraRecorder-win7-win8-x64.7z'), 'a'.repeat(64));
  } finally {
    globalThis.fetch = originalFetch;
    if (originalConfig === undefined) delete process.env.CAMERA_UPDATE_FROM;
    else process.env.CAMERA_UPDATE_FROM = originalConfig;
  }
});

test('поиск баз учитывает следующие страницы GitHub и сообщает об ошибке списка выпусков', async () => {
  const originalFetch = globalThis.fetch;
  const originalConfig = process.env.CAMERA_UPDATE_FROM;
  delete process.env.CAMERA_UPDATE_FROM;
  try {
    globalThis.fetch = async url => {
      const request = String(url);
      const page = new URL(request).searchParams.get('page');
      if (page === '1') return { ok: true, json: async () => Array.from({ length: 100 }, () => ({ draft: true })) };
      if (page === '2') return { ok: true, json: async () => [{ tag_name: 'v1.1.1', draft: false,
        prerelease: false, assets: [{ name: 'SHA256SUMS.txt' }] }] };
      return { ok: true, text: async () => `${'b'.repeat(64)}  package.7z\n` };
    };
    assert.deepEqual((await readUpdateBases('1.1.13', 'https://example.test/releases/download')).map(x => x.version), ['1.1.1']);
    globalThis.fetch = async () => ({ ok: false, status: 503 });
    await assert.rejects(readUpdateBases('1.1.13', 'https://example.test/releases/download'), /Could not list previous releases/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalConfig === undefined) delete process.env.CAMERA_UPDATE_FROM;
    else process.env.CAMERA_UPDATE_FROM = originalConfig;
  }
});
