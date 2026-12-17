import { createServer } from 'node:http';
import { createReadStream, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { cameraInput, capture, measureDiskRate, measureRecording, runTool } from './media.mjs';
import { archivePath, exportMp4, inventory, inventoryCameras, newSession, playbackMp4, rotate, segmentLimit, snapshot, summarize } from './archive.mjs';
import { belongsToPlan, defaultPlanFolder, freeDiskBytes, hourMs, hoursRate, openPlan, planDestination, planEstimate, planRange, readPlan, writePlan } from './schedule.mjs';

const project = path.dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(await fs.readFile(path.join(project, 'package.json'), 'utf8'));
const args = process.argv.slice(process.versions.electron && !process.defaultApp ? 1 : 2);
const demo = args.includes('--demo');
const port = Number(process.env.CAMERA_PORT || (demo ? 8766 : 8765));
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Недопустимый порт приложения.');
const host = `127.0.0.1:${port}`;
const origin = `http://${host}`;
const dataDirectory = path.resolve(process.env.CAMERA_DATA_DIR || path.join(project, demo ? 'state-demo' : 'state'));
const settingsFile = path.join(dataDirectory, 'settings.json');
const camerasFile = path.join(dataDirectory, 'cameras.json');
const credentialsFile = path.join(dataDirectory, 'camera-credentials.bin');
const legacyBindingsFile = path.join(dataDirectory, 'legacy-archive-bindings.json');
const profileRecordingFolder = path.join(dataDirectory, 'Записи');
const planFile = path.join(dataDirectory, 'schedule.json');
const exportSizeFile = path.join(dataDirectory, 'export-size.json');
const cacheKey = createHash('sha256').update(dataDirectory).digest('hex').slice(0, 16);
const cacheDirectory = path.join(os.tmpdir(), `camera-recorder-${port}-${cacheKey}`);
const exportRetention = 30 * 60_000;
const recordingWriteTimeout = 12_000;
const defaultPreview = { width: 960, fps: 5 };
const maxPreviewFps = 25;
const additionalStreamWidth = 640;
const defaults = {
  url: '',
  username: 'admin',
  folder: process.env.CAMERA_DEFAULT_RECORDING_FOLDER || profileRecordingFolder,
  maxBytes: 10_000_000_000,
  seconds: 60,
  preview: defaultPreview,
};
const staticPages = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/playback.js', ['playback.js', 'text/javascript; charset=utf-8']],
  ['/schedule.js', ['schedule.js', 'text/javascript; charset=utf-8']],
]);

class RequestError extends Error {
  constructor(status, text) {
    super(text);
    this.status = status;
  }
}

function validate(raw) {
  if (!raw || typeof raw !== 'object') throw new RequestError(400, 'Не удалось прочитать настройки.');
  const { username, folder, maxBytes, seconds } = raw;
  let url = null;
  try { if (raw.url !== '') url = new URL(raw.url); } catch { throw new RequestError(400, 'Введите полный RTSP-адрес.'); }
  if (url && (url.protocol !== 'rtsp:' || !url.hostname || url.username || url.password || url.hash)) {
    throw new RequestError(400, 'Введите RTSP-адрес и укажите логин и пароль в отдельных полях.');
  }
  if (typeof username !== 'string' || username.length > 200 || (url && url.href.length > 2000)) {
    throw new RequestError(400, 'Проверьте длину RTSP-адреса и логина.');
  }
  if (typeof folder !== 'string' || !path.isAbsolute(folder) || folder.includes('\0') || /^(\\\\[?.]\\)/.test(folder)) {
    throw new RequestError(400, 'Введите абсолютный путь к папке, например D:\\Видео.');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 10_000_000 || maxBytes > 100_000_000_000_000) {
    throw new RequestError(400, 'Размер архива должен быть от 0,01 до 100 000 ГБ.');
  }
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 3600) {
    throw new RequestError(400, 'Длительность файла должна быть от 5 до 3 600 секунд.');
  }
  if (raw.cameraId != null && raw.cameraId !== '' && !/^[0-9a-f-]{36}$/.test(raw.cameraId)) {
    throw new RequestError(400, 'Недопустимый идентификатор камеры.');
  }
  return {
    url: url?.href ?? '', username: username.trim(), folder: path.resolve(folder), maxBytes, seconds,
    preview: validatePreview(raw.preview ?? defaultPreview), cameraId: raw.cameraId || '',
  };
}

function validatePreview(raw) {
  const { width, fps } = raw ?? {};
  if (!Number.isInteger(width) || width < 160 || width > 1920 || width % 2 !== 0
    || !Number.isInteger(fps) || fps < 1 || fps > maxPreviewFps) {
    throw new RequestError(400, `Укажите чётную ширину от 160 до 1920 пикселей и частоту от 1 до ${maxPreviewFps} кадров в секунду.`);
  }
  return { width, fps };
}

function additionalUrl(main) {
  if (!main) return null;
  const url = new URL(main);
  if (url.pathname !== '/streaming/video0') return null;
  url.pathname = '/streaming/video1';
  return url.href;
}

let settings = defaults;
let initialSetup = false;
try {
  settings = validate(JSON.parse(await fs.readFile(settingsFile, 'utf8')));
} catch (error) {
  if (error.code !== 'ENOENT') throw new Error('Файл settings.json повреждён. Исправьте его или переименуйте и запустите приложение снова.');
  if (process.versions.electron) {
    const previous = await fs.stat(profileRecordingFolder).catch(() => null);
    if (previous?.isDirectory() && defaults.folder !== profileRecordingFolder) {
      // Earlier desktop versions could record in the profile without saving settings.
      settings = { ...defaults, folder: profileRecordingFolder, maxBytes: 20_000_000_000 };
    } else {
      initialSetup = true;
    }
  }
}

await Promise.all(['ffmpeg', 'ffprobe'].map(command => runTool(command, ['-version'])))
  .catch(() => { throw new Error('Проверьте установку FFmpeg и FFprobe. Обе команды должны быть доступны через PATH.'); });

let password = '';
const sessionPasswords = new Map();
function fallbackCameraId(url, username) {
  const hash = createHash('sha256').update(JSON.stringify([url, username])).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}
let cameras = [];
let camerasFileInvalid = false;
try {
  const saved = JSON.parse(await fs.readFile(camerasFile, 'utf8'));
  if (!Array.isArray(saved) || saved.some(camera => !camera || typeof camera.id !== 'string'
    || !/^[0-9a-f-]{36}$/.test(camera.id) || typeof camera.name !== 'string' || !camera.name.trim()
    || typeof camera.url !== 'string' || typeof camera.username !== 'string')) throw new Error('Invalid cameras');
  cameras = saved;
} catch (error) {
  if (error.code !== 'ENOENT') {
    camerasFileInvalid = true;
    console.error('Не удалось прочитать список камер.');
  }
}
if (!cameras.length && settings.url) {
  cameras = [{ id: settings.cameraId || fallbackCameraId(settings.url, settings.username), name: 'Камера 1', url: settings.url, username: settings.username }];
}
settings.cameraId ||= cameras.find(camera => camera.url === settings.url && camera.username === settings.username)?.id
  || fallbackCameraId(settings.url, settings.username);
