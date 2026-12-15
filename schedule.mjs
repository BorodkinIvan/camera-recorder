import { promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

export const hourMs = 3_600_000;
const lastPlanDate = Date.parse('9999-12-31T23:59:59.999+03:00');

export function openPlan(plan) {
  return plan?.phase === 'scheduled' || plan?.phase === 'recording';
}

export function defaultPlanFolder(start) {
  const [day, clock] = new Date(start + 3 * hourMs).toISOString().slice(0, 19).split('T');
  return `Запись ${day} ${clock.replaceAll(':', '-')}`;
}

export function planRange(body, now = Date.now()) {
  const { start, end, hours, folderName } = body ?? {};
  const begins = start === null ? now : start;
  const ends = start === null && Number.isInteger(hours) && hours >= 1 && hours <= 8
    ? now + hours * hourMs : end;
  if (!Number.isSafeInteger(begins) || !Number.isSafeInteger(ends) || ends > lastPlanDate) {
    throw new Error('Укажите дату и время начала и окончания.');
  }
  if (begins < now) throw new Error('Начало уже прошло. Выберите будущее время или «Сейчас».');
  if (ends <= begins) throw new Error('Окончание должно быть позже начала.');
  const name = typeof folderName === 'string' ? folderName.trim() : folderName;
  return { start: begins, end: ends, folderName: safeFolderName(name === '' || name == null ? defaultPlanFolder(begins) : name) };
}

function safeFolderName(name) {
  if (name === null) return null;
  if (typeof name !== 'string') throw new Error('Введите название отдельной папки.');
  const folder = name.trim();
  if (!folder || folder.length > 100 || /[<>:"/\\|?*\x00-\x1f]/.test(folder) || folder.endsWith('.')
    || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\s*\.|$)/i.test(folder)
    || folder.toLowerCase() === 'camera archive') {
    throw new Error('Введите допустимое название папки без пути.');
  }
  return folder;
}

export async function planDestination(base, folderName, create = false) {
  if (folderName === null) return base;
  const folder = path.join(base, safeFolderName(folderName));
  if (create) await fs.mkdir(base, { recursive: true });
  const stat = await fs.lstat(folder).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
    throw new Error('Указанное название занято файлом или ссылкой. Выберите другое.');
  }
  if (create && !stat) await fs.mkdir(folder);
  return folder;
}

export async function freeDiskBytes(folder) {
  let existing = folder;
  for (;;) {
    try {
      if (!fs.statfs && process.platform === 'win32') {
        await fs.stat(existing);
        return legacyWindowsFreeBytes(existing);
      }
      const stats = await fs.statfs(existing, { bigint: true });
      return Number(stats.bavail * stats.bsize);
    } catch (error) {
      // A new recording folder uses the same volume as its nearest existing parent.
      const parent = path.dirname(existing);
      if (error.code !== 'ENOENT' || parent === existing) throw error;
      existing = parent;
    }
  }
}

const legacyDiskCommand = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -Namespace CameraRecorder -Name Disk -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode, SetLastError = true)]
public static extern bool GetDiskFreeSpaceEx(string path, out ulong available, out ulong total, out ulong free);
'@
$available = $total = $free = [UInt64]0
if (![CameraRecorder.Disk]::GetDiskFreeSpaceEx($env:CAMERA_DISK_QUERY_PATH, [ref]$available, [ref]$total, [ref]$free)) { exit 1 }
[Console]::WriteLine($available.ToString([Globalization.CultureInfo]::InvariantCulture))
`;

async function legacyWindowsFreeBytes(folder) {
  const helper = path.join(path.dirname(process.execPath), 'resources', 'CameraRecorder-DiskSpace.exe');
  const options = {
    windowsHide: true,
    timeout: 8000,
    env: { ...process.env, CAMERA_DISK_QUERY_PATH: folder.endsWith('\\') ? folder : folder + '\\' },
  };
  const run = promisify(execFile);
  const output = await run(helper, [], options).catch(error => {
    if (error.code !== 'ENOENT') {
      const detail = Number.isInteger(error.code) ? ` Код Windows: ${error.code}.` : '';
      throw new Error('Не удалось проверить свободное место в папке записи.' + detail);
    }
    // Keep source runs and unpacked bundles usable without the Windows installer.
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const encoded = Buffer.from(legacyDiskCommand, 'utf16le').toString('base64');
    return run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], options);
  });
  const value = output.stdout.trim();
  const bytes = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(bytes)) throw new Error('Не удалось определить свободное место на диске.');
  return bytes;
}

export function hoursRate(clips) {
  const latest = clips.at(-1);
  if (!latest) return 0;
  const recent = clips.filter(clip => clip.end > latest.end - 5 * 60_000
    && clip.end > clip.start && (clip.closed || clip.writing) && clip.size > 0);
  const closed = recent.filter(clip => clip.closed);
  const measured = closed.length ? closed : recent;
  const duration = measured.reduce((total, clip) => total + clip.end - clip.start, 0);
  return duration >= 1000 ? measured.reduce((total, clip) => total + clip.size, 0) * hourMs / duration : 0;
}

export function planEstimate(range, rate, fileSeconds, freeBytes) {
  const duration = range.end - range.start;
  const total = rate ? Math.ceil(rate * duration / hourMs) : 0;
  const required = Math.ceil(total * 1.05);
  const file = Math.min(total, Math.ceil(rate * fileSeconds / 3600));
  const blockers = required > freeBytes ? ['disk'] : [];
  return { rate, total, required, file, duration, freeBytes, blockers };
}

export function belongsToPlan(clip, plan) {
  return path.basename(clip.directory).endsWith('-' + plan.id);
}

export async function readPlan(file) {
  try {
    const plan = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!plan || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(plan.id)
      || !['scheduled', 'recording', 'done', 'cancelled', 'failed'].includes(plan.phase)
      || !Number.isSafeInteger(plan.start) || !Number.isSafeInteger(plan.end) || plan.end <= plan.start
      || safeFolderName(plan.folderName) !== plan.folderName) throw new Error('Неверные данные.');
    return plan;
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Не удалось прочитать расписание: ' + error.message);
    return null;
  }
}

export async function writePlan(file, plan) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const staged = file + '.new';
  await fs.writeFile(staged, JSON.stringify(plan, null, 2) + '\n');
  await fs.rename(staged, file);
}
