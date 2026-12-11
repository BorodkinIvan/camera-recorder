const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cameraDesktop', {
  chooseRecordingFolder: currentPath => ipcRenderer.invoke('camera:choose-recording-folder', currentPath),
  setCompactView: (enabled, aspectRatio) => ipcRenderer.invoke('camera:set-compact-view', enabled, aspectRatio),
});