let legacyBindings = {};
let legacyBindingsIssue = '';
try {
  legacyBindings = JSON.parse(await fs.readFile(legacyBindingsFile, 'utf8'));
  if (!legacyBindings || typeof legacyBindings !== 'object' || Array.isArray(legacyBindings)
    || Object.entries(legacyBindings).some(([key, value]) => !/^[0-9a-f]{64}$/.test(key)
      || (value !== '' && !/^[0-9a-f-]{36}$/.test(value)))) throw new Error('Invalid bindings');
} catch (error) {
  if (error.code !== 'ENOENT') {
    legacyBindings = {};
    legacyBindingsIssue = 'Не удалось прочитать привязку старого архива. Старые записи сохранены отдельно.';
  }
}
function legacyFolderKey() {
  const folder = process.platform === 'win32' ? settings.folder.toLocaleLowerCase() : settings.folder;
  return createHash('sha256').update(folder).digest('hex');
}
function legacyBinding() {
  const key = legacyFolderKey();
  return { pending: !Object.prototype.hasOwnProperty.call(legacyBindings, key), cameraId: legacyBindings[key] || '' };
}

async function bindLegacyArchive(body) {
  if (legacyBindingsIssue) throw new RequestError(422, legacyBindingsIssue);
  const cameraId = body?.cameraId;
  if (typeof cameraId !== 'string' || (cameraId !== '' && !cameras.some(camera => camera.id === cameraId))) {
    throw new RequestError(400, 'Выберите сохранённую камеру или оставьте старый архив отдельно.');
  }
  const next = { ...legacyBindings, [legacyFolderKey()]: cameraId };
  await fs.mkdir(dataDirectory, { recursive: true });
  const staged = legacyBindingsFile + '.new';
  await fs.writeFile(staged, JSON.stringify(next, null, 2) + '\n');
  await fs.rename(staged, legacyBindingsFile);
  legacyBindings = next;
  await scan();
  return status();
}
let safeStorage;
let credentialsIssue = '';
if (process.versions.electron && !demo) {
  try {
    ({ safeStorage } = await import('electron'));
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Encryption unavailable');
    const encrypted = await fs.readFile(credentialsFile).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (encrypted) {
      const saved = JSON.parse(safeStorage.decryptString(encrypted));
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Invalid credentials');
      for (const [id, secret] of Object.entries(saved)) {
        if (!/^[0-9a-f-]{36}$/.test(id) || typeof secret !== 'string' || secret.length > 512) throw new Error('Invalid credentials');
        sessionPasswords.set(id, secret);
      }
    }
    password = sessionPasswords.get(settings.cameraId) ?? '';
  } catch {
    safeStorage = undefined;
    credentialsIssue = 'Не удалось открыть защищённое хранилище паролей. Пароли в этом сеансе не сохраняются.';
  }
}

async function savePassword(id, secret) {
  if (!safeStorage) return;
  const next = Object.fromEntries(sessionPasswords);
  next[id] = secret;
  try {
    const encrypted = safeStorage.encryptString(JSON.stringify(next));
    await fs.mkdir(dataDirectory, { recursive: true });
    const staged = credentialsFile + '.new';
    await fs.writeFile(staged, encrypted);
    await fs.rename(staged, credentialsFile);
  } catch {
    throw new RequestError(500, 'Не удалось сохранить пароль в защищённом хранилище Windows. Настройки не изменены.');
  }
}
let wanted = false;
const main = { worker: null, frame: null, frameAt: 0, retryAt: 0, issue: '' };
const viewer = { ...main, useMainAfterFailure: false };
let previewAt = 0;
let archiveIssue = '';
let storage = summarize({ clips: [], overhead: 0 });
let legacyStorage = summarize({ clips: [], overhead: 0 });
let recordingMeasurement = {};
let plan = await readPlan(planFile);
let runningPlanId;
let planBytes = 0;
let nextSpaceCheck = 0;
let rateSample;
let rateSampling;
let job = null;
let nextCacheCleanup = Infinity;
let exportSizing = await fs.readFile(exportSizeFile, 'utf8').then(JSON.parse).catch(() => null);
const playback = new Map();
const dayMs = 86_400_000;
let stopping = false;
let queue = Promise.resolve();

function serialize(action) {
  const current = queue.then(action);
  queue = current.catch(() => {});
  return current;
}

function previewSlot() {
  const { width, fps } = settings.preview;
  const current = main.worker?.quality;
  return current?.width === width && current?.fps === fps ? main : viewer;
}

function viewerUrl() {
  return settings.preview.width <= additionalStreamWidth && !viewer.useMainAfterFailure
    ? additionalUrl(settings.url) ?? settings.url
    : settings.url;
}

async function closeWorker(slot) {
  const current = slot.worker;
  slot.worker = null;
  slot.frame = null;
  slot.frameAt = 0;
  if (current) await current.process.stop();
}

async function startWorker(slot) {
  if (slot.worker || stopping) return;
  if (!demo && !settings.url) {
    slot.issue = 'Укажите RTSP-адрес в настройках подключения к камере.';
    return;
  }
  const recording = slot === main;
  const scheduled = recording ? runningPlan() : null;
  const directory = recording ? await newSession(scheduled?.destination ?? settings.folder, scheduled?.id,
    scheduled ? planCameraId(scheduled) : settings.cameraId) : undefined;
  const url = recording ? settings.url : viewerUrl();
  const quality = settings.preview;
  const current = { directory, opened: Date.now(), quality, url };
  current.process = capture(cameraInput({ ...settings, url }, password, demo), {
    cwd: directory,
    seconds: recording ? (scheduled?.folderName ? settings.seconds : segmentLimit(settings)) : undefined,
    width: quality.width,
    fps: quality.fps,
    demo,
    onFrame(jpeg) {
      if (slot.worker !== current) return;
      slot.frame = jpeg;
      slot.frameAt = Date.now();
      slot.issue = '';
    },
  });
  slot.worker = current;
  current.process.done.then(message => {
    if (slot.worker !== current) return;
    slot.worker = null;
    slot.frame = null;
    slot.frameAt = 0;
    slot.issue = message;
    slot.retryAt = Date.now() + 4000;
    if (slot === viewer && current.url === additionalUrl(settings.url)) viewer.useMainAfterFailure = true;
  });
}

