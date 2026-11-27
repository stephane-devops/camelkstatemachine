const { contextBridge, ipcRenderer } = require('electron');

// Each subscription returns its unsubscribe function (React effect cleanup).
function listen(channel, callback) {
  const relay = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, relay);
  return () => { ipcRenderer.removeListener(channel, relay); };
}

contextBridge.exposeInMainWorld('atelier', {
  api: (path, options) => ipcRenderer.invoke('api:request', path, options),
  detachGraph: () => ipcRenderer.invoke('graph:detach'),
  attachGraph: () => ipcRenderer.invoke('graph:attach'),
  syncGraph: message => ipcRenderer.send('graph:sync', message),
  onGraphSync: callback => listen('graph:sync', callback),
  onGraphAttached: callback => listen('graph:attached', callback),
});
