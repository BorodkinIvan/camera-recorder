// Run after build:release. Uses isolated installations and a unique HKCU test key.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

if (process.platform !== 'win32') throw new Error('This installer test requires Windows.');
const version = JSON.parse(await fs.readFile('package.json', 'utf8')).version;
const staging = path.resolve('.build-cache', `release-${version}`);
const output = path.resolve('dist', `release-${version}`);
const sevenZip = path.resolve('node_modules/electron-winstaller/vendor/7z.exe');
const makensis = path.join(staging, 'nsis-3.0.4.1', 'Bin', 'makensis.exe');
const plugins = path.join(staging, 'nsis-resources-3.4.1', 'plugins', 'x86-unicode');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'camera-update-smoke-'));
const unique = randomUUID();
const registry = `Software\\CameraRecorderTests\\${unique}`;

function run(file, args, env = process.env) {
  const result = spawnSync(file, args, { env, windowsHide: true, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(file)} failed (${result.status}): ${result.stderr || result.stdout}`);
}
async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function files(folder, relative = '') {
  const output = [];
  for (const entry of await fs.readdir(path.join(folder, relative), { withFileTypes: true })) {
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) output.push(...await files(folder, name));
    else if (entry.isFile()) output.push(name);
    else throw new Error(`Unexpected test file: ${name}`);
  }
  return output.sort();
}

try {
  const setup = await fs.readFile('build/setup.nsi', 'utf8');
  const checkMacro = setup.slice(setup.indexOf('!macro CheckHash'), setup.indexOf('!macro DownloadArchive'));
  assert(checkMacro.includes('StdUtils::HashFile'));
  const originalCatalog = await fs.readFile(process.env.CAMERA_SMOKE_CATALOG || path.join(staging, 'fast-catalog.nsh'), 'utf8');
  const variants = [
    { id: 'modern', label: 'win10-win11', media: 'ffmpeg-9.0.2-essentials_build', legacy: false },
    { id: 'legacy', label: 'win7-win8', media: 'ffmpeg-7.0-essentials_build', legacy: true },
  ].filter(item => !process.env.CAMERA_SMOKE_VARIANT || item.id === process.env.CAMERA_SMOKE_VARIANT);
  const bases = process.env.CAMERA_SMOKE_BASES?.split(',') ?? ['1.1.10', '1.1.12'];
  if (bases.some(base => !/^\d+\.\d+\.\d+$/.test(base))) throw new Error('Invalid smoke-test base version.');
  for (const variant of variants) {
    for (const base of bases) {
      const work = path.join(root, `${variant.id}-${base}`);
      const built = path.join(staging, `update-${variant.id}-${base}`);
      const oldDir = (await fs.readdir(built)).find(name => /^base-[0-9a-f]{12}$/.test(name));
      assert(oldDir, `Missing extracted base ${variant.id} ${base}`);
      const install = path.join(work, 'install');
      const payload = path.join(work, 'payload');
      await fs.mkdir(work, { recursive: true });
      await fs.cp(path.join(built, oldDir), install, { recursive: true });
      await fs.mkdir(path.join(install, 'resources', 'ffmpeg'), { recursive: true });
      for (const name of ['ffmpeg.exe', 'ffprobe.exe', 'LICENSE']) {
        const source = name === 'LICENSE' ? path.join(built, variant.media, name) : path.join(built, variant.media, 'bin', name);
        await fs.copyFile(source, path.join(install, 'resources', 'ffmpeg', name));
      }
      await fs.mkdir(path.join(install, 'Recordings'), { recursive: true });
      const sentinel = path.join(install, 'Recordings', 'archive-sentinel.ts');
      await fs.writeFile(sentinel, 'archive must remain unchanged');
      await fs.mkdir(payload);
      const archive = path.join(output, `CameraRecorder-update-from-${base}-${variant.label}-x64.7z`);
      run(sevenZip, ['x', '-y', `-o${payload}`, archive]);

      // Exercise the real legacy NSIS branch on a modern test machine without changing the shipped catalog.
      const catalog = path.join(work, 'catalog.nsh');
      await fs.writeFile(catalog, variant.legacy
        ? originalCatalog.replace('${If} ${AtLeastWin10}', '${If} 1 == 0') : originalCatalog);
      const resultFile = path.join(work, 'result.txt');
      const exe = path.join(work, 'test.exe');
      const script = path.join(work, 'test.nsi');
      const nsi = [
        'Unicode true', 'RequestExecutionLevel user', 'SilentInstall silent', 'Name "Camera recorder test"',
        `OutFile "${exe}"`, '!include "LogicLib.nsh"', '!include "FileFunc.nsh"', '!include "WinVer.nsh"',
        `!addplugindir /x86-unicode "${plugins}"`, `!define CAMERA_UNINSTALL_KEY "${registry}"`,
        `!define FAST_CATALOG_INCLUDE "${catalog}"`,
        ...['FastMode', 'FastKind', 'FastURL', 'FastHash', 'FastInstallKiB', 'FastTemporaryKiB', 'FastResult', 'UpdateStage'].map(v => `Var ${v}`),
        checkMacro, `!include "${path.resolve('build/fast-update.nsh')}"`,
        'Function SetPackageSize', 'FunctionEnd',
        'Section', `  StrCpy $INSTDIR "${install}"`,
        '  ReadEnvStr $0 "CAMERA_SMOKE_VERSION"', '  WriteRegStr HKCU "${CAMERA_UNINSTALL_KEY}" "DisplayVersion" "$0"',
        '  ReadEnvStr $0 "CAMERA_SMOKE_WRONG_PATH"', '  ${If} $0 == "1"',
        '    WriteRegStr HKCU "${CAMERA_UNINSTALL_KEY}" "InstallLocation" "$INSTDIR\\other"',
        '  ${Else}', '    WriteRegStr HKCU "${CAMERA_UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"', '  ${EndIf}',
        '  StrCpy $FastResult 0', '  Call SelectPackage',
        '  ${If} $FastMode == 1', '    ReadEnvStr $0 "CAMERA_SMOKE_APPLY"', '    ${If} $0 == "1"',
        '      InitPluginsDir', '      SetOutPath "$PLUGINSDIR\\update"', `      File /r "${payload}\\*"`,
        '      Call ApplyFastUpdate', '    ${EndIf}', '  ${EndIf}',
        `  FileOpen $0 "${resultFile}" w`, '  FileWrite $0 "$FastKind|$FastMode|$FastResult"', '  FileClose $0',
        '  DeleteRegKey HKCU "${CAMERA_UNINSTALL_KEY}"', 'SectionEnd', '',
      ].join('\n');
      await fs.writeFile(script, nsi);
      run(makensis, ['/INPUTCHARSET', 'UTF8', script]);
      async function invoke(selected, apply, wrongPath = false) {
        run(exe, [], { ...process.env, CAMERA_SMOKE_VERSION: selected, CAMERA_SMOKE_APPLY: apply ? '1' : '0',
          CAMERA_SMOKE_WRONG_PATH: wrongPath ? '1' : '0' });
        return (await fs.readFile(resultFile, 'utf8')).split('|');
      }
      assert.deepEqual(await invoke('0.0.1', false), ['', '0', '0'], 'unknown version must use full package');
      assert.deepEqual(await invoke(base, false, true), ['', '0', '0'], 'wrong install path must use full package');
      const tampered = path.join(install, 'LICENSE.electron.txt');
      await fs.appendFile(tampered, '\nmodified for test');
      assert.deepEqual(await invoke(base, false), [`${variant.id}_${base.replaceAll('.', '_')}`, '0', '0'], 'modified files must use full package');
      await fs.copyFile(path.join(built, oldDir, 'LICENSE.electron.txt'), tampered);
      assert.deepEqual(await invoke(base, true), [`${variant.id}_${base.replaceAll('.', '_')}`, '1', '1'], 'compatible files must receive the patch');
      const target = path.join(staging, variant.id, 'win-unpacked');
      for (const name of await files(target)) assert.equal(await digest(path.join(install, name)), await digest(path.join(target, name)), name);
      assert.equal(await fs.readFile(sentinel, 'utf8'), 'archive must remain unchanged');
      console.log(`OK ${variant.label}: ${base} -> ${version}; mismatch fallback; archive preserved`);
    }
  }
} finally {
  spawnSync('reg.exe', ['DELETE', `HKCU\\${registry}`, '/f'], { windowsHide: true, stdio: 'ignore' });
  const actual = await fs.realpath(root).catch(() => '');
  const prefix = path.join(await fs.realpath(os.tmpdir()), 'camera-update-smoke-');
  if (actual && actual.startsWith(prefix)) await fs.rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
