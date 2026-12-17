import { createArchivePlayer, createRegionTools } from './playback.js';

const byId = id => document.getElementById(id);
const recordingLabels = {
  off: 'Запись выключена',
  starting: 'Подключение',
  on: 'Идёт запись',
  retry: 'Повтор подключения',
};
const dateFormat = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'medium',
});
const dateInputFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Moscow',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const numberFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const displayDate = timestamp => timestamp ? dateFormat.format(timestamp) : '—';
const formatSize = bytes => bytes >= 1e9
  ? `${numberFormat.format(bytes / 1e9)} ГБ`
  : `${numberFormat.format(bytes / 1e6)} МБ`;

function formatArchiveDuration(durationMs) {
  if (!durationMs) return '—';
  const seconds = Math.max(1, Math.round(durationMs / 1000));
  if (seconds < 60) return `≈ ${seconds} с`;
  const minutes = Math.round(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (!hours) return `≈ ${minutes} мин`;
  const remainder = minutes % 60;
  return remainder ? `≈ ${hours} ч ${remainder} мин` : `≈ ${hours} ч`;
}

function formatVideoDuration(durationMs) {
  const seconds = Math.max(1, Math.round(durationMs / 1000));
  const units = [[Math.floor(seconds / 3600), 'ч'], [Math.floor(seconds / 60) % 60, 'мин'], [seconds % 60, 'с']];
  return units.filter(([value]) => value).map(([value, unit]) => value + ' ' + unit).join(' ');
}

let state;
let dirty = false;
let recorderDirty = false;
let cameraDirty = false;
function updateDirty() { dirty = recorderDirty || cameraDirty; }
let busy = false;
let previewSaving = false;
let pendingPreview;
let watching = false;
let viewVersion = 0;
let imageUrl;
let notice = '';
let noticeError = false;
let dismissedNotice = '';
let lastNotice = '';
let appOffline = false;
let exportPending = false;
const dismissedExportKey = 'camera.export.dismissed';
let dismissedExport;
let discardingExport;
let discardedExport;
let archiveMode = false;
let archiveScope = 'camera';
let legacyPromptDeferred = false;
let scheduleForm;
let selectedCameraId = '';

const preview = byId('preview');
const cameraPanel = preview.closest('.camera');
const fullscreenButton = byId('fullscreen-button');
const compactButton = byId('compact-button');
const compactRestore = byId('compact-restore');
const compactResize = byId('compact-resize');
const windowTitlebar = byId('window-titlebar');
if (window.cameraDesktop?.windowControl) {
  windowTitlebar.hidden = false;
  for (const action of ['minimize', 'maximize', 'close']) {
    byId(`window-${action}`).addEventListener('click', () => window.cameraDesktop.windowControl(action));
  }
  windowTitlebar.addEventListener('dblclick', event => {
    if (!event.target.closest('button')) window.cameraDesktop.windowControl('maximize');
  });
}
const updateButton = byId('app-update');
let changingCompactView = false;
const scopedArchiveApi = (url, data) => api(url + (url.includes('?') ? '&' : '?') + 'scope=' + encodeURIComponent(archiveScope), data);
const archivePlayer = createArchivePlayer({ api: scopedArchiveApi, exportRange, formatVideoDuration, formatSize, renderExportProgress, getArchiveScope: () => archiveScope });
const liveRegion = createRegionTools('live');
const setupDialog = byId('archive-setup');
const setupForm = byId('archive-setup-form');
const setupFolder = byId('archive-setup-folder');
const setupLimit = byId('archive-setup-limit');
const legacyDialog = byId('legacy-binding-dialog');

function showLegacyBinding() {
  if (!state?.legacyStorage?.count || legacyDialog.open) return;
  legacyPromptDeferred = true;
  const choice = byId('legacy-binding-camera');
  choice.replaceChildren(new Option('Выберите вариант', ''), new Option('Оставить отдельно', 'separate'),
    ...(state.cameras ?? []).map(camera => new Option(camera.name, camera.id)));
  choice.value = state.legacyBinding.pending ? '' : (state.legacyBinding.cameraId || 'separate');
  byId('legacy-binding-error').hidden = true;
  legacyDialog.showModal();
}
byId('legacy-binding-open').addEventListener('click', showLegacyBinding);
byId('legacy-binding-later').addEventListener('click', () => legacyDialog.close());
byId('legacy-binding-form').addEventListener('submit', async event => {
  event.preventDefault();
  const choice = byId('legacy-binding-camera').value;
  const submit = event.currentTarget.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    state = await api('/api/archive/bind-legacy', { cameraId: choice === 'separate' ? '' : choice });
    legacyDialog.close();
    if (archiveMode) {
      archivePlayer.close(true);
      archivePlayer.open((archiveScope === 'legacy' ? state.legacyStorage : state.storage).last);
    }
    render(state);
  } catch (error) {
    byId('legacy-binding-error').textContent = error.message;
    byId('legacy-binding-error').hidden = false;
  } finally { submit.disabled = false; }
});