async function scan(enforce = false) {
  const active = main.worker?.directory;
  const archive = await inventoryCameras(settings.folder, active);
  if (enforce) {
    const headroom = active ? Math.min(1_500_000, settings.maxBytes * 0.1) : 0;
    const scheduled = runningPlan();
    if (!scheduled?.folderName) {
      await rotate(archive, settings.maxBytes - headroom, active, scheduled ? clip => belongsToPlan(clip, scheduled) : undefined);
    }
  }
  const selected = await inventory(settings.folder, active, settings.cameraId);
  const legacy = await inventory(settings.folder, undefined, null, true);
  if (legacyBinding().cameraId === settings.cameraId) {
    selected.clips.push(...legacy.clips);
    selected.clips.sort((a, b) => a.start - b.start || a.file.localeCompare(b.file));
  }
  storage = { ...summarize(selected), bytes: summarize(archive).bytes };
  legacyStorage = summarize(legacy);
  archiveIssue = '';
  return selected;
}

function planCameraId(scheduled) {
  return scheduled.started && scheduled.archiveCameraId === undefined ? null : (scheduled.archiveCameraId || settings.cameraId);
}

function updateRecordingQuality(archive) {
  const active = main.worker?.directory;
  const directory = active ?? archive.clips.findLast(clip => clip.closed && clip.size >= 188)?.directory;
  if (recordingMeasurement.directory !== directory) recordingMeasurement = { directory };
  if (!directory) return;
  const measurement = recordingMeasurement;
  const samples = archive.clips.filter(clip => clip.directory === directory && clip.size >= 188 && (clip.closed || clip.writing));
  const latest = samples.findLast(clip => clip.end - clip.start >= (clip.writing ? 3000 : 1000));
  if (!latest) return;

  measurement.bytesPerHour = hoursRate(samples);

  if (measurement.pending || measurement.measuredFile === latest.file || Date.now() < (measurement.retryAt ?? 0)) return;
  measurement.pending = true;
  measurement.retryAt = Date.now() + 5000;
  measureRecording(latest.file).then(quality => {
    if (!quality) return;
    measurement.quality = quality;
    measurement.measuredFile = latest.file;
  }).catch(() => {
    // The part can still be writing or can have just rotated out of the archive.
  }).finally(() => { measurement.pending = false; });
}

function updateRecordingProgress(archive, worker) {
  if (!worker || worker !== main.worker) return;
  const clip = archive.clips.findLast(clip => clip.directory === worker.directory && clip.size >= 188);
  if (clip && (worker.lastFile !== clip.file || clip.size > worker.lastSize)) {
    worker.lastFile = clip.file;
    worker.lastSize = clip.size;
    worker.lastWriteAt = Date.now();
  }
}

async function maintainPreview() {
  const needsViewer = Date.now() - previewAt < 5000 && previewSlot() === viewer;
  if (needsViewer && !viewer.worker && Date.now() >= viewer.retryAt) await startWorker(viewer);
  if (!needsViewer && viewer.worker) await closeWorker(viewer);
}

function runningPlan() {
  return runningPlanId && plan?.id === runningPlanId ? plan : null;
}

function planSettingsKey() {
  return createHash('sha256').update(JSON.stringify([settings.folder, settings.url, settings.username])).digest('hex');
}

async function setPlan(next) {
  await writePlan(planFile, next);
  plan = next;
}

function recordedPlanBytes(archive, scheduled) {
  return archive.clips.reduce((total, clip) => total + (belongsToPlan(clip, scheduled) ? clip.size : 0), 0);
}

function estimateError(estimate) {
  if (!estimate.rate) return 'Нет замера расхода. Нажмите «Измерить расход».';
  if (estimate.blockers.includes('disk')) return 'На диске недостаточно места для всего интервала с запасом 5%.';
  return '';
}

async function estimatePlan(range, fallbackRate = 0) {
  let destination;
  let freeBytes;
  try {
    destination = await planDestination(settings.folder, range.folderName);
    freeBytes = await freeDiskBytes(await archivePath(destination));
  } catch (error) {
    throw new RequestError(422, error.code
      ? 'Не удалось проверить папку и свободное место на диске.'
      : error.message);
  }
  const key = planSettingsKey();
  const rate = recordingMeasurement.bytesPerHour || (rateSample?.key === key && rateSample.rate)
    || fallbackRate || (plan?.key === key && plan.rate) || 0;
  const estimate = planEstimate(range, rate, range.folderName === null ? segmentLimit(settings) : settings.seconds, freeBytes);
  return { ...estimate, destination };
}

async function planQuote(body) {
  let range;
  try { range = planRange(body); }
  catch (error) { throw new RequestError(400, error.message); }
  return { ...range, ...await estimatePlan(range) };
}

async function sampleScheduleRate() {
  if (!demo && !settings.url) throw new RequestError(400, 'Укажите RTSP-адрес камеры.');
  if (rateSampling) return rateSampling;
  const key = planSettingsKey();
  rateSampling = (async () => {
    try {
      const free = await freeDiskBytes(settings.folder).catch(error => {
        throw new RequestError(422, error.code
          ? 'Не удалось проверить папку и свободное место на диске.'
          : error.message);
      });
      if (free < 20_000_000) {
        throw new RequestError(422, 'На диске недостаточно места для короткой пробы.');
      }
      const rate = await measureDiskRate(cameraInput(settings, password, demo), demo);
      if (key !== planSettingsKey()) throw new RequestError(409, 'Настройки камеры изменились. Повторите замер.');
      rateSample = { key, rate };
      return { rate };
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(422, 'Камера не передала видео для замера. Проверьте подключение и пароль.');
    } finally {
      rateSampling = undefined;
    }
  })();
  return rateSampling;
}

async function createPlan(body) {
  if (openPlan(plan)) throw new RequestError(409, 'Сначала отмените или завершите текущую запись по расписанию.');
  const quote = await planQuote(body);
  const problem = estimateError(quote);
  if (problem) throw new RequestError(422, problem);
  await setPlan({
    id: randomUUID(), phase: 'scheduled', start: quote.start, end: quote.end,
    folderName: quote.folderName, destination: quote.destination, rate: quote.rate,
    total: quote.total, required: quote.required, key: planSettingsKey(), requiresPassword: Boolean(password), archiveCameraId: settings.cameraId,
  });
  if (body.start === null) await maintain();
  return status();
}

