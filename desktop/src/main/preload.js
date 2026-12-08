"use strict";

const { contextBridge, ipcRenderer } = require("electron");

const on = (channel) => (fn) => {
  const handler = (_e, payload) => fn(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld("satr", {
  init: () => ipcRenderer.invoke("app:init"),
  saveSettings: (s) => ipcRenderer.invoke("settings:save", s),
  activate: (key) => ipcRenderer.invoke("license:activate", key),
  refreshLicense: () => ipcRenderer.invoke("license:refresh"),
  importVideo: () => ipcRenderer.invoke("file:import"),
  renderPreview: (input, cards) => ipcRenderer.invoke("preview:render", { input, cards }),
  saveCube: (recipe, strength) => ipcRenderer.invoke("cube:save", { recipe, strength }),
  exportVideo: (input, cards) => ipcRenderer.invoke("export:run", { input, cards }),
  cancelExport: () => ipcRenderer.invoke("export:cancel"),
  saveReport: (report) => ipcRenderer.invoke("report:save", report),
  reveal: (file) => ipcRenderer.invoke("shell:reveal", file),
  installUpdate: () => ipcRenderer.invoke("update:install"),
  onProgress: on("export:progress"),
  onStage: on("export:stage"),
  onLicense: on("license:state"),
  onUpdate: on("update:state"),
});
