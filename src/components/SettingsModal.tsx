import React from 'react';
import { X, Edit3, Trash2 } from 'lucide-react';
import { AppSettings, PromptPreset, MsgState, VoiceOptions, MasterTask } from '../types';

// 从克隆音色 ID 前缀推断对应模型（接口未返回 target_model 时的兜底），与后端 bailian.js 保持一致
function deriveModelFromVoiceId(voiceId: string): string {
  const s = String(voiceId || '');
  const cosy = s.match(/^(cosyvoice-v[\d.]+(?:-(?:flash|plus))?)/i);
  if (cosy) return cosy[1];
  const qwen = s.match(/^(qwen[a-z0-9.\-]*?-tts(?:-[a-z]+)*)/i);
  if (qwen) return qwen[1];
  return '';
}

export interface SettingsModalProps {
  showSettings: boolean;
  setShowSettings: (v: boolean) => void;
  settings: AppSettings;
  setSettings: React.Dispatch<React.SetStateAction<AppSettings>>;
  handleFetchModels: () => void;
  llmModels: string[];
  llmModelMsg: MsgState;
  presets: PromptPreset[];
  handleEditPresetClick: (preset: PromptPreset) => void;
  setPresets: React.Dispatch<React.SetStateAction<PromptPreset[]>>;
  selectedPresetId: string;
  setSelectedPresetId: (v: string) => void;
  editingPresetId: string | null;
  setEditingPresetId: React.Dispatch<React.SetStateAction<string | null>>;
  presetNameInput: string;
  setPresetNameInput: (v: string) => void;
  presetContentInput: string;
  setPresetContentInput: (v: string) => void;
  handleSavePreset: () => void;
  voiceOptions: VoiceOptions;
  handleAudition: () => void;
  auditioning: boolean;
  handleListVoices: () => void;
  showClonePanel: boolean;
  setShowClonePanel: React.Dispatch<React.SetStateAction<boolean>>;
  voiceMsg: MsgState;
  clonePrefix: string;
  setClonePrefix: (v: string) => void;
  handlePickCloneAudio: () => void;
  cloneAudioName: string;
  handleCloneVoice: () => void;
  cloning: boolean;
  groups: string[];
  setGroups: React.Dispatch<React.SetStateAction<string[]>>;
  setTasks: React.Dispatch<React.SetStateAction<MasterTask[]>>;
  selectedCreateGroup: string;
  setSelectedCreateGroup: (v: string) => void;
  filterGroup: string;
  setFilterGroup: (v: string) => void;
  settingsGroupInput: string;
  setSettingsGroupInput: (v: string) => void;
  addCustomGroup: (name: string) => void;
  onPickMaterialFolder: () => void;
  onPickOutputFolder: () => void;
  onSaved?: () => void;
}