if (window.cameraDesktop?.availableUpdate) {
  const showUpdate = version => {
    updateButton.hidden = !version;
    updateButton.title = version ? `Доступна версия ${version}` : '';
  };
  window.cameraDesktop.onUpdateAvailable(showUpdate);
  void window.cameraDesktop.availableUpdate().then(showUpdate).catch(() => {});
  updateButton.addEventListener('click', () => {
    void window.cameraDesktop.openUpdate().catch(error => setNotice(error.message, true));
  });
}

try { dismissedExport = localStorage.getItem(dismissedExportKey); }
catch { /* The browser may have disabled local storage. */ }

function rememberDismissedExport(id) {
  dismissedExport = id;
  try {
    if (id) localStorage.setItem(dismissedExportKey, id);
    else localStorage.removeItem(dismissedExportKey);
  } catch { /* The selection still applies to the current page. */ }
}

function formatClock(value) {
  const parts = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!parts) return null;
  const [, hours, minutes, seconds = '00'] = parts;
  if (Number(hours) > 23 || Number(minutes) > 59 || Number(seconds) > 59) return null;
  return `${hours.padStart(2, '0')}:${minutes}:${seconds}`;
}

function readBoundary(boundary) {
  const date = byId(`range-${boundary}-date`);
  const time = byId(`range-${boundary}-time`);
  const clock = formatClock(time.value);
  if (!clock) {
    time.setCustomValidity('Введите время от 00:00 до 23:59:59, например 09:30.');
    time.reportValidity();
    return NaN;
  }
  time.value = clock;
  return Date.parse(`${date.value}T${clock}+03:00`);
}

function setBoundary(boundary, timestamp) {
  const [date, clock] = dateInputFormat.format(timestamp).split(' ');
  byId(`range-${boundary}-date`).value = date;
  const time = byId(`range-${boundary}-time`);
  time.value = clock;
  time.setCustomValidity('');
}

function rangeError(text = '') {
  const feedback = byId('range-error');
  feedback.textContent = text;
  feedback.hidden = !text;
}

function fillRecentRange() {
  const end = Date.now();
  setBoundary('start', end - 15 * 60_000);
  setBoundary('end', end);
  rangeError();
}

async function api(url, data) {
  const response = await fetch(url, data === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || 'Операция не выполнена.');
  return result;
}

function setNotice(text = '', error = false) {
  notice = text;
  noticeError = error;
  dismissedNotice = '';
  renderNotice();
}

function renderNotice() {
  const message = byId('notice');
  const problem = appOffline ? 'Видеорегистратор недоступен. Проверьте окно приложения.' : state?.credentialsIssue || state?.legacyBindingsIssue || state?.archiveIssue
    || (state?.wanted ? state.captureIssue : '');
  const text = problem || notice || (state?.demo ? 'Открыт тестовый видеопоток.' : '');
  if (text !== lastNotice) dismissedNotice = '';
  lastNotice = text;
  message.hidden = !text || text === dismissedNotice;
  byId('notice-text').textContent = text;
  message.dataset.error = Boolean(problem || noticeError);
}

byId('notice-close').addEventListener('click', () => {
  dismissedNotice = lastNotice;
  renderNotice();
});

function fillSettings() {
  fillRecorderSettings();
  fillCameraSettings();
}

function fillRecorderSettings() {
  const { folder, maxBytes, seconds } = state.settings;
  byId('folder').value = folder;
  byId('limit').value = maxBytes / 1e9;
  byId('seconds').value = seconds;
}

function fillCameraSettings() {
  const { url, username } = state.settings;
  byId('url').value = url;
  byId('username').value = username;
  byId('password').value = '';
  byId('password').placeholder = state.passwordSet ? 'Введён' : 'Введите пароль';
  const camera = state.cameras?.find(item => item.id === selectedCameraId && item.url === url && item.username === username)
    ?? state.cameras?.find(item => item.url === url && item.username === username);
  selectedCameraId = camera?.id ?? '';
  byId('camera-name').value = camera?.name ?? '';
  renderCameras();
}

function renderCameras() {
  const list = byId('saved-camera');
  const entries = state?.cameras ?? [];
  const signature = JSON.stringify(entries.map(camera => [camera.id, camera.name]));
  if (list.dataset.cameras !== signature) {
    list.replaceChildren(new Option('Новая камера', ''), ...entries.map(camera => new Option(camera.name, camera.id)));
    list.dataset.cameras = signature;
  }
  list.value = selectedCameraId;
  renderQuickCamera();
}

function renderQuickCamera() {
  if (!state) return;
  const list = byId('quick-camera');
  const entries = state.cameras ?? [];
  const signature = JSON.stringify(entries.map(camera => [camera.id, camera.name]));
  if (list.dataset.cameras !== signature) {
    list.replaceChildren(new Option('Текущая камера', ''), ...entries.map(camera => new Option(camera.name, camera.id)));
    list.options[0].disabled = true;
    list.dataset.cameras = signature;
  }
  const current = entries.find(camera => camera.url === state.settings.url && camera.username === state.settings.username);
  list.value = current?.id ?? '';
  let reason = '';
  if (state.wanted) reason = 'Для переключения остановите запись.';
  else if (['scheduled', 'recording'].includes(state.schedule?.phase)) reason = 'Для переключения отмените запись по расписанию.';
  else if (dirty) reason = 'Сначала сохраните изменения в настройках.';
  else if (!entries.length) reason = 'Добавьте камеру в настройках подключения.';
  list.disabled = Boolean(reason || busy || appOffline);
  const help = byId('quick-camera-help');
  help.textContent = reason;
  help.hidden = !reason;
  list.title = reason;
}

