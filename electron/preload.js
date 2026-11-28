const { contextBridge, ipcRenderer } = require('electron');

// 通道名与 electron/main.js 中的 ipcMain.handle 一一对应，保持单一来源
contextBridge.exposeInMainWorld('baijinlaiAPI', {
  getGpuInfo: () => ipcRenderer.invoke('system:get-gpu'),
  selectFolder: () => ipcRenderer.invoke('dialog:pick-folder'),
  selectVideoFolder: () => ipcRenderer.invoke('dialog:select-folder'),
  selectAudioFile: () => ipcRenderer.invoke('dialog:select-audio'),
  selectOutputFolder: () => ipcRenderer.invoke('dialog:select-output-folder'),
  openOutputFolder: (dir) => ipcRenderer.invoke('shell:open-path', dir),
  generateScripts: (payload) => ipcRenderer.invoke('deepseek:generate-scripts', payload),
  fetchLlmModels: (payload) => ipcRenderer.invoke('llm:fetch-models', payload),
  synthesizeTTS: (payload) => ipcRenderer.invoke('bailian:synthesize-tts', payload),
  listBailianVoices: (payload) => ipcRenderer.invoke('bailian:list-voices', payload),
  createBailianVoice: (payload) => ipcRenderer.invoke('bailian:create-voice', payload),
  auditionBailianVoice: (payload) => ipcRenderer.invoke('bailian:audition-voice', payload),
  extractFromLink: (payload) => ipcRenderer.invoke('link:extract', payload),
  pickMaterialClips: (payload) => ipcRenderer.invoke('material:pick-clips', payload),
  getMaterialPoolInfo: (dir) => ipcRenderer.invoke('material:get-pool-info', { dir }),
  exportTask: (payload) => ipcRenderer.invoke('render:export-card', payload),
  stopAllRender: () => ipcRenderer.invoke('render:stop-all'),
  moveTaskGroup: (payload) => ipcRenderer.invoke('task:move-group', payload),
  getGpuMetrics: () => ipcRenderer.invoke('gpu:get-metrics'),
  onGpuMetrics: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('gpu:metrics', listener);
    return () => ipcRenderer.removeListener('gpu:metrics', listener);
  },
  onRenderProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('render:progress', listener);
    return () => ipcRenderer.removeListener('render:progress', listener);
  },
});
