const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, screen, Tray, shell } = require('electron');
const { existsSync, mkdirSync } = require('node:fs');
const path = require('node:path');
const { installerUpdate } = require('./updates.cjs');

const name = 'Видеорегистратор';
const demo = process.argv.includes('--demo');
const profile = process.env.CAMERA_DATA_DIR
  ? path.resolve(process.env.CAMERA_DATA_DIR, 'desktop')
  : path.join(app.getPath('appData'), demo ? 'CameraRecorder-Demo' : 'CameraRecorder');
const icon = state => path.join(__dirname, 'icons', `${state}.png`);
const appIcon = path.join(__dirname, 'icons', 'app.ico');

let server;
let window;
let tray;
let timer;
let trayStatus;
let windowShown = false;
let taskbarDots;
let blinkOn = false;
let taskbarDotState;
let exiting = false;
let canQuit = false;
let confirmingExit = false;
let regularWindow = null;
let compactPointerTimer;
let compactPointerInside;
let availableUpdate = null;
let updateCheck;

function showWindow() {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  if (app.isPackaged && !demo && !exiting) void checkForUpdate();
}

function openWindow() {
  window = new BrowserWindow({
    title: demo ? `${name} (демо)` : name,
    icon: appIcon,
    width: 1500,
    height: 980,
    minWidth: 720,
    minHeight: 540,
    frame: false,
    show: false,
    backgroundColor: '#11161d',
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: !app.isPackaged,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });
  window.on('close', event => {
    if (canQuit) return;
    event.preventDefault();
    window.hide();
  });
  window.on('show', () => { windowShown = true; });
  window.on('hide', () => {
    windowShown = false;
    setTaskbarDot();
  });
  window.once('ready-to-show', showWindow);
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  return window.loadURL(server.origin);
}

function resizeCompactView(requestedWidth) {
  const { aspectRatio } = regularWindow;
  const bounds = window.getBounds();
  const [contentWidth, contentHeight] = window.getContentSize();
  const { width, height } = screen.getDisplayMatching(bounds).workAreaSize;
  const minimumWidth = Math.max(300, Math.ceil(160 * aspectRatio));
  const maximumWidth = Math.min(width - (bounds.width - contentWidth),
    Math.floor((height - (bounds.height - contentHeight)) * aspectRatio));
  const nextWidth = Math.max(minimumWidth, Math.min(maximumWidth, Math.round(requestedWidth)));
  window.setContentSize(nextWidth, Math.round(nextWidth / aspectRatio));
}

function setCompactView(enabled, aspectRatio) {
  if (enabled === Boolean(regularWindow)) return;
  if (enabled) {
    regularWindow = { bounds: window.getNormalBounds(), maximized: window.isMaximized(), aspectRatio };
    if (regularWindow.maximized) window.unmaximize();
    window.setMaximizable(false);
    window.setMinimumSize(300, 160);
    window.setAspectRatio(aspectRatio);
    resizeCompactView(Math.min(560, 400 * aspectRatio));
    compactPointerInside = undefined;
    compactPointerTimer = setInterval(() => {
      if (!window || window.isDestroyed() || !regularWindow) return;
      const { x, y } = screen.getCursorScreenPoint();
      const bounds = window.getBounds();
      const inside = window.isVisible() && x >= bounds.x && y >= bounds.y
        && x < bounds.x + bounds.width && y < bounds.y + bounds.height;
      if (inside !== compactPointerInside) {
        compactPointerInside = inside;
        window.webContents.send('camera:compact-pointer', inside);
      }
    }, 250);
    return;
  }
  clearInterval(compactPointerTimer);
  compactPointerTimer = undefined;
  compactPointerInside = undefined;
  const { bounds, maximized } = regularWindow;
  regularWindow = null;
  window.setAspectRatio(0);
  window.setMaximizable(true);
  window.setMinimumSize(720, 540);
  window.setBounds(bounds);
  if (maximized) window.maximize();
}

async function changeRecording() {
  try { await server.changeRecording(!server.status().wanted); }
  catch (error) { dialog.showErrorBox(name, error.message); }
  updateIndicators();
}

async function requestExit() {
  if (confirmingExit || exiting) return;
  const { wanted, schedule } = server.status();
  const scheduled = schedule?.phase === 'scheduled';
  if (wanted || scheduled) {
    confirmingExit = true;
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: name,
      message: wanted ? 'Остановить запись и выйти?' : 'Выйти из видеорегистратора?',
      detail: scheduled
        ? 'Запись по расписанию запускается, только пока работает видеорегистратор.'
        : 'Текущий файл будет завершён перед выходом.',
      buttons: ['Остаться', 'Выйти'],
      defaultId: 0,
      cancelId: 0,
    });
    confirmingExit = false;
    if (response !== 1) return;
  }
  app.quit();
}

function setTaskbarDot(state) {
  if (taskbarDotState === state) return;
  taskbarDotState = state;
  const dot = taskbarDots[state];
  window.setOverlayIcon(dot?.image ?? null, dot?.label ?? '');
}