function showArchiveSetup() {
  setupFolder.value = state.settings.folder;
  setupLimit.value = state.settings.maxBytes / 1e9;
  byId('archive-setup-limit-hint').textContent = 'По умолчанию — ' + formatSize(state.settings.maxBytes);
  setupDialog.showModal();
}

function setupError(message = '') {
  const alert = byId('archive-setup-error');
  alert.textContent = message;
  alert.hidden = !message;
}

function selectPreviewValue(id, value) {
  const select = byId(id);
  select.querySelector('[data-saved]')?.remove();
  const key = String(value);
  if (!Array.from(select.options).some(option => option.value === key)) {
    const option = new Option(`${key} (сохранено)`, key);
    option.dataset.saved = '';
    select.add(option);
  }
  select.value = key;
}

function fillPreviewSettings() {
  if (!state.previewControlsAvailable) return;
  const { width, fps } = state.settings.preview;
  selectPreviewValue('preview-width', width);
  selectPreviewValue('preview-fps', fps);
}

function previewFeedback(text = '') {
  const message = byId('preview-feedback');
  message.textContent = text;
  message.hidden = !text;
}

function renderRecordingQuality() {
  const quality = state.recordingQuality;
  byId('record-quality').hidden = !quality || appOffline;
  if (!quality) return;
  const codec = { h264: 'H.264', hevc: 'H.265', av1: 'AV1', mpeg4: 'MPEG-4' }[quality.codec]
    ?? quality.codec.toUpperCase();
  const fps = numberFormat.format(Math.round(quality.fps * 10) / 10);
  const bitrate = numberFormat.format(Math.round(quality.bitrate / 100_000) / 10);
  const format = byId('record-format');
  format.textContent = `${quality.width}×${quality.height} · ${fps} кадр/с · ${codec} · ${bitrate} Мбит/с`;
  format.title = quality.current ? 'Измерено по текущей записи' : 'Измерено по последнему записанному файлу';
  const bytes = quality.bytesPerHour ?? 0;
  const volume = byId('record-volume');
  volume.hidden = !bytes;
  if (bytes) volume.textContent = '≈ ' + formatSize(Math.round(bytes / 1e6) * 1e6) + '/ч';
}

function render(next) {
  const firstRender = !state;
  state = next;
  renderCameras();
  const version = byId('app-version');
  version.hidden = !state.version;
  version.textContent = state.version ? `Версия ${state.version}` : '';
  if (firstRender) {
    fillSettings();
    fillPreviewSettings();
    if (state.initialSetup && window.cameraDesktop) showArchiveSetup();
  }
  const controlsDisabled = appOffline || busy;
  const streamUrl = state.settings.url ? new URL(state.settings.url) : null;
  byId('camera-ip-label').hidden = state.demo;
  byId('camera-label').textContent = state.demo ? 'Тестовое изображение' : streamUrl?.host ?? 'не задан';
  renderRecordingQuality();
  const cameraSettings = byId('camera-settings');
  cameraSettings.hidden = state.demo || !streamUrl;
  if (streamUrl) cameraSettings.href = `http://${streamUrl.hostname}/`;
  byId('record-button').disabled = controlsDisabled;
  byId('record-button').dataset.active = state.wanted;
  byId('record-button').querySelector('span').textContent = state.wanted ? 'Выключить запись' : 'Включить запись';
  byId('record-status').dataset.mode = state.recording;
  byId('record-status').querySelector('span').textContent = recordingLabels[state.recording];
  if (!state.wanted && state.schedule?.phase === 'scheduled') {
    byId('record-status').querySelector('span').textContent = 'Запланировано';
  }
  scheduleForm?.render(state, appOffline);
  const settingsDisabled = controlsDisabled || state.wanted;
  const scheduled = state.schedule?.phase === 'scheduled';
  byId('folder').disabled = settingsDisabled || scheduled;
  byId('folder-schedule-note').hidden = !scheduled;
  byId('settings-fields').disabled = settingsDisabled;
  byId('camera-fields').disabled = settingsDisabled || scheduled;
  byId('camera-schedule-note').hidden = !scheduled;
  byId('open-recording-folder').disabled = Boolean(appOffline || !state.canOpenFolder);
  byId('save-settings').disabled = settingsDisabled;
  byId('save-camera').disabled = settingsDisabled || scheduled;
  byId('preview-fields').hidden = archiveMode || !state.previewControlsAvailable;
  byId('preview-fields').disabled = appOffline;
  byId('archive-date-controls').hidden = !archiveMode;
  for (const option of byId('preview-fps').options) {
    const unavailable = Number(option.value) > (state.maxPreviewFps ?? 20);
    option.hidden = unavailable;
    option.disabled = unavailable;
  }
  byId('archive-mode').hidden = !state.archivePlaybackAvailable;
  byId('archive-mode').disabled = appOffline && !archiveMode;
  byId('preview-button').hidden = archiveMode;
  byId('preview-button').disabled = appOffline;
  byId('segment-note').textContent = state.seconds < state.settings.seconds
    ? `При таком размере архива файлы будут длиться до ${state.seconds} с. Старые записи удаляются по мере заполнения.`
    : 'При заполнении архива старые записи удаляются.';

  if (!state.legacyStorage?.count) archiveScope = 'camera';
  for (const id of ['archive-scope', 'export-scope']) byId(id).value = archiveScope;
  for (const id of ['archive-scope-label', 'export-scope-label']) byId(id).hidden = !state.legacyStorage?.count;
  const archive = archiveScope === 'legacy' ? state.legacyStorage : state.storage;
  byId('used-label').textContent = `${formatSize(state.storage.bytes)} из ${formatSize(state.settings.maxBytes)}`;
  byId('used').max = state.settings.maxBytes;
  byId('used').value = state.storage.bytes;
  byId('archive-count').textContent = archive.count;
  byId('archive-first').textContent = displayDate(archive.first);
  byId('archive-last').textContent = displayDate(archive.last);
  byId('archive-duration').textContent = formatArchiveDuration(archive.durationMs);
  byId('legacy-binding-open').hidden = !state.legacyStorage?.count;
  byId('fill-range').disabled = !archive.first || appOffline;
  byId('export-fields').disabled = appOffline;
  renderNotice();
  renderExport();
  if (state.legacyStorage?.count && state.legacyBinding?.pending && !state.legacyBindingsIssue
    && !legacyPromptDeferred && !document.querySelector('dialog[open]')) showLegacyBinding();
  if (!archiveMode && watching && (!state.live || appOffline)) showWaiting();
}

