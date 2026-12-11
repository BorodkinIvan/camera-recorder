const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cameraDesktop', {
  chooseRecordingFolder: currentPath => ipcRenderer.invoke('camera:choose-recording-folder', currentPath),
});