function updateIndicators() {
  const { wanted, recording, captureIssue, archiveIssue, schedule } = server.status();
  blinkOn = recording === 'on' && !blinkOn;
  const planned = schedule?.phase === 'scheduled';
  const state = recording === 'on' ? 'recording' : (wanted || planned) ? 'waiting' : 'idle';
  const trayIcon = state === 'recording' && !blinkOn ? 'recording-unlit' : state;
  const dot = trayIcon === 'waiting' ? 'idle' : trayIcon;
  setTaskbarDot(windowShown ? dot : undefined);
  const message = {
    on: 'Идёт запись',
    off: planned ? 'Ожидание записи по расписанию' : 'Запись выключена',
    starting: 'Запись запускается',
    retry: captureIssue || archiveIssue || 'Восстанавливаем запись',
  }[recording];
  const key = `${state}|${message}|${wanted}`;
  if (state === 'recording' || key !== trayStatus) {
    tray.setImage(icon(trayIcon));
  }
  if (key === trayStatus) return;
  trayStatus = key;
  tray.setToolTip(`${name}${demo ? ' (демо)' : ''} — ${message}`.slice(0, 120));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: message, enabled: false },
    { type: 'separator' },
    { label: 'Открыть', click: showWindow },
    { label: wanted ? 'Остановить запись' : 'Включить запись', click: changeRecording },
    { type: 'separator' },
    { label: 'Выйти', click: requestExit },
  ]));
}

async function start() {
  Menu.setApplicationMenu(null);
  process.env.CAMERA_DATA_DIR ||= profile;
  if (app.isPackaged) {
    process.env.CAMERA_FFMPEG_DIR = path.join(process.resourcesPath, 'ffmpeg');
    if (!demo) {
      const directory = path.dirname(process.execPath);
      const previous = path.join(directory, 'Записи');
      process.env.CAMERA_DEFAULT_RECORDING_FOLDER ||= existsSync(previous) ? previous : path.join(directory, 'Recordings');
    }
  }
  server = await import('../server.mjs');
  ipcMain.handle('camera:available-update', event => {
    if (event.sender === window?.webContents && event.senderFrame?.url === `${server.origin}/`) {
      return availableUpdate?.version ?? null;
    }
    return null;
  });
  ipcMain.handle('camera:open-update', event => {
    if (event.sender === window?.webContents && event.senderFrame?.url === `${server.origin}/`) {
      return offerUpdate();
    }
  });
  ipcMain.handle('camera:set-compact-view', (event, enabled, aspectRatio) => {
    if (event.sender !== window?.webContents || event.senderFrame?.url !== `${server.origin}/`
      || typeof enabled !== 'boolean' || !Number.isFinite(aspectRatio) || aspectRatio < 0.5 || aspectRatio > 4) {
      throw new Error('Не удалось изменить размер окна видеорегистратора.');
    }
    setCompactView(enabled, aspectRatio);
  });
  ipcMain.on('camera:resize-compact-view', (event, width) => {
    if (event.sender === window?.webContents && event.senderFrame?.url === `${server.origin}/`
      && regularWindow && Number.isFinite(width)) resizeCompactView(width);
  });
  ipcMain.on('camera:window-control', (event, action) => {
    if (event.sender !== window?.webContents || event.senderFrame?.url !== `${server.origin}/`) return;
    if (action === 'minimize') window.minimize();
    else if (action === 'maximize' && !regularWindow) {
      if (window.isMaximized()) window.unmaximize();
      else window.maximize();
    } else if (action === 'close') window.close();
  });
  ipcMain.handle('camera:choose-recording-folder', async (event, currentPath) => {
    if (event.sender !== window?.webContents || event.senderFrame?.url !== `${server.origin}/`) {
      throw new Error('Выбор папки доступен из окна видеорегистратора.');
    }
    const defaultPath = typeof currentPath === 'string' && path.isAbsolute(currentPath)
      ? currentPath
      : server.status().settings.folder;
    const result = await dialog.showOpenDialog(window, {
      title: 'Папка для записи',
      defaultPath,
      buttonLabel: 'Выбрать папку',
      properties: ['openDirectory'],
    });
    return result.canceled ? null : result.filePaths[0];
  });
  taskbarDots = {
    idle: { image: nativeImage.createFromPath(icon('taskbar-idle')), label: 'Запись не идёт' },
    recording: { image: nativeImage.createFromPath(icon('taskbar-recording')), label: 'Идёт запись' },
  };
  tray = new Tray(icon('idle'));
  tray.on('double-click', showWindow);
  updateIndicators();
  timer = setInterval(updateIndicators, 750);
  await openWindow();
}

function checkForUpdate() {
  if (updateCheck) return updateCheck;
  updateCheck = installerUpdate(app.getVersion()).then(update => {
    if (exiting || !window || window.isDestroyed()) return;
    availableUpdate = update;
    window.webContents.send('camera:update-available', update?.version ?? null);
  }).catch(() => {}).finally(() => { updateCheck = undefined; });
  return updateCheck;
}

async function offerUpdate() {
  const update = availableUpdate;
  if (!update || exiting || window.isDestroyed() || !window.isVisible()) return;
  const { response } = await dialog.showMessageBox(window, {
    type: 'info', title: name,
    message: `Доступна версия ${update.version}`,
    detail: 'Можно скачать установщик. Перед обновлением завершите запись и выйдите через меню трея.',
    buttons: ['Скачать установщик', 'Позже'], defaultId: 0, cancelId: 1,
  });
  if (response === 0) await shell.openExternal(update.url);
}

mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setAppUserModelId(demo ? 'ru.optifactory.camera-recorder.demo' : 'ru.optifactory.camera-recorder');
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.on('before-quit', event => {
    if (canQuit || !server) return;
    event.preventDefault();
    if (exiting) return;
    exiting = true;
    clearInterval(timer);
    clearInterval(compactPointerTimer);
    setTaskbarDot();
    server.shutdown().finally(() => {
      canQuit = true;
      tray?.destroy();
      app.quit();
    });
  });
  app.whenReady().then(start).catch(error => {
    console.error(error);
    dialog.showErrorBox(name, error.message);
    app.quit();
  });
}