function exportMessage(current) {
  if (current?.state !== 'ready') return '';
  const seconds = current.info.available / 1000;
  const duration = seconds >= 60 ? formatVideoDuration(current.info.available) : `${numberFormat.format(seconds)} с`;
  const size = current.info.size ? ` · ${formatSize(current.info.size)}` : '';
  const message = `Готово к скачиванию. ${current.archiveLabel || 'Архив'}: ${duration}${size}.`;
  const gaps = current.info.gaps?.filter(gap => gap.end - gap.start >= 1000);
  if (!gaps?.length) return message;
  const formatTime = timestamp => dateInputFormat.format(Math.round(timestamp / 1000) * 1000);
  const differentDates = formatTime(gaps[0].start).slice(0, 10) !== formatTime(gaps.at(-1).end).slice(0, 10);
  const boundary = timestamp => differentDates
    ? displayDate(Math.round(timestamp / 1000) * 1000)
    : formatTime(timestamp).split(' ')[1];
  const ranges = gaps.slice(0, 3).map(gap => boundary(gap.start) + '–' + boundary(gap.end));
  if (gaps.length > ranges.length) ranges.push(`ещё ${gaps.length - ranges.length}`);
  const missing = Math.round(gaps.reduce((sum, gap) => sum + gap.end - gap.start, 0) / 1000);
  return `${message} По времени архива отсутствует около ${numberFormat.format(missing)} с записи (${ranges.join(', ')}).`;
}

function renderExportProgress(id, working, progress) {
  const panel = byId(id);
  panel.hidden = !working;
  if (!working) return;
  const label = panel.querySelector('.progress-label');
  const percent = panel.querySelector('.progress-percent');
  const bar = panel.querySelector('progress');
  const stage = progress?.stage;
  const message = stage === 'encoding' ? 'Кодируем видео' : stage === 'finishing' ? 'Проверяем MP4' : 'Собираем файлы записи';
  if (label.textContent !== message) label.textContent = message;
  const determinate = stage === 'encoding' && progress.totalMs > 0;
  percent.hidden = !determinate;
  if (determinate) {
    const value = Math.min(99, Math.floor(100 * progress.encodedMs / progress.totalMs));
    bar.value = value;
    percent.textContent = value + '%';
  } else {
    bar.removeAttribute('value');
  }
}

function renderExport() {
  const current = state?.export?.id === discardedExport ? null : state?.export;
  const working = exportPending || current?.state === 'working';
  const dismissed = current && current.id === dismissedExport;
  const deleting = current && current.id === discardingExport;
  const result = byId('export-result');
  const download = byId('download');
  archivePlayer.renderExport({ current: deleting ? null : current, working, blocked: appOffline || working || discardingExport,
    sizeRatio: state?.exportSizeRatio, messageFor: exportMessage });
  renderExportProgress('range-export-progress', working, current?.progress);
  byId('export-button').disabled = Boolean(working || discardingExport);
  byId('export-button').textContent = working ? 'Готовим видео…' : 'Подготовить MP4';
  byId('show-export').hidden = !(dismissed && current.state === 'ready') || Boolean(working || appOffline);
  result.hidden = !current || Boolean(working || dismissed);
  if (result.hidden) return;
  const close = byId('close-export');
  close.disabled = Boolean(deleting || (appOffline && current.state === 'ready'));
  close.title = current.state === 'ready' ? 'Закрыть и удалить временный MP4' : 'Закрыть';
  close.setAttribute('aria-label', close.title);
  result.dataset.error = current.state === 'error';
  download.hidden = current.state !== 'ready' || deleting;
  const message = deleting ? 'Удаляем временный MP4…' : exportMessage(current) || current.message;
  if (current.state === 'ready') {
    download.href = '/api/download?id=' + encodeURIComponent(current.id);
  }
  const feedback = byId('export-message');
  if (feedback.textContent !== message) feedback.textContent = message;
}