async function finishPlan(phase, message) {
  const scheduled = plan;
  if (runningPlan()) {
    await closeWorker(main);
    wanted = false;
    runningPlanId = undefined;
  }
  let bytes = scheduled.started ? (scheduled.bytes ?? planBytes) : 0;
  let rate = scheduled.rate;
  if (scheduled.started) {
    const archive = await inventory(scheduled.destination, undefined, planCameraId(scheduled)).catch(() => null);
    if (archive) {
      const clips = archive.clips.filter(clip => belongsToPlan(clip, scheduled));
      bytes = clips.reduce((total, clip) => total + clip.size, 0);
      rate = hoursRate(clips) || rate;
    }
  }
  if (phase === 'done' && !bytes) {
    phase = 'failed';
    message = 'За выбранный интервал видео не сохранилось.';
  }
  await setPlan({ ...scheduled, phase, message, finished: Date.now(), bytes, rate });
}

async function maintainPlan(now) {
  if (!openPlan(plan) || now < plan.start) return;
  if (now >= plan.end) {
    await finishPlan(plan.started ? 'done' : 'failed', plan.started
      ? 'Время записи истекло.' : 'Запись не запустилась до окончания интервала.');
    return;
  }
  if (runningPlan() || (!demo && plan.requiresPassword && !password)) return;
  try {
    if (plan.key !== planSettingsKey()) throw new Error('Настройки камеры или папки изменились. Создайте новый план.');
    // Keep an already-started legacy plan together with the files it has written.
    const folderName = plan.folderName ?? (plan.started ? null : defaultPlanFolder(plan.start));
    const quote = await estimatePlan({ ...plan, folderName, start: now }, plan.rate);
    const previous = plan.started ? recordedPlanBytes(await inventory(quote.destination, undefined, planCameraId(plan)), plan) : 0;
    const problem = estimateError(quote);
    if (problem) throw new Error(problem);
    if (folderName === null && previous + quote.required > settings.maxBytes) {
      throw new Error('Оставшаяся запись вместе с готовыми файлами не помещается в лимит архива.');
    }
    const destination = await planDestination(settings.folder, folderName, true);
    if (await freeDiskBytes(await archivePath(destination, true)) < quote.required) {
      throw new Error('На диске недостаточно места для всего интервала с запасом 5%.');
    }
    if (wanted) {
      await closeWorker(main);
      wanted = false;
    }
    await setPlan({ ...plan, folderName, phase: 'recording', started: plan.started ?? now, destination });
    runningPlanId = plan.id;
    wanted = true;
    planBytes = previous;
    nextSpaceCheck = 0;
    main.issue = '';
    main.retryAt = 0;
  } catch (error) {
    await finishPlan('failed', error.code ? 'Не удалось открыть выбранную папку записи.' : error.message);
  }
}

async function maintain() {
  if (stopping) return;
  const now = Date.now();
  await maintainPlan(now);
  for (const slot of [main, viewer]) {
    if (slot.worker && now - (slot.frameAt || slot.worker.opened) > 16000) {
      if (slot === viewer && slot.worker.url === additionalUrl(settings.url)) viewer.useMainAfterFailure = true;
      await closeWorker(slot);
      slot.issue = 'Камера перестала передавать кадры.';
      slot.retryAt = Date.now() + 4000;
    }
  }
  try {
    const worker = main.worker;
    const archive = await scan(wanted);
    const scheduled = runningPlan();
    const recordingArchive = scheduled && (scheduled.folderName || planCameraId(scheduled) === null)
      ? await inventory(scheduled.destination, main.worker?.directory, planCameraId(scheduled)) : archive;
    updateRecordingProgress(recordingArchive, worker);
    if (scheduled) {
      planBytes = recordedPlanBytes(recordingArchive, scheduled);
      if (!scheduled.folderName && storage.bytes > settings.maxBytes) {
        await finishPlan('failed', 'Достигнут лимит архива. Записанные файлы сохранены.');
      } else if (now >= nextSpaceCheck) {
        nextSpaceCheck = now + 5000;
        const free = await freeDiskBytes(await archivePath(scheduled.destination));
        if (free < Math.min(scheduled.required, Math.max(8_000_000, scheduled.rate * 15_000 / hourMs))) {
          await finishPlan('failed', 'На диске заканчивается место. Записанные файлы сохранены.');
        }
      }
    } else if (main.worker?.directory && storage.bytes > settings.maxBytes) {
      await closeWorker(main);
      await scan(true);
      main.issue = 'Достигнут лимит архива. Подключаем запись заново.';
      main.retryAt = Date.now() + 4000;
    }
    if (wanted && !main.worker && Date.now() >= main.retryAt) await startWorker(main);
    const qualityArchive = scheduled?.folderName ? recordingArchive
      : await inventory(settings.folder, main.worker?.directory, settings.cameraId);
    updateRecordingQuality(qualityArchive);
  } catch {
    if (runningPlan()) await finishPlan('failed', 'Папка записи или проверка места на диске недоступны.');
    else {
      archiveIssue = 'Папка архива недоступна. Проверьте путь, права и свободное место.';
      if (main.worker) await closeWorker(main);
    }
  }
  await maintainPreview();
  if (job && !job.downloading && (job.discarded || job.expires < now)) {
    await clearJob().catch(error => console.error('Не удалось удалить временный MP4:', error.message));
  }
  if (now >= nextCacheCleanup) {
    nextCacheCleanup = now + 60_000;
    await cleanupExpiredCache(now).catch(error => {
      console.error('Не удалось очистить временные файлы:', error.message);
    });
  }
}

let maintenanceQueued = false;
let timer;
function queueMaintenance() {
  if (maintenanceQueued || stopping) return;
  maintenanceQueued = true;
  serialize(maintain).catch(() => {
    archiveIssue = 'Не удалось обновить состояние архива.';
  }).finally(() => { maintenanceQueued = false; });
}

export function status() {
  const preview = previewSlot();
  const live = Boolean(preview.frame && Date.now() - preview.frameAt < 3000);
  const worker = main.worker;
  const recordingLive = Boolean(worker?.lastWriteAt && Date.now() - worker.lastWriteAt < recordingWriteTimeout);
  const stalled = worker && Date.now() - (worker.lastWriteAt || worker.opened) >= recordingWriteTimeout;
  const captureIssue = main.issue || (stalled ? 'В файл записи не поступают данные.' : '');
  const currentQuality = Boolean(wanted && recordingLive && main.worker.directory === recordingMeasurement.directory);
  const quality = (!wanted || currentQuality) && recordingMeasurement.quality;
  return {
    version, demo, settings, cameras, initialSetup, passwordSet: Boolean(password), wanted, live, storage, legacyStorage,
    legacyBinding: legacyBinding(), legacyBindingsIssue, credentialsIssue,
    recordingQuality: quality ? { ...quality, bytesPerHour: recordingMeasurement.bytesPerHour, current: currentQuality } : null,
    schedule: plan && {
      phase: runningPlan() ? 'recording' : (openPlan(plan) ? 'scheduled' : plan.phase),
      start: plan.start, end: plan.end, destination: plan.destination, folderName: plan.folderName,
      total: plan.total, required: plan.required, bytes: runningPlan() ? planBytes : plan.bytes,
      message: plan.message, started: plan.started, needsPassword: openPlan(plan) && !demo && plan.requiresPassword && !password,
    },
    scheduleAvailable: true,
    seconds: segmentLimit(settings),
    recording: !wanted ? 'off' : (captureIssue || archiveIssue) ? 'retry' : recordingLive ? 'on' : 'starting',
    captureIssue, previewIssue: preview.issue, archiveIssue,
    previewControlsAvailable: true,
    maxPreviewFps,
    previewUsesSubstream: preview.worker?.url === additionalUrl(settings.url),
    archivePlaybackAvailable: true,
    canOpenFolder: process.platform === 'win32',
    exportSizeRatio: exportSizing?.key === planSettingsKey() && Number.isFinite(exportSizing.ratio) && exportSizing.ratio > 0
      ? exportSizing.ratio : null,
    export: job && !job.discarded
      ? { id: job.id, state: job.state, message: job.message, info: job.info, progress: job.progress, archiveLabel: job.archiveLabel }
      : null,
  };
}

