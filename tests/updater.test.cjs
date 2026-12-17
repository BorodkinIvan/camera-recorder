const test = require('node:test');
const assert = require('node:assert/strict');
const { selectInstaller } = require('../desktop/updates.cjs');

test('updater предпочитает установщик с версией и принимает прежнее имя', () => {
  const tag_name = 'v1.1.10';
  const base = 'https://github.com/BorodkinIvan/camera-recorder/releases/download/v1.1.10/';
  const asset = name => ({ name, browser_download_url: base + name });
  const alias = asset('CameraRecorder-Setup.exe');
  const versioned = asset('CameraRecorder-Setup-1.1.10.exe');
  assert.equal(selectInstaller({ tag_name, assets: [alias, versioned] }, '1.1.9').url, versioned.browser_download_url);
  assert.equal(selectInstaller({ tag_name, assets: [alias] }, '1.1.9').url, alias.browser_download_url);
  assert.equal(selectInstaller({ tag_name, assets: [{ ...versioned, browser_download_url: 'https://invalid.example/' }] }, '1.1.9'), null);
  assert.equal(selectInstaller({ tag_name, assets: [versioned] }, '1.1.10'), null);
});