async function poll() {
  try {
    const result = await api('/api/state');
    if (result.scheduleAvailable && !scheduleForm) {
      const { createScheduleForm } = await import('./schedule.js');
      scheduleForm = createScheduleForm({ api, formatClock, dateInputFormat, displayDate, formatSize, update: render });
    }
    appOffline = false;
    render(result);
  } catch {
    appOffline = true;
    if (state) render(state);
    else renderNotice();
  } finally {
    setTimeout(poll, state?.export?.state === 'working' || exportPending ? 450 : 1200);
  }
}

function showWaiting() {
  preview.hidden = true;
  byId('live-resolution').hidden = true;
  liveRegion.showMedia();
  byId('view-empty').hidden = false;
  byId('live-badge').hidden = true;
  byId('view-title').textContent = watching ? 'Подключение к камере' : 'Поток не открыт';
  byId('view-caption').textContent = watching
    ? (appOffline ? 'Видеорегистратор недоступен.' : (state?.previewIssue ?? state?.captureIssue) || 'Ожидаем видеопоток.')
    : 'Откройте онлайн-просмотр, чтобы увидеть изображение с камеры.';
}

preview.addEventListener('load', () => {
  if (watching && !archiveMode && !preview.hidden) {
    liveRegion.showMedia(preview);
    const resolution = byId('live-resolution');
    resolution.textContent = `Просмотр: ${preview.naturalWidth}×${preview.naturalHeight}`;
    resolution.hidden = !preview.naturalWidth || !preview.naturalHeight;
  }
});

async function getFrame(version) {
  if (!watching || version !== viewVersion) return;
  const started = performance.now();
  try {
    const response = await fetch('/api/frame', { signal: AbortSignal.timeout(2500) });
    if (response.status === 200) {
      const jpeg = await response.blob();
      if (!watching || version !== viewVersion) return;
      const old = imageUrl;
      imageUrl = URL.createObjectURL(jpeg);
      preview.src = imageUrl;
      preview.hidden = false;
      byId('view-empty').hidden = true;
      byId('live-badge').hidden = false;
      if (old) URL.revokeObjectURL(old);
    } else if (version === viewVersion) {
      showWaiting();
    }
  } catch {
    if (version === viewVersion) showWaiting();
  }
  if (watching && version === viewVersion) {
    const interval = 1000 / (state?.settings.preview?.fps ?? 5);
    setTimeout(() => getFrame(version), Math.max(0, interval - (performance.now() - started)));
  }
}

byId('preview-button').addEventListener('click', event => {
  watching = !watching;
  viewVersion++;
  event.currentTarget.dataset.watching = String(watching);
  showWaiting();
  if (watching) {
    getFrame(viewVersion);
  } else {
    liveRegion.reset();
    preview.removeAttribute('src');
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = undefined;
  }
  byId('live-select-region').hidden = !watching;
});

byId('archive-mode').addEventListener('click', () => {
  archiveMode = !archiveMode;
  viewVersion++;
  byId('live-player').hidden = archiveMode;
  byId('archive-player').hidden = !archiveMode;
  byId('camera-title').textContent = archiveMode ? 'Просмотр архива' : 'Онлайн-просмотр';
  byId('archive-mode').textContent = archiveMode ? 'К онлайн-просмотру' : 'Просмотр архива';
  byId('live-badge').hidden = true;
  render(state);
  if (archiveMode) {
    archivePlayer.open((archiveScope === 'legacy' ? state.legacyStorage : state.storage).last);
  } else {
    archivePlayer.close();
    showWaiting();
    if (watching) getFrame(viewVersion);
  }
});

for (const id of ['archive-scope', 'export-scope']) {
  byId(id).addEventListener('change', event => {
    archiveScope = event.currentTarget.value === 'legacy' ? 'legacy' : 'camera';
    if (archiveMode) {
      archivePlayer.close(true);
      archivePlayer.open((archiveScope === 'legacy' ? state.legacyStorage : state.storage).last);
    }
    render(state);
  });
}

function updateFullscreenButton() {
  const expanded = document.fullscreenElement === cameraPanel || cameraPanel.classList.contains('expanded');
  const label = expanded ? 'Выйти из полного экрана' : 'На весь экран';
  fullscreenButton.setAttribute('aria-label', label);
  fullscreenButton.title = label;
  fullscreenButton.dataset.expanded = String(expanded);
  compactButton.hidden = expanded || !window.cameraDesktop?.setCompactView;
}

function expandInPage(expanded) {
  cameraPanel.classList.toggle('expanded', expanded);
  document.querySelectorAll('.topbar, #notice, .layout > .column:last-child').forEach(element => {
    element.inert = expanded;
  });
  updateFullscreenButton();
}