async function saveCamera(body) {
  if (camerasFileInvalid) throw new RequestError(422, 'Не удалось прочитать список камер. Проверьте файл cameras.json в папке настроек.');
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80) throw new RequestError(400, 'Введите название камеры длиной до 80 символов.');
  if (!settings.url) throw new RequestError(400, 'Укажите адрес камеры.');
  const id = body.id || settings.cameraId;
  if (body.id && !cameras.some(camera => camera.id === id)) throw new RequestError(404, 'Камера не найдена.');
  if (cameras.some(camera => camera.id !== id && camera.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    throw new RequestError(409, 'Камера с таким названием уже есть.');
  }
  const updated = { id, name, url: settings.url, username: settings.username };
  const next = cameras.some(camera => camera.id === id)
    ? cameras.map(camera => camera.id === id ? updated : camera)
    : [...cameras, updated];
  await fs.mkdir(dataDirectory, { recursive: true });
  const staged = camerasFile + '.new';
  await fs.writeFile(staged, JSON.stringify(next, null, 2) + '\n');
  await fs.rename(staged, camerasFile);
  cameras = next;
  return { id, cameras };
}

async function writeSettings(updated) {
  await fs.mkdir(dataDirectory, { recursive: true });
  const staged = settingsFile + '.new';
  await fs.writeFile(staged, JSON.stringify(updated, null, 2) + '\n');
  await fs.rename(staged, settingsFile);
  initialSetup = false;
}

async function saveSettings(body) {
  if (wanted) throw new RequestError(409, 'Перед изменением настроек остановите запись.');
  const updated = validate({ ...body, preview: body?.preview ?? settings.preview });
  if (typeof body.password !== 'string' || body.password.length > 512) {
    throw new RequestError(400, 'Проверьте длину пароля.');
  }
  updated.cameraId ||= cameras.find(camera => camera.url === updated.url && camera.username === updated.username)?.id
    || fallbackCameraId(updated.url, updated.username);
  if (openPlan(plan) && (updated.cameraId !== settings.cameraId || updated.url !== settings.url
    || updated.username !== settings.username || updated.folder !== settings.folder)) {
    throw new RequestError(409, 'Сначала отмените запись по расписанию, чтобы изменить камеру или папку записи.');
  }
  const previousCamera = cameras.find(camera => camera.id === updated.cameraId);
  if (previousCamera && previousCamera.url !== updated.url) {
    const recorded = await inventory(settings.folder, undefined, updated.cameraId, true);
    if ((recorded.clips.length || legacyBinding().cameraId === updated.cameraId) && body.confirmSameCamera !== true) {
      throw new RequestError(409, 'У этой камеры уже есть архив. Если это другая камера, выберите «Новая камера». Если адрес изменился у той же камеры, подтвердите это под полем адреса.');
    }
  }
  const sameAccount = updated.cameraId === settings.cameraId && updated.url === settings.url && updated.username === settings.username;
  const nextPassword = body.password || (sameAccount ? password : sessionPasswords.get(updated.cameraId) ?? '');
  try {
    const directory = await archivePath(updated.folder, true);
    if (initialSetup) {
      const probe = await fs.mkdtemp(path.join(directory, '.write-check-'));
      await fs.rmdir(probe);
    }
    updated.folder = await fs.realpath(updated.folder);
  } catch {
    throw new RequestError(400, 'Не удалось открыть выбранную папку или сохранить настройки. Проверьте права доступа.');
  }
  if (body.password) await savePassword(updated.cameraId, body.password);
  try { await writeSettings(updated); }
  catch { throw new RequestError(400, 'Не удалось сохранить настройки. Проверьте права доступа.'); }
  await Promise.all([closeWorker(main), closeWorker(viewer)]);
  settings = updated;
  password = nextPassword;
  if (settings.url && (password || demo)) sessionPasswords.set(settings.cameraId, password);
  viewer.useMainAfterFailure = false;
  for (const slot of [main, viewer]) {
    slot.issue = '';
    slot.retryAt = 0;
  }
  await maintain();
  return status();
}

async function switchCamera(body) {
  if (wanted) throw new RequestError(409, 'Остановите запись перед переключением камеры.');
  if (openPlan(plan)) throw new RequestError(409, 'Отмените запись по расписанию перед переключением камеры.');
  const camera = cameras.find(item => item.id === body?.id);
  if (!camera) throw new RequestError(404, 'Камера не найдена.');
  if (camera.url === settings.url && camera.username === settings.username) return { state: status() };
  const key = camera.id;
  if (body.password === undefined && !sessionPasswords.has(key) && !demo) return { passwordRequired: true };
  if (body.password !== undefined && (typeof body.password !== 'string' || body.password.length > 512)) {
    throw new RequestError(400, 'Проверьте длину пароля.');
  }
  const secret = body.password ?? sessionPasswords.get(key) ?? '';
  const next = await saveSettings({ ...settings, cameraId: camera.id, url: camera.url, username: camera.username, password: secret });
  sessionPasswords.set(key, secret);
  return { state: next };
}

