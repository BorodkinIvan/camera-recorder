const { get } = require('node:https');

const project = 'BorodkinIvan/camera-recorder';
const latestRelease = `https://api.github.com/repos/${project}/releases/latest`;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function parseVersion(value) {
  const parts = versionPattern.exec(value)?.slice(1).map(Number);
  return parts?.every(Number.isSafeInteger) ? parts : null;
}

function selectInstaller(release, installed) {
  const version = /^v(.+)$/.exec(release?.tag_name)?.[1];
  const available = parseVersion(version);
  const current = parseVersion(installed);
  if (!available || !current || release.draft || release.prerelease) return null;
  const difference = available.map((part, index) => part - current[index]).find(part => part !== 0);
  if (!(difference > 0)) return null;
  for (const installerName of [`CameraRecorder-Setup-${version}.exe`, 'CameraRecorder-Setup.exe']) {
    const url = `https://github.com/${project}/releases/download/v${version}/${installerName}`;
    if (release.assets?.some(asset => asset.name === installerName && asset.browser_download_url === url)) return { version, url };
  }
  return null;
}

async function installerUpdate(installed) {
  const release = await new Promise(resolve => {
    const request = get(latestRelease, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'CameraRecorder' },
    }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        resolve(null);
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        body += chunk;
        if (body.length > 256_000) request.destroy();
      });
      response.on('error', () => resolve(null));
      response.on('end', () => {
        try { resolve(JSON.parse(body)); } catch { resolve(null); }
      });
    });
    const timeout = setTimeout(() => request.destroy(new Error('Update check timed out')), 5000);
    request.on('close', () => clearTimeout(timeout));
    request.on('error', () => resolve(null));
  });
  return selectInstaller(release, installed);
}

module.exports = { installerUpdate, selectInstaller };