fullscreenButton.addEventListener('click', async () => {
  if (document.fullscreenElement === cameraPanel) {
    await document.exitFullscreen();
    return;
  }
  if (cameraPanel.classList.contains('expanded')) {
    expandInPage(false);
    return;
  }
  if (document.fullscreenEnabled) {
    try {
      await cameraPanel.requestFullscreen();
      return;
    } catch {
      // Some embedded browsers deny native fullscreen but allow the page to fill its viewport.
    }
  }
  expandInPage(true);
});
async function changeCompactView(enabled) {
  if (changingCompactView) return;
  const video = archiveMode ? cameraPanel.querySelector('video.playback-visible') : null;
  const ratio = archiveMode ? video?.videoWidth / video?.videoHeight : preview.naturalWidth / preview.naturalHeight;
  const aspectRatio = Number.isFinite(ratio) && ratio >= 0.5 && ratio <= 4 ? ratio : 16 / 9;
  changingCompactView = true;
  try {
    await window.cameraDesktop.setCompactView(enabled, aspectRatio);
    document.body.classList.toggle('compact-view', enabled);
    document.body.classList.remove('compact-controls-hidden');
    clearTimeout(compactHideTimer);
    byId('window-maximize').disabled = enabled;
    compactRestore.hidden = !enabled;
    compactResize.hidden = !enabled;
    (enabled ? compactRestore : compactButton).focus();
  } catch (error) {
    setNotice(error.message, true);
  } finally {
    changingCompactView = false;
  }
}

compactButton.addEventListener('click', () => changeCompactView(true));
compactRestore.addEventListener('click', () => changeCompactView(false));
let compactDrag;
let compactHideTimer;
let compactPointerInside = true;
function updateCompactPointer(inside) {
  compactPointerInside = inside;
  clearTimeout(compactHideTimer);
  if (!document.body.classList.contains('compact-view')) return;
  if (inside) document.body.classList.remove('compact-controls-hidden');
  else compactHideTimer = setTimeout(() => {
    if (!compactPointerInside && !compactDrag && document.body.classList.contains('compact-view')) {
      document.body.classList.add('compact-controls-hidden');
    }
  }, 3000);
}
window.cameraDesktop?.onCompactPointer?.(updateCompactPointer);
document.addEventListener('focusin', event => {
  if (event.target.closest('.window-titlebar, #compact-restore, #compact-resize')) {
    document.body.classList.remove('compact-controls-hidden');
  }
});
compactResize.addEventListener('pointerdown', event => {
  if (event.button !== 0 || !event.isPrimary) return;
  compactDrag = { x: event.screenX, y: event.screenY, width: innerWidth, ratio: innerWidth / innerHeight };
  compactResize.setPointerCapture(event.pointerId);
});
compactResize.addEventListener('pointermove', event => {
  if (!compactDrag || !event.isPrimary) return;
  const { x, y, width, ratio } = compactDrag;
  const dx = event.screenX - x;
  const dy = (event.screenY - y) * ratio;
  window.cameraDesktop.resizeCompactView(width + (Math.abs(dx) >= Math.abs(dy) ? dx : dy));
});
compactResize.addEventListener('lostpointercapture', () => {
  compactDrag = undefined;
  if (!compactPointerInside) updateCompactPointer(false);
});
compactResize.addEventListener('keydown', event => {
  const steps = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 };
  if (!steps[event.key]) return;
  event.preventDefault();
  window.cameraDesktop.resizeCompactView(innerWidth + steps[event.key] * 40);
});
updateFullscreenButton();
document.addEventListener('fullscreenchange', updateFullscreenButton);
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (document.body.classList.contains('compact-view')) {
    void changeCompactView(false);
  } else if (cameraPanel.classList.contains('expanded')) {
    expandInPage(false);
    fullscreenButton.focus();
  }
});