let streamSearch;
async function findCameraStream(body) {
  if (streamSearch) throw new RequestError(409, 'Поиск потока уже выполняется.');
  const address = typeof body?.url === 'string' ? body.url.trim() : '';
  let url;
  try { url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address : `rtsp://${address}`); }
  catch { throw new RequestError(400, 'Введите IP-адрес камеры или полный RTSP-адрес.'); }
  if (!['rtsp:', 'http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.hash) {
    throw new RequestError(400, 'Введите IP-адрес камеры или полный RTSP-адрес без логина и пароля.');
  }
  if (typeof body.username !== 'string' || body.username.length > 200
    || typeof body.password !== 'string' || body.password.length > 512 || address.length > 2000) {
    throw new RequestError(400, 'Проверьте адрес, логин и пароль камеры.');
  }
  const isRtsp = url.protocol === 'rtsp:';
  if (!isRtsp) {
    url = new URL(`rtsp://${url.hostname}`);
  }
  if (!url.port) url.port = '554';
  const accountPassword = body.password || (url.host === (settings.url ? new URL(settings.url).host : '')
    && body.username.trim() === settings.username ? password : '');
  const original = (url.pathname && url.pathname !== '/') || url.search ? url.href : null;
  const candidates = [original, '/live/main', '/streaming/video0', '/rtsp/streaming?channel=1&subtype=0'].filter(Boolean).map(candidate => {
    if (candidate.startsWith('/')) {
      const next = new URL(`rtsp://${url.host}`);
      const [pathname, search] = candidate.split('?');
      next.pathname = pathname;
      if (search) next.search = search;
      return next.href;
    }
    return candidate;
  });
  streamSearch = (async () => {
    for (const candidate of [...new Set(candidates)]) {
      try {
        const output = await runTool('ffprobe', [
          '-v', 'error', ...cameraInput({ url: candidate, username: body.username.trim() }, accountPassword, false),
          '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height', '-of', 'json',
        ], { signal: AbortSignal.timeout(7000), outputLimit: 8192 });
        const stream = JSON.parse(output).streams?.[0];
        if (stream?.codec_name && stream.width > 0 && stream.height > 0) {
          return { url: candidate, width: stream.width, height: stream.height, codec: stream.codec_name };
        }
      } catch { /* Try the next known camera path without exposing credentials. */ }
    }
    throw new RequestError(422, 'Видеопоток не найден. Проверьте адрес, логин и пароль камеры. Если её адрес потока отличается, укажите его полностью.');
  })();
  try { return await streamSearch; } finally { streamSearch = undefined; }
}

async function savePreviewSettings(body) {
  const preview = validatePreview(body);
  const previous = settings.preview;
  if (preview.width === previous.width && preview.fps === previous.fps) {
    return status();
  }
  const updated = { ...settings, preview };
  try {
    await writeSettings(updated);
  } catch {
    throw new RequestError(400, 'Не удалось сохранить параметры просмотра. Проверьте права на папку настроек.');
  }
  settings = updated;
  await closeWorker(viewer);
  viewer.useMainAfterFailure = false;
  viewer.issue = '';
  viewer.retryAt = 0;
  await maintainPreview();
  return status();
}

async function setRecording(enabled) {
  if (typeof enabled !== 'boolean') throw new RequestError(400, 'Укажите состояние записи.');
  if (enabled === wanted) return status();
  if (!enabled && runningPlan()) {
    await finishPlan('cancelled', 'Запись остановлена вручную.');
    await scan();
    await maintainPreview();
    return status();
  }
  if (enabled) {
    if (!demo && !settings.url) throw new RequestError(400, 'Укажите RTSP-адрес в настройках подключения к камере.');
    try { await archivePath(settings.folder, true); } catch {
      throw new RequestError(400, 'Невозможно создать архив в указанной папке.');
    }
    const archive = await inventoryCameras(settings.folder);
    await rotate(archive, settings.maxBytes, null);
    await startWorker(main);
    wanted = true;
  } else {
    wanted = false;
    await closeWorker(main);
    await scan(true).catch(() => {
      archiveIssue = 'Запись остановлена. Папка архива недоступна.';
    });
  }
  main.issue = '';
  main.retryAt = 0;
  await maintainPreview();
  return status();
}

export function changeRecording(enabled) {
  return serialize(() => setRecording(enabled));
}

