import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inventory, inventoryCameras, newSession, rotate, summarize } from '../archive.mjs';

const cameraA = '11111111-1111-4111-8111-111111111111';
const cameraB = '22222222-2222-4222-8222-222222222222';

async function clip(folder, cameraId, anchor, id, byte) {
  const directory = await newSession(folder, id, cameraId);
  const file = path.join(directory, 'part-000000000.ts');
  await fs.writeFile(file, Buffer.alloc(188 * 20, byte));
  await fs.writeFile(path.join(directory, 'anchor.txt'), String(anchor));
  await fs.writeFile(path.join(directory, 'segments.csv'), 'part-000000000.ts,0,10\n');
  return file;
}

test('камерам доступны только свои файлы, общий лимит удаляет старейший, старый архив сохранён', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'camera-archive-test-'));
  try {
    const old = await clip(root, null, 1000000000000, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1);
    const first = await clip(root, cameraA, 1000000010000, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 2);
    const second = await clip(root, cameraB, 1000000020000, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 3);
    assert.deepEqual((await inventory(root, undefined, cameraA)).clips.map(c => c.file), [first]);
    assert.deepEqual((await inventory(root, undefined, cameraB)).clips.map(c => c.file), [second]);
    assert.deepEqual((await inventory(root, undefined, null, true)).clips.map(c => c.file), [old]);
    const all = await inventoryCameras(root);
    assert.deepEqual(all.clips.map(c => c.file), [first, second]);
    const limit = summarize(all).bytes - 188;
    await rotate(all, limit, null);
    assert.equal(await fs.stat(first).then(() => true, () => false), false);
    assert.equal((await fs.readFile(second))[0], 3);
    assert.equal((await fs.readFile(old))[0], 1);
    assert(summarize(await inventoryCameras(root)).bytes <= limit);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('чтение старого архива не создаёт служебные файлы и не удаляет старые папки', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'camera-legacy-test-'));
  try {
    const file = await clip(root, null, 1000000000000, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1);
    const folder = path.dirname(file);
    await fs.rm(path.join(folder, 'anchor.txt'));
    const empty = await newSession(root, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', null);
    await inventory(root, undefined, null, true);
    assert.equal(await fs.stat(path.join(folder, 'anchor.txt')).then(() => true, () => false), false);
    assert.equal((await fs.stat(empty)).isDirectory(), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