byId('settings-form').addEventListener('input', () => { recorderDirty = true; updateDirty(); renderQuickCamera(); });
byId('camera-form').addEventListener('input', () => { cameraDirty = true; updateDirty(); renderQuickCamera(); });
byId('saved-camera').addEventListener('change', event => {
  selectedCameraId = event.currentTarget.value;
  const camera = state.cameras?.find(item => item.id === selectedCameraId);
  byId('camera-name').value = camera?.name ?? '';
  byId('url').value = camera?.url ?? '';
  byId('username').value = camera?.username ?? 'admin';
  byId('password').value = '';
  const same = camera && camera.url === state.settings.url && camera.username === state.settings.username;
  byId('password').placeholder = same && state.passwordSet ? 'Введён' : 'Введите пароль';
  byId('find-camera-feedback').hidden = true;
  byId('camera-url-confirm').hidden = true;
  byId('confirm-same-camera').checked = false;
  cameraDirty = true;
  updateDirty();
  renderQuickCamera();
});
byId('url').addEventListener('input', () => {
  byId('camera-url-confirm').hidden = true;
  byId('confirm-same-camera').checked = false;
});
let pendingCameraId = '';
const cameraPasswordDialog = byId('camera-password-dialog');
async function selectQuickCamera(id, password) {
  busy = true;
  render(state);
  try {
    const data = { id };
    if (password !== undefined) data.password = password;
    const result = await api('/api/camera/switch', data);
    if (result.passwordRequired) {
      pendingCameraId = id;
      const camera = state.cameras.find(item => item.id === id);
      byId('camera-password-caption').textContent = window.cameraDesktop
        ? `Введите пароль для камеры «${camera?.name ?? ''}». Он будет защищён средствами Windows.`
        : `Введите пароль для камеры «${camera?.name ?? ''}». Он сохранится до выхода из программы.`;
      byId('camera-switch-password').value = '';
      byId('camera-switch-error').hidden = true;
      cameraPasswordDialog.showModal();
      return;
    }
    state = result.state;
    if (cameraPasswordDialog.open) cameraPasswordDialog.close();
    pendingCameraId = '';
    byId('camera-switch-password').value = '';
    fillSettings();
    archivePlayer.close(true);
    liveRegion.reset();
    byId('live-select-region').hidden = !watching;
    viewVersion++;
    showWaiting();
    if (watching && !archiveMode) getFrame(viewVersion);
    setNotice('Камера переключена.');
  } catch (error) {
    if (cameraPasswordDialog.open) {
      byId('camera-switch-error').textContent = error.message;
      byId('camera-switch-error').hidden = false;
    } else setNotice(error.message, true);
  } finally {
    busy = false;
    render(state);
  }
}
byId('quick-camera').addEventListener('change', event => {
  const id = event.currentTarget.value;
  if (id) void selectQuickCamera(id);
});
byId('camera-password-form').addEventListener('submit', event => {
  event.preventDefault();
  if (pendingCameraId && !busy) void selectQuickCamera(pendingCameraId, byId('camera-switch-password').value);
});
byId('camera-password-cancel').addEventListener('click', () => cameraPasswordDialog.close());
cameraPasswordDialog.addEventListener('close', () => {
  pendingCameraId = '';
  byId('camera-switch-password').value = '';
  renderQuickCamera();
});
byId('find-camera-stream').addEventListener('click', async event => {
  const button = event.currentTarget;
  const feedback = byId('find-camera-feedback');
  const fields = ['url', 'username', 'password'];
  const values = fields.map(id => byId(id).value);
  button.disabled = true;
  feedback.hidden = false;
  feedback.textContent = 'Ищем видеопоток…';
  try {
    const result = await api('/api/camera/find-stream', {
      url: values[0].trim(), username: values[1], password: values[2],
    });
    if (fields.some((id, index) => byId(id).value !== values[index])) {
      feedback.textContent = 'Данные камеры изменились. Повторите поиск.';
      return;
    }
    byId('url').value = result.url;
    cameraDirty = true;
    updateDirty();
    feedback.textContent = `Поток найден: ${result.width}×${result.height}. Сохраните настройки.`;
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
setupForm.addEventListener('input', () => setupError());
byId('archive-setup-later').addEventListener('click', () => setupDialog.close());
byId('archive-setup-browse').addEventListener('click', async () => {
  try {
    const folder = await window.cameraDesktop.chooseRecordingFolder(setupFolder.value.trim());
    if (folder) {
      setupFolder.value = folder;
      setupError();
    }
  } catch {
    setupError('Не удалось открыть выбор папки. Укажите путь вручную.');
  }
});
setupDialog.addEventListener('cancel', event => {
  if (byId('archive-setup-save').disabled) event.preventDefault();
});
setupForm.addEventListener('submit', async event => {
  event.preventDefault();
  const seconds = Number(setupForm.elements['archive-setup-minutes'].value) * 60;
  const settings = {
    ...state.settings,
    folder: setupFolder.value.trim(),
    maxBytes: Math.round(setupLimit.valueAsNumber * 1e9),
    seconds,
    password: '',
  };
  const fields = byId('archive-setup-fields');
  const save = byId('archive-setup-save');
  const later = byId('archive-setup-later');
  setupError();
  fields.disabled = save.disabled = later.disabled = true;
  try {
    state = await api('/api/settings', settings);
    fillSettings();
    recorderDirty = cameraDirty = false;
    updateDirty();
    setupDialog.close();
    render(state);
  } catch (error) {
    setupError(error.message);
  } finally {
    fields.disabled = save.disabled = later.disabled = false;
  }
});
byId('open-recording-folder').addEventListener('click', async () => {
  try { await api('/api/open-recording-folder', {}); }
  catch (error) { setNotice(error.message, true); }
});
byId('preview-fields').addEventListener('change', async () => {
  pendingPreview = {
    width: Number(byId('preview-width').value),
    fps: Number(byId('preview-fps').value),
  };
  previewFeedback();
  if (previewSaving) return;
  previewSaving = true;
  try {
    while (pendingPreview) {
      const choice = pendingPreview;
      pendingPreview = undefined;
      if (state.settings.preview.source) choice.source = state.settings.preview.source;
      try {
        render(await api('/api/preview-settings', choice));
      } catch (error) {
        if (!pendingPreview) {
          fillPreviewSettings();
          previewFeedback(error.message);
        }
      }
    }
  } finally {
    previewSaving = false;
  }
});
async function submitSettings(event) {
  event.preventDefault();
  const isCamera = event.currentTarget.id === 'camera-form';
  const name = byId('camera-name').value.trim();
  if (isCamera && name && state.cameras?.some(camera => camera.id !== selectedCameraId
    && camera.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    setNotice('Камера с таким названием уже есть.', true);
    return;
  }
  const body = isCamera ? {
    ...state.settings, url: byId('url').value.trim(), username: byId('username').value,
    password: byId('password').value, cameraId: selectedCameraId,
    confirmSameCamera: byId('confirm-same-camera').checked,
  } : {
    ...state.settings, folder: byId('folder').value.trim(), maxBytes: Math.round(byId('limit').valueAsNumber * 1e9),
    seconds: byId('seconds').valueAsNumber, password: '',
  };
  const previousCameraId = state.settings.cameraId;
  const previousFolder = state.settings.folder;
  busy = true;
  render(state);
  try {
    state = await api('/api/settings', body);
    if (isCamera && name && state.settings.url) {
      const saved = await api('/api/cameras', { id: selectedCameraId, name });
      selectedCameraId = saved.id;
      state.cameras = saved.cameras;
    }
    if (isCamera) {
      fillCameraSettings();
      byId('camera-url-confirm').hidden = true;
      byId('confirm-same-camera').checked = false;
      cameraDirty = false;
    } else {
      fillRecorderSettings();
      recorderDirty = false;
    }
    updateDirty();
    if (previousCameraId !== state.settings.cameraId || previousFolder !== state.settings.folder) {
      if (!state.legacyStorage?.count) archiveScope = 'camera';
      archivePlayer.close(true);
      if (archiveMode) archivePlayer.open((archiveScope === 'legacy' ? state.legacyStorage : state.storage).last);
    }
    setNotice(isCamera ? 'Камера сохранена.' : 'Настройки сохранены.');
  } catch (error) {
    if (isCamera && error.message.startsWith('У этой камеры уже есть архив.')) byId('camera-url-confirm').hidden = false;
    setNotice(error.message, true);
  } finally {
    busy = false;
    render(state);
  }
}
byId('settings-form').addEventListener('submit', submitSettings);
byId('camera-form').addEventListener('submit', submitSettings);

byId('record-button').addEventListener('click', async () => {
  if (!state.wanted && dirty) {
    setNotice('Сохраните изменения в настройках перед включением записи.', true);
    return;
  }
  const enabled = !state.wanted;
  busy = true;
  setNotice();
  render(state);
  try { state = await api('/api/record', { enabled }); }
  catch (error) { setNotice(error.message, true); }
  finally {
    busy = false;
    render(state);
  }
});

byId('fill-range').addEventListener('click', () => {
  const archive = archiveScope === 'legacy' ? state.legacyStorage : state.storage;
  setBoundary('start', Math.floor(archive.first / 1000) * 1000);
  setBoundary('end', Math.min(Date.now(), Math.ceil(archive.last / 1000) * 1000));
  rangeError();
});
byId('recent-range').addEventListener('click', fillRecentRange);
byId('close-export').addEventListener('click', async () => {
  const current = state?.export;
  if (!current || discardingExport) return;
  if (current.state === 'ready') {
    discardingExport = current.id;
    rangeError();
    renderExport();
    try {
      await api('/api/export/discard', { id: current.id });
      discardedExport = current.id;
      if (state.export?.id === current.id) state.export = null;
      if (dismissedExport === current.id) rememberDismissedExport();
    } catch (error) {
      rangeError(error.message);
      return;
    } finally {
      discardingExport = undefined;
      renderExport();
    }
  } else {
    rememberDismissedExport(current.id);
    renderExport();
  }
  byId('export-button').focus();
});
byId('show-export').addEventListener('click', () => {
  rememberDismissedExport();
  renderExport();
  byId('download').focus();
});
for (const id of ['download', 'archive-download']) {
  byId(id).addEventListener('click', () => {
    if (state?.export?.state === 'ready') rememberDismissedExport(state.export.id);
  });
}
byId('export-fields').addEventListener('input', event => {
  if (event.target.type === 'text') event.target.setCustomValidity('');
  rangeError();
});

async function exportRange(start, end, region) {
  if (exportPending || state.export?.state === 'working') throw new Error('Дождитесь окончания текущей выгрузки.');
  exportPending = true;
  rangeError();
  renderExport();
  try {
    const { id } = await api('/api/export', { start, end, region, scope: archiveScope });
    if (state.export?.id !== id) state.export = { id, state: 'working' };
    return id;
  } finally {
    exportPending = false;
    renderExport();
  }
}

byId('export-form').addEventListener('submit', async event => {
  event.preventDefault();
  const start = readBoundary('start');
  if (!Number.isFinite(start)) return;
  const end = readBoundary('end');
  if (!Number.isFinite(end)) return;
  if (start >= end) {
    rangeError('Конец интервала должен быть позже начала.');
    return;
  }
  try { await exportRange(start, end); }
  catch (error) { rangeError(error.message); }
});

for (const id of ['settings-panel', 'connection-panel', 'export-panel']) {
  const panel = byId(id);
  const key = `camera.${id}.open`;
  try { panel.open = localStorage.getItem(key) === 'true'; }
  catch { /* The HTML starts with collapsed panels if browser storage is unavailable. */ }
  panel.addEventListener('toggle', () => {
    try { localStorage.setItem(key, String(panel.open)); }
    catch { /* The panel still works for the current page. */ }
  });
}

fillRecentRange();
poll();