async function clearJob() {
  if (!job) return;
  const directory = job.directory;
  const info = await fs.lstat(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (info) {
    const root = await fs.realpath(cacheDirectory);
    const resolved = await fs.realpath(directory);
    if (!info.isDirectory() || !(await fs.lstat(cacheDirectory)).isDirectory()
      || path.dirname(resolved) !== root || !/^camera-export-[a-zA-Z0-9]{6}$/.test(path.basename(resolved))) {
      throw new Error('Временная папка выгрузки недоступна.');
    }
    await fs.rm(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
  job = null;
}

async function discardExport(id) {
  const current = job;
  if (!current || current.id !== id || current.discarded) return { discarded: true };
  if (current.state !== 'ready') throw new RequestError(409, 'Выгрузка ещё не готова.');
  current.discarded = true;
  if (!current.downloading) {
    try { await clearJob(); }
    catch (error) {
      current.discarded = false;
      console.error('Не удалось удалить временный MP4:', error.message);
      throw new RequestError(500, 'Не удалось удалить временный MP4. Попробуйте ещё раз.');
    }
  }
  return { discarded: true };
}

async function openRecordingFolder() {
  if (process.platform !== 'win32') throw new RequestError(400, 'Открытие папки доступно в Windows.');
  const folder = await fs.realpath(settings.folder).catch(() => null);
  if (!folder || !(await fs.stat(folder).catch(() => null))?.isDirectory()) {
    throw new RequestError(404, 'Папка для записи недоступна.');
  }
  const explorerPath = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe');
  await new Promise((resolve, reject) => {
    const explorer = spawn(explorerPath, [folder], { stdio: 'ignore' });
    explorer.once('error', () => reject(new RequestError(500, 'Не удалось открыть Проводник.')));
    explorer.once('spawn', () => {
      explorer.unref();
      resolve();
    });
  });
  return { opened: true };
}

async function createSnapshot(archive, start, end) {
  await fs.mkdir(cacheDirectory, { recursive: true });
  if (!(await fs.lstat(cacheDirectory)).isDirectory()) throw new Error('Временная папка недоступна.');
  return snapshot(archive, start, end, cacheDirectory);
}

async function cleanupExpiredCache(now) {
  const cache = await fs.lstat(cacheDirectory).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!cache?.isDirectory()) return;
  const root = await fs.realpath(cacheDirectory);
  const inUse = new Set([job?.directory, ...Array.from(playback.values(), entry => entry.directory)]);
  const entries = await fs.readdir(cacheDirectory, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^camera-export-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const directory = path.join(cacheDirectory, entry.name);
    if (inUse.has(directory)) continue;
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || info.mtimeMs >= now - exportRetention) continue;
    const resolved = await fs.realpath(directory);
    if (path.dirname(resolved) !== root) continue;
    await fs.rm(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

function playbackId(clip) {
  return `${path.basename(clip.directory)}/${path.basename(clip.file)}`;
}

function archiveDate(date) {
  const start = /^\d{4}-\d{2}-\d{2}$/.test(date ?? '') ? Date.parse(`${date}T00:00:00+03:00`) : NaN;
  return Number.isFinite(start) && moscowDay(start) === date ? start : NaN;
}

function moscowDay(timestamp) {
  return new Date(timestamp + 3 * 3_600_000).toISOString().slice(0, 10);
}

function availableClip(clip) {
  return clip.closed && clip.size >= 188;
}

async function archiveForScope(scope) {
  if (scope === 'legacy') return inventory(settings.folder, undefined, null, true);
  if (scope && scope !== 'camera') throw new RequestError(400, 'Выберите архив камеры.');
  return scan();
}

async function archiveMonth(month, scope) {
  const start = archiveDate(`${month}-01`);
  if (!Number.isFinite(start)) throw new RequestError(400, 'Выберите месяц архива.');
  const next = new Date(`${month}-01T00:00:00Z`);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const end = next.getTime() - 3 * 3_600_000;
  const { clips } = await archiveForScope(scope);
  const days = new Set();
  for (const clip of clips) {
    if (!availableClip(clip) || clip.start >= end || clip.end <= start) continue;
    const first = start + Math.max(0, Math.floor((clip.start - start) / dayMs)) * dayMs;
    for (let day = first; day < Math.min(end, clip.end); day += dayMs) days.add(moscowDay(day));
  }
  return { days: [...days].sort() };
}

async function archiveDay(date, scope) {
  const start = archiveDate(date);
  if (!Number.isFinite(start)) throw new RequestError(400, 'Выберите дату архива.');
  const { clips } = await archiveForScope(scope);
  return {
    start,
    segments: clips.filter(clip => availableClip(clip) && clip.start < start + dayMs && clip.end > start)
      .map(clip => ({ id: playbackId(clip), start: clip.start, end: clip.end, size: clip.size })),
  };
}

async function removePlayback(id, entry) {
  await fs.rm(entry.directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  playback.delete(id);
}

async function leasePlayback(id, scope) {
  if (!/^session-\d{13}-[0-9a-f-]{36}\/part-\d{9}\.ts$/.test(id ?? '')) {
    throw new RequestError(404, 'Фрагмент архива недоступен.');
  }
  if (scope && scope !== 'legacy' && scope !== 'camera') throw new RequestError(400, 'Выберите архив камеры.');
  const cacheId = `${scope === 'legacy' ? 'legacy' : settings.cameraId}/${id}`;
  const { clips } = await archiveForScope(scope);
  const clip = clips.find(item => availableClip(item) && playbackId(item) === id);
  if (!clip) throw new RequestError(404, 'Фрагмент больше не доступен. Обновите день архива.');
  const cached = playback.get(cacheId);
  if (cached) {
    playback.delete(cacheId);
    playback.set(cacheId, cached);
    cached.readers++;
    return cached;
  }
  if (playback.size >= 3) {
    const idle = [...playback].find(([, entry]) => entry.readers === 0);
    if (!idle) throw new RequestError(409, 'Дождитесь загрузки текущего фрагмента.');
    await removePlayback(...idle);
  }
  const staged = await createSnapshot({ clips: [clip] }, clip.start, clip.end);
  const controller = new AbortController();
  const entry = {
    directory: staged.directory, readers: 1, controller, cacheId,
    file: playbackMp4(staged, controller.signal).catch(() => null),
  };
  playback.set(cacheId, entry);
  return entry;
}

function mediaRange(header, size) {
  if (!header) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return suffix > 0 ? { start: Math.max(0, size - suffix), end: size - 1 } : null;
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : null;
}

async function servePlayback(request, response, id, scope) {
  const entry = await serialize(() => leasePlayback(id, scope));
  try {
    const file = await entry.file;
    if (!file) throw new RequestError(422, 'Не удалось подготовить этот фрагмент к просмотру.');
    const { size } = await fs.stat(file);
    const range = mediaRange(request.headers.range, size);
    response.setHeader('Accept-Ranges', 'bytes');
    if (!range) {
      response.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return response.end();
    }
    response.setHeader('Content-Type', 'video/mp4');
    response.setHeader('Content-Length', range.end - range.start + 1);
    if (request.headers.range) {
      response.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    }
    response.writeHead(request.headers.range ? 206 : 200);
    await pipeline(createReadStream(file, range), response);
  } finally {
    entry.readers--;
    if (!(await entry.file) && entry.readers === 0) {
      await serialize(() => entry.readers === 0 && playback.get(entry.cacheId) === entry && removePlayback(entry.cacheId, entry));
    }
  }
}

async function rememberExportSize(info, key) {
  const ratio = info.size / info.sourceSize;
  if (info.available < 10_000 || !Number.isFinite(ratio) || ratio <= 0) return;
  exportSizing = { key, ratio };
  const staged = exportSizeFile + '.new';
  await fs.mkdir(dataDirectory, { recursive: true });
  await fs.writeFile(staged, JSON.stringify(exportSizing) + '\n');
  await fs.rename(staged, exportSizeFile);
}

function exportRegion(region) {
  if (region == null) return undefined;
  const { size, x, y } = region;
  const edge = 1 - size / 100;
  if (!Number.isInteger(size) || size < 10 || size > 95 || size % 5
    || ![x, y].every(value => Number.isFinite(value) && value >= 0 && value <= edge)) {
    throw new RequestError(400, 'Выберите область внутри кадра размером от 10 до 95%.');
  }
  return { size, x, y };
}

async function beginExport({ start, end, region, scope }) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end
    || start < 0 || end > Date.now() + 60_000) {
    throw new RequestError(400, 'Проверьте даты. Конец должен быть позже начала и не в будущем.');
  }
  if (job?.state === 'working' || job?.downloading) throw new RequestError(409, 'Дождитесь окончания текущей выгрузки.');
  const crop = exportRegion(region);
  await clearJob();
  const archive = await archiveForScope(scope);
  const frozen = await createSnapshot(archive, start, end);
  const archiveKey = planSettingsKey();
  const current = {
    id: randomUUID(), state: 'working', message: '', controller: new AbortController(),
    directory: frozen.directory, progress: { stage: 'preparing' },
    archiveLabel: scope === 'legacy' ? 'Старый архив' : (cameras.find(camera => camera.id === settings.cameraId)?.name || 'Выбранная камера'),
  };
  job = current;
  current.promise = (async () => {
    try {
      current.info = await exportMp4(frozen, start, end, current.controller.signal, progress => {
        current.progress = progress;
      }, crop);
      if (current.info) {
        if (!crop) {
          await rememberExportSize(current.info, archiveKey).catch(error => {
            console.error('Не удалось сохранить оценку размера MP4:', error.message);
          });
        }
        current.filename = `camera-${new Date(start).toISOString().slice(0, 19).replaceAll(':', '-')}.mp4`;
        current.state = 'ready';
      } else {
        current.state = 'error';
        current.message = 'За выбранное время доступной записи пока нет.';
      }
    } catch (error) {
      if (!current.controller.signal.aborted) console.error('Ошибка экспорта:', error.message);
      current.state = 'error';
      current.message = 'Не удалось подготовить MP4. Проверьте свободное место и попробуйте снова.';
    } finally {
      delete current.progress;
      current.expires = Date.now() + (current.state === 'ready' ? exportRetention : 60_000);
    }
  })();
  return { id: current.id };
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new RequestError(415, 'Ожидается запрос JSON.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) throw new RequestError(413, 'Слишком большой запрос.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw new RequestError(400, 'Не удалось прочитать запрос.'); }
}

function json(response, code, payload) {
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

async function handle(request, response) {
  if (stopping) throw new RequestError(503, 'Видеорегистратор завершает работу.');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
  const route = new URL(request.url, origin);
  const foreignApiRequest = route.pathname.startsWith('/api/')
    && (request.headers['sec-fetch-site'] === 'cross-site'
      || (request.headers.origin && request.headers.origin !== origin));
  if (request.headers.host !== host || foreignApiRequest) {
    throw new RequestError(403, 'Откройте приложение по его локальному адресу.');
  }

  if (request.method === 'GET') {
    const page = staticPages.get(route.pathname);
    if (page) {
      const [filename, contentType] = page;
      const content = await fs.readFile(path.join(project, 'public', filename));
      response.writeHead(200, { 'Content-Type': contentType });
      return response.end(content);
    }
    if (route.pathname === '/api/state') return json(response, 200, status());
    if (route.pathname === '/api/archive/day') {
      return json(response, 200, await serialize(() => archiveDay(route.searchParams.get('date'), route.searchParams.get('scope'))));
    }
    if (route.pathname === '/api/archive/month') {
      return json(response, 200, await serialize(() => archiveMonth(route.searchParams.get('month'), route.searchParams.get('scope'))));
    }
    if (route.pathname === '/api/archive/video') {
      return servePlayback(request, response, route.searchParams.get('id'), route.searchParams.get('scope'));
    }
    if (route.pathname === '/api/frame') {
      previewAt = Date.now();
      const { frame, frameAt } = previewSlot();
      if (!frame || previewAt - frameAt > 3000) {
        response.writeHead(204);
        return response.end();
      }
      response.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': frame.length });
      return response.end(frame);
    }
    if (route.pathname === '/api/download') {
      const current = job;
      if (current?.state !== 'ready' || current.discarded || current.id !== route.searchParams.get('id')) {
        throw new RequestError(404, 'Файл выгрузки недоступен.');
      }
      current.downloading = (current.downloading || 0) + 1;
      try {
        const file = path.join(current.directory, 'export.mp4');
        const stat = await fs.stat(file);
        response.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': stat.size,
          'Content-Disposition': `attachment; filename="${current.filename}"`,
        });
        await pipeline(createReadStream(file), response);
      } finally {
        current.downloading--;
        if (current.discarded && !current.downloading) {
          await serialize(async () => {
            if (job === current && !current.downloading) await clearJob();
          }).catch(error => console.error('Не удалось удалить временный MP4:', error.message));
        }
      }
      return;
    }
  }

  if (request.method === 'POST') {
    const body = await readJson(request);
    if (route.pathname === '/api/open-recording-folder') return json(response, 200, await openRecordingFolder());
    if (route.pathname === '/api/cameras') return json(response, 200, await serialize(() => saveCamera(body)));
    if (route.pathname === '/api/archive/bind-legacy') return json(response, 200, await serialize(() => bindLegacyArchive(body)));
    if (route.pathname === '/api/camera/switch') return json(response, 200, await serialize(() => switchCamera(body)));
    if (route.pathname === '/api/camera/find-stream') return json(response, 200, await findCameraStream(body));
    if (route.pathname === '/api/settings') return json(response, 200, await serialize(() => saveSettings(body)));
    if (route.pathname === '/api/preview-settings') {
      return json(response, 200, await serialize(() => savePreviewSettings(body)));
    }
    if (route.pathname === '/api/record') return json(response, 200, await changeRecording(body?.enabled));
    if (route.pathname === '/api/schedule/estimate') return json(response, 200, await planQuote(body));
    if (route.pathname === '/api/schedule/measure') return json(response, 200, await sampleScheduleRate());
    if (route.pathname === '/api/schedule') return json(response, 200, await serialize(() => createPlan(body)));
    if (route.pathname === '/api/schedule/cancel') return json(response, 200, await serialize(async () => {
      if (openPlan(plan)) await finishPlan('cancelled', plan.started ? 'Запись остановлена вручную.' : 'Расписание отменено.');
      await scan();
      await maintainPreview();
      return status();
    }));
    if (route.pathname === '/api/export') return json(response, 202, await serialize(() => beginExport(body ?? {})));
    if (route.pathname === '/api/export/discard') {
      return json(response, 200, await serialize(() => discardExport(body?.id)));
    }
  }
  throw new RequestError(404, 'Страница не найдена.');
}

const server = createServer((request, response) => {
  handle(request, response).catch(error => {
    if (response.headersSent || response.destroyed) return response.destroy();
    const message = error instanceof RequestError ? error.message : 'Операция не выполнена. Проверьте папку архива и повторите.';
    if (!(error instanceof RequestError)) console.error(error.message);
    json(response, error.status || 500, { message });
  });
});
await new Promise((resolve, reject) => {
  server.once('error', error => {
    reject(error.code === 'EADDRINUSE'
      ? new Error(`Порт ${port} уже занят. Закройте ранее запущенный видеорегистратор и попробуйте снова.`)
      : error);
  });
  server.listen(port, '127.0.0.1', resolve);
});
nextCacheCleanup = Date.now();
try {
  await serialize(maintain);
} catch (error) {
  await shutdown();
  throw error;
}
timer = setInterval(queueMaintenance, 1200);
console.log(`Видеорегистратор открыт по адресу ${origin}${demo ? ' (тестовый поток)' : ''}`);
if (args.includes('--open') && process.platform === 'win32' && !process.versions.electron) {
  const browser = spawn('cmd.exe', ['/d', '/c', `start "" ${origin}/`], {
    windowsHide: true, windowsVerbatimArguments: true, stdio: 'ignore',
  });
  browser.on('error', () => {});
}

export { origin };

export async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  const closed = new Promise(resolve => server.close(resolve));
  const current = job;
  current?.controller.abort();
  for (const entry of playback.values()) entry.controller.abort();
  await serialize(async () => {
    await Promise.all([closeWorker(main), closeWorker(viewer)]);
    await current?.promise;
    if (!current?.downloading) await clearJob();
    for (const [id, entry] of playback) {
      await entry.file;
      if (entry.readers === 0) await removePlayback(id, entry);
    }
  }).catch(error => console.error(error.message));
  await closed;
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
