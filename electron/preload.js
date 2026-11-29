const { contextBridge, ipcRenderer } = require('electron');

// 通道名与 electron/main.js 中的 ipcMain.handle 一一对应，保持单一来源
contextBridge.exposeInMainWorld('baijinlaiAPI', {
  getGpuInfo: () => ipcRenderer.invoke('system:get-gpu'),
  selectFolder: () => ipcRenderer.invoke('dialog:pick-folder'),
  selectVideoFolder: () => ipcRenderer.invoke('dialog:select-folder'),
  selectAudioFile: () => ipcRenderer.invoke('dialog:select-audio'),
  selectOutputFolder: () => ipcRenderer.invoke('dialog:select-output-folder'),
  openOutputFolder: (dir) => ipcRenderer.invoke('shell:open-path', dir),
  fileExists: (targetPath) => ipcRenderer.invoke('fs:file-exists', targetPath),
  checkDir: (dirPath) => ipcRenderer.invoke('fs:check-dir', dirPath),
  generateScripts: (payload) => ipcRenderer.invoke('deepseek:generate-scripts', payload),
  fetchLlmModels: (payload) => ipcRenderer.invoke('llm:fetch-models', payload),
  synthesizeTTS: (payload) => ipcRenderer.invoke('bailian:synthesize-tts', payload),
  voiceStudioStatus: () => ipcRenderer.invoke('voicestudio:status'),
  voiceStudioEnsure: () => ipcRenderer.invoke('voicestudio:ensure'),
  // 本地配音（VoiceStudio）
  synthesizeLocalTTS: (payload) => ipcRenderer.invoke('localtts:synthesize', payload),
  listLocalVoices: () => ipcRenderer.invoke('localtts:list-voices'),
  localTtsReady: () => ipcRenderer.invoke('localtts:ready'),
  auditionLocalVoice: (payload) => ipcRenderer.invoke('localtts:audition', payload),
  listBailianVoices: (payload) => ipcRenderer.invoke('bailian:list-voices', payload),
  createBailianVoice: (payload) => ipcRenderer.invoke('bailian:create-voice', payload),
  auditionBailianVoice: (payload) => ipcRenderer.invoke('bailian:audition-voice', payload),
  extractFromLink: (payload) => ipcRenderer.invoke('link:extract', payload),
  extractLinkAudio: (payload) => ipcRenderer.invoke('link:extract-audio', payload),
  probeLink: (payload) => ipcRenderer.invoke('link:probe', payload),
  diagnose: () => ipcRenderer.invoke('system:diagnose'),
  selectCookiesFile: () => ipcRenderer.invoke('dialog:select-cookies'),
  selectAudioFolder: () => ipcRenderer.invoke('dialog:select-audio-folder'),
  scanAudioFolder: (payload) => ipcRenderer.invoke('audio:scan-folder', payload),
  extractAudioFromVideo: (payload) => ipcRenderer.invoke('audio:extract-from-video', payload),
  proxyGet: () => ipcRenderer.invoke('proxy:get'),
  proxyApply: (payload) => ipcRenderer.invoke('proxy:apply', payload),
  pickMaterialClips: (payload) => ipcRenderer.invoke('material:pick-clips', payload),
  precheckMaterial: (payload) => ipcRenderer.invoke('material:precheck', payload),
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
