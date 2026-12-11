const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("pureSyncNative", {
  isElectron: true,
  getAppInfo: () => ipcRenderer.invoke("puresync:get-app-info"),
  openGithub: (url) => ipcRenderer.invoke("puresync:open-github", url),
  checkForUpdates: () => ipcRenderer.invoke("puresync:check-update"),
  authorizeWlHid: () => ipcRenderer.invoke("puresync:authorize-hid"),
  loadPrefs: () => ipcRenderer.invoke("puresync:load-prefs"),
  savePrefs: (prefs) => ipcRenderer.invoke("puresync:save-prefs", prefs),
  minimize: () => ipcRenderer.send("puresync:win-minimize"),
  close: () => ipcRenderer.send("puresync:win-close"),
  onPowerResume: (cb) => {
    const handler = (_ev, payload) => cb(payload);
    ipcRenderer.on("power-resume", handler);
    return () => ipcRenderer.removeListener("power-resume", handler);
  },
  onVisibilityChange: (cb) => {
    const handler = (_ev, payload) => cb(payload);
    ipcRenderer.on("window-visibility", handler);
    return () => ipcRenderer.removeListener("window-visibility", handler);
  },
  onWindowBounds: (cb) => {
    const handler = (_ev, payload) => cb(payload);
    ipcRenderer.on("window-bounds", handler);
    return () => ipcRenderer.removeListener("window-bounds", handler);
  },
  onWindowFocus: (cb) => {
    const handler = (_ev, payload) => cb(payload);
    ipcRenderer.on("window-focus", handler);
    return () => ipcRenderer.removeListener("window-focus", handler);
  },
});