export default function SettingsModal(props: SettingsModalProps) {
  const {
    showSettings, setShowSettings, settings, setSettings, handleFetchModels, llmModels, llmModelMsg,
    presets, handleEditPresetClick, setPresets, selectedPresetId, setSelectedPresetId,
    editingPresetId, setEditingPresetId, presetNameInput, setPresetNameInput,
    presetContentInput, setPresetContentInput, handleSavePreset,
    voiceOptions, handleAudition, auditioning, handleListVoices,
    showClonePanel, setShowClonePanel, voiceMsg, clonePrefix, setClonePrefix,
    handlePickCloneAudio, cloneAudioName, handleCloneVoice, cloning,
    groups, setGroups, setTasks, selectedCreateGroup, setSelectedCreateGroup,
    filterGroup, setFilterGroup, settingsGroupInput, setSettingsGroupInput, addCustomGroup,
    onPickMaterialFolder, onPickOutputFolder, onSaved,
  } = props;

  // ===== 接口连通性测试（本地状态，不污染设置） =====
  const [testing, setTesting] = React.useState({ llm: false, bailian: false, proxy: false });
  const [testMsg, setTestMsg] = React.useState<{ llm: MsgState; bailian: MsgState; proxy: MsgState; cookie: MsgState }>({
    llm: null,
    bailian: null,
    proxy: null,
    cookie: null,
  });

  // 保存反馈状态
  const [saveMsg, setSaveMsg] = React.useState<{ text: string; ok: boolean } | null>(null);

  // 文案接口测试：走真实 generateScripts，生成 1 条短文案即证明 key/地址/模型都对
  const handleTestLlm = async () => {
    if (!settings.llmKey) {
      setTestMsg((p) => ({ ...p, llm: { text: '请先填写 API Key', ok: false } }));
      return;
    }
    setTesting((p) => ({ ...p, llm: true }));
    setTestMsg((p) => ({ ...p, llm: { text: '正在请求…', ok: true } }));
    try {
      const api = (window as any).baijinlaiAPI;
      const raw = await api.generateScripts({
        baseUrl: settings.llmUrl,
        apiKey: settings.llmKey,
        model: settings.llmModel,
        systemPrompt: '你是一名口播文案助手。',
        topic: '测试连通性',
        count: 1,
      });
      // 返回结构已改为 { scripts, errors }；兼容旧数组形态
      const out: string[] = Array.isArray(raw) ? raw : (raw?.scripts || []);
      const errs = Array.isArray(raw) ? [] : (raw?.errors || []);
      if ((!out || out.length === 0) && errs.length > 0) {
        throw new Error(errs[0]?.message || '生成失败');
      }
      const sample = (out?.[0] || '').slice(0, 40);
      setTestMsg((p) => ({ ...p, llm: { text: `✅ 连通，示例：${sample}…`, ok: true } }));
    } catch (err: any) {
      setTestMsg((p) => ({ ...p, llm: { text: `❌ ${err?.message || err}`, ok: false } }));
    } finally {
      setTesting((p) => ({ ...p, llm: false }));
    }
  };

  // 语音接口测试：调 listVoices，能返回音色列表即证明 DashScope Key 有效
  const handleTestBailian = async () => {
    if (!settings.bailianKey) {
      setTestMsg((p) => ({ ...p, bailian: { text: '请先填写 DashScope API Key', ok: false } }));
      return;
    }
    setTesting((p) => ({ ...p, bailian: true }));
    setTestMsg((p) => ({ ...p, bailian: { text: '正在请求…', ok: true } }));
    try {
      const api = (window as any).baijinlaiAPI;
      const res = await api.listBailianVoices({ apiKey: settings.bailianKey, model: settings.bailianTtsModel });
      if (res?.error) {
        setTestMsg((p) => ({ ...p, bailian: { text: `❌ ${res.error}`, ok: false } }));
      } else {
        const customCount = res?.custom?.length || 0;
        const builtinCount = res?.builtin?.length || 0;
        setTestMsg((p) => ({
          ...p,
          bailian: { text: `✅ 连通：${customCount} 个克隆音色 / ${builtinCount} 个系统音色`, ok: true },
        }));
      }
    } catch (err: any) {
      setTestMsg((p) => ({ ...p, bailian: { text: `❌ ${err?.message || err}`, ok: false } }));
    } finally {
      setTesting((p) => ({ ...p, bailian: false }));
    }
  };
  // 选中克隆音色时，自动把「语音合成模型」同步为该音色对应的模型
  const handleVoiceChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const id = e.target.value;
    const next: AppSettings = { ...settings, bailianVoice: id };
    const matched = voiceOptions.custom.find((v) => v.id === id);
    const target = matched?.model || deriveModelFromVoiceId(id);
    if (target) next.bailianTtsModel = target;
    setSettings(next);
  };

  if (!showSettings) return null;

  return (
    <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50 p-4">
      <div className="w-full max-w-2xl rounded-2xl bg-[#121620] border border-zinc-800 shadow-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-zinc-800 flex items-center justify-between">
          <span className="font-bold text-amber-400 text-sm">系统与接口设置</span>
          <button
            onClick={() => setShowSettings(false)}
            className="text-zinc-400 hover:text-white cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-5 max-h-[78vh] overflow-y-auto text-xs">
          {/* 0. 网络代理 */}
          <div className="space-y-3">
            <div className="font-semibold text-zinc-300">网络代理</div>
            <div className="text-[11px] text-zinc-500 leading-relaxed">
              主进程的网络请求默认不跟随系统代理。若接口域名需要科学上网（如 api.laozhang.ai），
              请选择「跟随系统」或手动填写代理地址。
            </div>
            <div className="grid grid-cols-3 gap-3">
              <div>
                <label className="text-zinc-400 block mb-1">代理模式</label>
                <select
                  value={settings.proxyMode || 'system'}
                  onChange={(e) => {
                    const mode = e.target.value as 'system' | 'manual' | 'off';
                    setSettings({ ...settings, proxyMode: mode });
                    (window as any).baijinlaiAPI?.proxyApply?.({ mode, proxyUrl: settings.proxyUrl })
                      ?.then((r: any) => setTestMsg((p) => ({ ...p, proxy: { text: `✅ ${r.note}`, ok: true } })))
                      ?.catch((err: any) => setTestMsg((p) => ({ ...p, proxy: { text: `❌ ${err?.message || err}`, ok: false } })));
                  }}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-zinc-200"
                >
                  <option value="system">跟随系统</option>
                  <option value="manual">手动填写</option>
                  <option value="off">直连（不用代理）</option>
                </select>
              </div>
              <div className="col-span-2">
                <label className="text-zinc-400 block mb-1">代理地址（手动模式才生效）</label>
                <div className="flex gap-2">
                  <input
                    value={settings.proxyUrl || ''}
                    onChange={(e) => setSettings({ ...settings, proxyUrl: e.target.value })}
                    placeholder="http://127.0.0.1:7892"
                    disabled={(settings.proxyMode || 'system') !== 'manual'}
                    className="flex-1 bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-zinc-200 disabled:opacity-40"
                  />
                  <button
                    onClick={() => {
                      const mode = settings.proxyMode || 'system';
                      setTesting((p) => ({ ...p, proxy: true }));
                      (window as any).baijinlaiAPI?.proxyApply?.({ mode, proxyUrl: settings.proxyUrl })
                        ?.then((r: any) => setTestMsg((p) => ({ ...p, proxy: { text: `✅ ${r.note}`, ok: true } })))
                        ?.catch((err: any) => setTestMsg((p) => ({ ...p, proxy: { text: `❌ ${err?.message || err}`, ok: false } })))
                        ?.finally(() => setTesting((p) => ({ ...p, proxy: false })));
                    }}
                    className="px-3 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs cursor-pointer whitespace-nowrap"
                  >
                    应用代理
                  </button>
                </div>
              </div>
            </div>
            {testMsg.proxy && (
              <span className={`text-xs ${testMsg.proxy.ok ? 'text-emerald-400' : 'text-red-400'}`}>
                {testMsg.proxy.text}
              </span>
            )}
          </div>
          {/* 0.5 Cookie 文件（抖音等需登录态的平台） */}
          <div className="space-y-3">
            <div className="font-semibold text-zinc-300">平台登录 Cookie（可选）</div>
            <div className="text-[11px] text-zinc-500 leading-relaxed">
              抖音、小红书等平台需要登录态才能解析视频。用浏览器插件（如 Get cookies.txt）导出
              cookies.txt 后在此选择。B站、YouTube 等公开平台一般不需要。
            </div>
            <div className="flex gap-2">
              <input
                value={settings.cookiesFile || ''}
                readOnly
                placeholder="未选择 cookie 文件"
                className="flex-1 bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-zinc-300 text-[11px]"
              />
              <button
                onClick={async () => {
                  const api = (window as any).baijinlaiAPI;
                  const r = await api?.selectCookiesFile?.();
                  if (!r) return;
                  if (r.valid === false) {
                    setTestMsg((p) => ({
                      ...p,
                      cookie: { text: `❌ 文件格式不对：${r.error || '不是 Netscape cookie 格式'}`, ok: false },
                    }));
                    return;
                  }
                  setSettings({ ...settings, cookiesFile: r.path });
                  setTestMsg((p) => ({
                    ...p,
                    cookie: { text: `✅ 已导入，包含 ${r.domainCount || 0} 个域名的 Cookie`, ok: true },
                  }));
                }}
                className="px-3 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs cursor-pointer whitespace-nowrap"
              >
                选择文件
              </button>
              {settings.cookiesFile && (
                <button
                  onClick={() => {
                    setSettings({ ...settings, cookiesFile: '' });
                    setTestMsg((p) => ({ ...p, cookie: null }));
                  }}
                  className="px-3 py-2 rounded-lg bg-zinc-800 hover:bg-red-900/60 text-zinc-400 hover:text-red-300 text-xs cursor-pointer whitespace-nowrap"
                >
                  清除
                </button>
              )}
            </div>
            {testMsg.cookie && (
              <span className={`text-xs ${testMsg.cookie.ok ? 'text-emerald-400' : 'text-red-400'}`}>
                {testMsg.cookie.text}
              </span>
            )}
          </div>
          {/* 1. AI 文案接口 */}
          <div className="space-y-3">
            <div className="font-semibold text-zinc-300">AI 文案接口</div>
            <div className="grid grid-cols-3 gap-3">
              <div>
                <label className="text-zinc-400 block mb-1">接口地址</label>
                <input
                  value={settings.llmUrl}
                  onChange={(e) => setSettings({ ...settings, llmUrl: e.target.value })}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-zinc-200"
                />
              </div>
              <div>
                <label className="text-zinc-400 block mb-1">模型名称</label>
                <input
                  list="llm-models-list"
                  value={settings.llmModel}
                  onChange={(e) => setSettings({ ...settings, llmModel: e.target.value })}
                  placeholder="选择或手动输入模型"
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-zinc-200"
                />
              </div>
              <div>
                <label className="text-zinc-400 block mb-1">API Key</label>
                <input
                  type="password"
                  value={settings.llmKey}
                  onChange={(e) => setSettings({ ...settings, llmKey: e.target.value })}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-zinc-200"
                />
              </div>
            </div>
            <div className="flex items-center gap-3 flex-wrap">
              <button
                onClick={handleFetchModels}
                className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs cursor-pointer"
              >
                获取模型
              </button>
              <button
                onClick={handleTestLlm}
                disabled={testing.llm}
                className="px-3 py-1.5 rounded-lg bg-emerald-700/80 hover:bg-emerald-600 disabled:opacity-50 text-white text-xs cursor-pointer"
              >
                {testing.llm ? '测试中…' : '测试文案接口'}
              </button>
              {testMsg.llm && (
                <span className={`text-xs ${testMsg.llm.ok ? 'text-emerald-400' : 'text-red-400'}`}>
                  {testMsg.llm.text}
                </span>
              )}
              <datalist id="llm-models-list">
                {llmModels.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
              {llmModelMsg && (
                <span className={`text-xs ${llmModelMsg.ok ? 'text-emerald-400' : 'text-red-400'}`}>
                  {llmModelMsg.text}
                </span>
              )}
            </div>
          </div>

          {/* 2. 预设提示词组管理 */}
          <div className="space-y-3 pt-3 border-t border-zinc-800/80">
            <div className="font-semibold text-zinc-300">预设提示词组</div>

            {/* 已保存的提示词列表 */}
            <div className="space-y-2 max-h-40 overflow-y-auto pr-1">
              {presets.map((preset) => (
                <div
                  key={preset.id}
                  className="p-2.5 rounded-xl bg-zinc-950 border border-zinc-800 flex items-start justify-between gap-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-amber-400">{preset.name}</div>
                    <div className="text-zinc-400 mt-1 line-clamp-2 leading-relaxed">
                      {preset.content}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      onClick={() => handleEditPresetClick(preset)}
                      className="p-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-300 cursor-pointer"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                    </button>
                    {presets.length > 1 && (
                      <button
                        onClick={() => {
                          const next = presets.filter((p) => p.id !== preset.id);
                          setPresets(next);
                          if (selectedPresetId === preset.id) {
                            setSelectedPresetId(next[0].id);
                          }
                        }}
                        className="p-1.5 rounded-lg bg-zinc-900 hover:bg-red-950/60 text-zinc-400 hover:text-red-400 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {/* 新增/编辑提示词输入区 */}
            <div className="p-3 rounded-xl bg-zinc-900/60 border border-zinc-800 space-y-2.5">
              <div className="flex gap-2">
                <input
                  value={presetNameInput}
                  onChange={(e) => setPresetNameInput(e.target.value)}
                  placeholder="提示词名称"
                  className="w-44 bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-1.5 text-zinc-200 outline-none"
                />
                <button
                  onClick={handleSavePreset}
                  className="px-3.5 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 font-medium cursor-pointer"
                >
                  {editingPresetId ? '更新提示词' : '添加提示词'}
                </button>
                {editingPresetId && (
                  <button
                    onClick={() => {
                      setEditingPresetId(null);
                      setPresetNameInput('');
                      setPresetContentInput('');
                    }}
                    className="px-2.5 py-1.5 rounded-lg bg-zinc-800 text-zinc-400 cursor-pointer"
                  >
                    取消
                  </button>
                )}
              </div>
              <textarea
                rows={3}
                value={presetContentInput}
                onChange={(e) => setPresetContentInput(e.target.value)}
                placeholder="输入完整提示词指令内容..."
                className="w-full bg-zinc-950 border border-zinc-800 rounded-lg p-2.5 text-zinc-200 leading-relaxed outline-none resize-none"
              />
            </div>
          </div>

          {/* 3. 阿里云百炼语音与识别接口 */}
          <div className="space-y-3 pt-3 border-t border-zinc-800/80">
            <div className="font-semibold text-zinc-300">阿里云百炼语音接口</div>
            <div className="grid grid-cols-2 gap-3">
              <div className="col-span-2">
                <label className="text-zinc-400 block mb-1">DashScope API Key</label>
                <input
                  type="password"
                  value={settings.bailianKey}
                  onChange={(e) => setSettings({ ...settings, bailianKey: e.target.value })}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-zinc-200"
                />
                <div className="flex items-center gap-3 mt-2 flex-wrap">
                  <button
                    onClick={handleTestBailian}
                    disabled={testing.bailian}
                    className="px-3 py-1.5 rounded-lg bg-emerald-700/80 hover:bg-emerald-600 disabled:opacity-50 text-white text-xs cursor-pointer"
                  >
                    {testing.bailian ? '测试中…' : '测试语音接口'}
                  </button>
                  {testMsg.bailian && (
                    <span className={`text-xs ${testMsg.bailian.ok ? 'text-emerald-400' : 'text-red-400'}`}>
                      {testMsg.bailian.text}
                    </span>
                  )}
                </div>
              </div>
              <div>
                <label className="text-zinc-400 block mb-1">语音合成模型</label>
                <select
                  value={settings.bailianTtsModel}
                  onChange={(e) => setSettings({ ...settings, bailianTtsModel: e.target.value })}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-zinc-200"
                >
                  <option value="qwen3-tts-flash">qwen3-tts-flash（推荐）</option>
                  <option value="qwen3-tts-instruct-flash">qwen3-tts-instruct-flash（指令控制）</option>
                  <option value="cosyvoice-v2">cosyvoice-v2</option>
                  <option value="cosyvoice-v1">cosyvoice-v1</option>
                  {![
                    'qwen3-tts-flash',
                    'qwen3-tts-instruct-flash',
                    'cosyvoice-v2',
                    'cosyvoice-v1',
                  ].includes(settings.bailianTtsModel) && (
                    <option value={settings.bailianTtsModel}>
                      {settings.bailianTtsModel}（当前值，可能无效）
                    </option>
                  )}
                </select>
                <div className="text-[11px] text-zinc-500 mt-1 leading-relaxed">
                  注意：音色 ID 前缀（如 qwen-audio-3.0-tts-flash）不是模型名，填进去会报 url error
                </div>
              </div>
              <div className="col-span-2">
                <label className="text-zinc-400 block mb-1">默认音色</label>
                <div className="flex items-center gap-2">
                  <select
                    value={settings.bailianVoice}
                    onChange={handleVoiceChange}
                    className="flex-1 bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-zinc-200"
                  >
                    {voiceOptions.custom.length > 0 && (
                      <optgroup label="克隆音色">
                        {voiceOptions.custom.map((v) => (
                          <option key={v.id} value={v.id}>{v.id}</option>
                        ))}
                      </optgroup>
                    )}
                    <optgroup label="系统音色">
                      {voiceOptions.builtin.length > 0 ? (
                        voiceOptions.builtin.map((v) => (
                          <option key={v.id} value={v.id}>{v.name}</option>
                        ))
                      ) : (
                        <option value="Cherry">Cherry</option>
                      )}
                    </optgroup>
                  </select>
                  {(() => {
                    const clone = voiceOptions.custom.find((v) => v.id === settings.bailianVoice);
                    if (!clone) return null;
                    if (clone.model && clone.model !== settings.bailianTtsModel) {
                      return (
                        <div className="text-[11px] text-amber-400 mt-1 leading-relaxed">
                          ⚠ 该克隆音色属于模型 {clone.model}，与当前模型 {settings.bailianTtsModel} 不一致，试听可能失败。建议切换模型或改选系统音色。
                        </div>
                      );
                    }
                    return null;
                  })()}
                  <button
                    onClick={handleAudition}
                    disabled={auditioning}
                    className="px-3 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-zinc-200 text-xs cursor-pointer shrink-0"
                  >
                    {auditioning ? '试听中' : '试听'}
                  </button>
                </div>
              </div>
              <div>
                <label className="text-zinc-400 block mb-1">语音识别模型</label>
                <input
                  value={settings.bailianAsrModel}
                  onChange={(e) => setSettings({ ...settings, bailianAsrModel: e.target.value })}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-zinc-200"
                />
              </div>
              <div>
                <label className="text-zinc-400 block mb-1">API 请求并发数</label>
                <input
                  type="number"
                  min={1}
                  max={30}
                  value={settings.apiConcurrency}
                  onChange={(e) =>
                    setSettings({ ...settings, apiConcurrency: Number(e.target.value) })
                  }
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-amber-400 font-mono"
                />
              </div>
              <div>
                <label className="text-zinc-400 block mb-1">FFmpeg 本地渲染并发数</label>
                <input
                  type="number"
                  min={1}
                  max={8}
                  value={settings.ffmpegConcurrency}
                  onChange={(e) =>
                    setSettings({ ...settings, ffmpegConcurrency: Number(e.target.value) })
                  }
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-amber-400 font-mono"
                />
              </div>
            </div>
            <div className="flex items-center gap-3 flex-wrap">
              <button
                onClick={handleListVoices}
                className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs cursor-pointer"
              >
                读取音色
              </button>
              <button
                onClick={() => setShowClonePanel((v) => !v)}
                className="px-3 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-300 text-xs cursor-pointer"
              >
                克隆新声音
              </button>
              {voiceMsg && (
                <span className={`text-xs ${voiceMsg.ok ? 'text-emerald-400' : 'text-red-400'}`}>
                  {voiceMsg.text}
                </span>
              )}
            </div>
            {showClonePanel && (
              <div className="p-3 rounded-xl bg-zinc-950 border border-zinc-800 space-y-2">
                <div className="flex items-center gap-2">
                  <span className="text-zinc-400 text-xs w-20 shrink-0">音色前缀</span>
                  <input
                    value={clonePrefix}
                    onChange={(e) =>
                      setClonePrefix(e.target.value.replace(/[^A-Za-z0-9]/g, '').slice(0, 10))
                    }
                    placeholder="仅限数字或英文字母"
                    className="flex-1 bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-1.5 text-zinc-200 text-xs"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-zinc-400 text-xs w-20 shrink-0">参考音频</span>
                  <button
                    onClick={handlePickCloneAudio}
                    className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs cursor-pointer"
                  >
                    选择文件
                  </button>
                  <span className="text-zinc-500 text-xs truncate flex-1">
                    {cloneAudioName || '未选择'}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={handleCloneVoice}
                    disabled={cloning}
                    className="px-3 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-300 text-xs cursor-pointer disabled:opacity-50"
                  >
                    {cloning ? '克隆中' : '开始克隆'}
                  </button>
                  <button
                    onClick={() => setShowClonePanel(false)}
                    className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-xs cursor-pointer"
                  >
                    取消
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* 4. 自定义分组管理 */}
          <div className="space-y-3 pt-3 border-t border-zinc-800/80">
            <div className="font-semibold text-zinc-300">自定义分组管理</div>
            <div className="flex flex-wrap gap-1.5">
              {groups.map((g) => (
                <span
                  key={g}
                  className="px-2.5 py-1 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-200 flex items-center gap-1.5"
                >
                  {g}
                  {g !== '默认分组' && (
                    <button
                      onClick={() => {
                        const next = groups.filter((item) => item !== g);
                        setGroups(next);
                        setTasks((prev) =>
                          prev.map((t): MasterTask =>
                            t.group === g ? { ...t, group: '默认分组' } : t
                          )
                        );
                        if (selectedCreateGroup === g) setSelectedCreateGroup('默认分组');
                        if (filterGroup === g) setFilterGroup('ALL');
                      }}
                      className="text-zinc-500 hover:text-red-400 cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </span>
              ))}
            </div>
            <div className="flex gap-2">
              <input
                value={settingsGroupInput}
                onChange={(e) => setSettingsGroupInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && settingsGroupInput.trim()) {
                    addCustomGroup(settingsGroupInput);
                    setSettingsGroupInput('');
                  }
                }}
                placeholder="输入新分组名称"
                className="bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-1.5 text-zinc-200 outline-none"
              />
              <button
                onClick={() => {
                  if (settingsGroupInput.trim()) {
                    addCustomGroup(settingsGroupInput);
                    setSettingsGroupInput('');
                  }
                }}
                className="px-3 py-1.5 rounded-lg bg-zinc-800 text-zinc-200 cursor-pointer"
              >
                添加分组
              </button>
            </div>
          </div>

          {/* 5. 本地目录路径 */}
          <div className="space-y-3 pt-3 border-t border-zinc-800/80">
            <div className="font-semibold text-zinc-300">文件夹路径</div>
            <div className="space-y-2">
              <label className="text-zinc-400 block">消耗型素材文件夹</label>
              <div className="flex gap-2">
                <input
                  value={settings.materialDir}
                  onChange={(e) => setSettings({ ...settings, materialDir: e.target.value })}
                  className="flex-1 bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-zinc-200"
                />
                <button
                  onClick={onPickMaterialFolder}
                  className="px-3 py-2 rounded-lg bg-zinc-800 text-zinc-200 cursor-pointer"
                >
                  浏览
                </button>
              </div>
            </div>
            <div className="space-y-2">
              <label className="text-zinc-400 block">成品输出总目录</label>
              <div className="flex gap-2">
                <input
                  value={settings.outputDir}
                  onChange={(e) => setSettings({ ...settings, outputDir: e.target.value })}
                  className="flex-1 bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-zinc-200"
                />
                <button
                  onClick={onPickOutputFolder}
                  className="px-3 py-2 rounded-lg bg-zinc-800 text-zinc-200 cursor-pointer"
                >
                  浏览
                </button>
              </div>
            </div>
          </div>
        </div>

        <div className="px-6 py-3.5 border-t border-zinc-800 bg-zinc-900/60 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            {saveMsg ? (
              <span className={`text-xs ${saveMsg.ok ? 'text-emerald-400' : 'text-red-400'}`}>
                {saveMsg.text}
              </span>
            ) : (
              <span className="text-[11px] text-zinc-500">
                修改会自动保存，关闭窗口不会丢失
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => {
                // 手动落盘一次并给出明确反馈。
                // 界面上任何改动已由 App 的 useEffect 自动写入 localStorage，
                // 这里再显式写一次，并校验读回值，确保用户看到"真的存住了"。
                try {
                  const payload = JSON.stringify(settings);
                  localStorage.setItem('baijinlai_api_settings', payload);
                  const back = localStorage.getItem('baijinlai_api_settings');
                  if (back !== payload) {
                    setSaveMsg({ text: '❌ 写入校验失败，设置可能未保存', ok: false });
                    return;
                  }
                  setSaveMsg({ text: `✅ 已保存（${new Date().toLocaleTimeString()}）`, ok: true });
                  onSaved?.();
                } catch (err) {
                  setSaveMsg({
                    text: `❌ 保存失败：${String((err as any)?.message || err)}`,
                    ok: false,
                  });
                }
              }}
              className="px-4 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs cursor-pointer"
            >
              保存并校验
            </button>
            <button
              onClick={() => setShowSettings(false)}
              className="px-5 py-2 rounded-xl bg-gradient-to-r from-amber-400 to-amber-600 text-zinc-950 font-semibold text-xs cursor-pointer"
            >
              完成
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
