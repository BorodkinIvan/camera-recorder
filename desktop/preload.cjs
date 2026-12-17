const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cameraDesktop', {
  chooseRecordingFolder: currentPath => ipcRenderer.invoke('camera:choose-recording-folder', currentPath),
  availableUpdate: () => ipcRenderer.invoke('camera:available-update'),
  onUpdateAvailable: callback => {
    ipcRenderer.on('camera:update-available', (_event, version) => callback(version));
  },
  openUpdate: () => ipcRenderer.invoke('camera:open-update'),
  setCompactView: (enabled, aspectRatio) => ipcRenderer.invoke('camera:set-compact-view', enabled, aspectRatio),
  resizeCompactView: width => ipcRenderer.send('camera:resize-compact-view', width),
  windowControl: action => ipcRenderer.send('camera:window-control', action),
  onCompactPointer: callback => {
    ipcRenderer.on('camera:compact-pointer', (_event, inside) => callback(inside));
  },
});
