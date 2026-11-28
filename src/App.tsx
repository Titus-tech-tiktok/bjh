import React, { useState, useEffect, useRef } from 'react';
import {
  Sparkles, Cpu, Copy, Zap, Settings, Trash2, Edit3,
  CheckCircle2, Layers, Volume2, Download, FolderOpen, X,
  Loader2, PlusCircle, Link2, ChevronDown, ChevronRight, CornerDownRight, Plus, Check,
  Play, Square
} from 'lucide-react';
import { GpuMonitorModal, GpuMetrics } from './components/GpuMonitorModal';
import { runWithConcurrency } from './utils/concurrentQueue';

declare global {
  interface Window {
    baijinlaiAPI?: {
      getGpuInfo: () => Promise<any>;
      selectFolder: () => Promise<string | null>;
      selectVideoFolder: () => Promise<any>;
      selectAudioFile: () => Promise<any>;
      selectOutputFolder: () => Promise<string | null>;
      openOutputFolder: (dir: string) => Promise<void>;
      generateScripts: (payload: {
        baseUrl: string; apiKey: string; model: string; systemPrompt: string; topic: string; count: number;
      }) => Promise<string[]>;
      synthesizeTTS: (payload: {
        apiKey: string; model: string; voice: string; text: string; outDir: string; fileName: string;
      }) => Promise<{ name: string; path: string; durationSec: number }>;
      fetchLlmModels: (payload: { baseUrl: string; apiKey: string }) => Promise<{ models: string[]; count: number }>;
      listBailianVoices: (payload: { apiKey: string }) => Promise<{
        custom: { id: string; model?: string; status?: string }[];
        builtin: { id: string; name: string }[];
        error?: string;
      }>;
      createBailianVoice: (payload: {
        apiKey: string; targetModel: string; audioPath: string; prefix: string;
      }) => Promise<{ voiceId: string; model: string; prefix: string }>;
      auditionBailianVoice: (payload: {
        apiKey: string; model: string; voice: string; text?: string;
      }) => Promise<{ name: string; path: string; durationSec: number }>;
      extractFromLink: (payload: {
        url: string; bailianKey: string; bailianAsrModel: string;
        bailianTtsModel: string; bailianVoice: string; outDir: string;
      }) => Promise<{
        script: string; audioName: string; audioPath: string; durationSec: number; asrError?: string;
      }>;
      pickMaterialClips: (payload: { dir: string; count: number; clipDuration: number }) => Promise<string[]>;
      getMaterialPoolInfo: (dir: string) => Promise<{ totalSec: number; fileCount: number }>;
      exportTask: (payload: {
        groupName: string; masterTaskId: string; fileName: string;
        videoClips: string[]; audioPath: string; outputDir: string;
      }) => Promise<{ success: boolean; outputPath: string }>;
      stopAllRender: () => Promise<{ stopped: boolean }>;
      moveTaskGroup: (payload: {
        oldGroup: string; newGroup: string; masterTaskId: string; outputDir: string;
      }) => Promise<{ moved: boolean; reason?: string }>;
      getGpuMetrics: () => Promise<GpuMetrics>;
      onGpuMetrics: (cb: (data: GpuMetrics) => void) => (() => void) | void;
      onRenderProgress: (
        cb: (data: { fileName: string; progress: number }) => void
      ) => (() => void) | void;
    };
  }
}

interface PromptPreset {
  id: string;
  name: string;
  content: string;
}

interface FissionItem {
  id: string;
  index: number;
  fileName: string;
  selected: boolean;
  status: 'queued' | 'ready' | 'picking' | 'rendering' | 'done' | 'stopped';
  progress: number;
}

type MasterStatus =
  | 'queued' | 'extracting' | 'scripting' | 'synthesizing'
  | 'ready' | 'picking' | 'rendering' | 'done' | 'error' | 'stopped';

interface MasterTask {
  id: string;
  group: string;
  presetName?: string;
  sourceType: 'ai' | 'link';
  selected: boolean;
  expanded: boolean;
  script: string;
  audioName: string;
  audioDurationSec: number;
  audioPath?: string;
  fileName: string;
  status: MasterStatus;
  progress: number;
  fissions: FissionItem[];
}

// 四阶段任务进度推导：单一来源驱动阶段灯颜色与步骤文案
type StageName = '文案' | '音频' | '画面' | '视频';
type StageState = 'pending' | 'active' | 'done' | 'error';
interface ProgressUI {
  stages: { name: StageName; state: StageState }[];
  text: string;
}

const STAGE_NAMES: StageName[] = ['文案', '音频', '画面', '视频'];

function buildStages(states: StageState[]): ProgressUI['stages'] {
  return STAGE_NAMES.map((name, i) => ({ name, state: states[i] }));
}

function deriveMasterUI(task: MasterTask): ProgressUI {
  const p = task.progress;
  switch (task.status) {
    case 'queued':
      return { stages: buildStages(['pending', 'pending', 'pending', 'pending']), text: '排队中' };
    case 'scripting':
      return { stages: buildStages(['active', 'pending', 'pending', 'pending']), text: '生成文案中' };
    case 'synthesizing':
      return { stages: buildStages(['done', 'active', 'pending', 'pending']), text: '百炼合成音频中' };
    case 'extracting':
      return { stages: buildStages(['done', 'active', 'pending', 'pending']), text: '提取链接音频中' };
    case 'ready':
      return { stages: buildStages(['done', 'done', 'pending', 'pending']), text: '等待运行' };
    case 'picking':
      return { stages: buildStages(['done', 'done', 'active', 'pending']), text: '抽取混剪画面中' };
    case 'rendering':
      return { stages: buildStages(['done', 'done', 'done', 'active']), text: `显卡生成视频 ${p}%` };
    case 'done':
      return { stages: buildStages(['done', 'done', 'done', 'done']), text: '全部完成' };
    case 'error':
      return {
        stages: buildStages(task.audioPath ? ['done', 'done', 'done', 'error'] : ['error', 'pending', 'pending', 'pending']),
        text: '生成失败',
      };
    case 'stopped':
      return {
        stages: buildStages([
          task.audioPath ? 'done' : 'pending',
          task.audioPath ? 'done' : 'pending',
          p > 0 ? 'done' : 'pending',
          'pending',
        ]),
        text: '已停止',
      };
    default:
      return { stages: buildStages(['pending', 'pending', 'pending', 'pending']), text: '等待运行' };
  }
}

function deriveFissionUI(fission: FissionItem): ProgressUI {
  const p = fission.progress;
  switch (fission.status) {
    case 'queued':
      return { stages: buildStages(['done', 'done', 'pending', 'pending']), text: '排队中' };
    case 'picking':
      return { stages: buildStages(['done', 'done', 'active', 'pending']), text: '抽取混剪画面中' };
    case 'rendering':
      return { stages: buildStages(['done', 'done', 'done', 'active']), text: `显卡生成视频 ${p}%` };
    case 'done':
      return { stages: buildStages(['done', 'done', 'done', 'done']), text: '全部完成' };
    case 'stopped':
      return { stages: buildStages(['done', 'done', p > 0 ? 'done' : 'pending', 'pending']), text: '已停止' };
    case 'ready':
    default:
      return { stages: buildStages(['done', 'done', 'pending', 'pending']), text: '等待运行' };
  }
}

function StageProgress({ ui }: { ui: ProgressUI }) {
  const cls = (s: StageState): string => {
    switch (s) {
      case 'active':
        return 'text-amber-400 border-amber-500/40 bg-amber-500/10 animate-pulse';
      case 'done':
        return 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10';
      case 'error':
        return 'text-red-400 border-red-500/40';
      default:
        return 'text-zinc-600 border-zinc-800';
    }
  };
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1">
        {ui.stages.map((s) => (
          <span
            key={s.name}
            className={`px-1.5 py-0.5 rounded border text-[10px] font-medium leading-tight ${cls(s.state)}`}
          >
            {s.name}
          </span>
        ))}
      </div>
      <div className="text-[11px] text-zinc-300 truncate">{ui.text}</div>
    </div>
  );
}

interface AppSettings {
  llmUrl: string;
  llmKey: string;
  llmModel: string;
  bailianKey: string;
  bailianTtsModel: string;
  bailianVoice: string;
  bailianAsrModel: string;
  apiConcurrency: number;
  ffmpegConcurrency: number;
  materialDir: string;
  outputDir: string;
}

const STORAGE_GROUPS_KEY = 'baijinlai_custom_groups';
const STORAGE_PRESETS_KEY = 'baijinlai_prompt_presets';
const STORAGE_SETTINGS_KEY = 'baijinlai_api_settings';

const DEFAULT_PRESETS: PromptPreset[] = [
  {
    id: 'preset-default',
    name: '通用口播',
    content: '你是一名资深自媒体口播文案专家，直接输出口播正文，节奏紧凑、开头吸睛，不要任何标题和分段说明。',
  },
];

const INITIAL_TASKS: MasterTask[] = [
  {
    id: 'T-001',
    group: '默认分组',
    presetName: '通用口播',
    sourceType: 'ai',
    selected: false,
    expanded: true,
    script: '很多人不知道，2026年做自媒体真正拉开差距的不是文笔，而是信息差与工业化分发效率。当你还在手动剪辑一条视频的时候，头部矩阵已经用自动化流水线每天稳定产出上百条原创去重内容了。',
    audioName: '百炼_沉稳男声_001.mp3',
    audioDurationSec: 16.4,
    fileName: 'T-001_母版.mp4',
    status: 'done',
    progress: 100,
    fissions: [
      { id: 'T-001-F1', index: 1, fileName: 'T-001_裂变01.mp4', selected: false, status: 'done', progress: 100 },
      { id: 'T-001-F2', index: 2, fileName: 'T-001_裂变02.mp4', selected: false, status: 'ready', progress: 0 },
    ],
  },
];

export default function BaiJinLaiMatrixStudio() {
  const [activeMode, setActiveMode] = useState<'batch' | 'editor'>('batch');
  const [tasks, setTasks] = useState<MasterTask[]>(INITIAL_TASKS);

  // 自定义分组（持久化）
  const [groups, setGroups] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_GROUPS_KEY);
      const parsed = saved ? JSON.parse(saved) : null;
      return Array.isArray(parsed) && parsed.length > 0 ? parsed : ['默认分组'];
    } catch {
      return ['默认分组'];
    }
  });
  const [selectedCreateGroup, setSelectedCreateGroup] = useState<string>('默认分组');
  const [filterGroup, setFilterGroup] = useState<string>('ALL');

  // 预设提示词组（持久化）
  const [presets, setPresets] = useState<PromptPreset[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_PRESETS_KEY);
      const parsed = saved ? JSON.parse(saved) : null;
      return Array.isArray(parsed) && parsed.length > 0 ? parsed : DEFAULT_PRESETS;
    } catch {
      return DEFAULT_PRESETS;
    }
  });
  const [selectedPresetId, setSelectedPresetId] = useState<string>(() => presets[0]?.id || 'preset-default');

  // 新建任务栏快捷新增分组
  const [isAddingGroupInline, setIsAddingGroupInline] = useState(false);
  const [inlineGroupName, setInlineGroupName] = useState('');

  // 批量移动分组 + 行内新建分组
  const [batchMoveGroup, setBatchMoveGroup] = useState('');
  const [addingGroupTaskId, setAddingGroupTaskId] = useState<string | null>(null);
  const [rowNewGroupName, setRowNewGroupName] = useState('');

  // GPU 实时性能监控
  const [showGpuModal, setShowGpuModal] = useState(false);
  const [gpuCurrent, setGpuCurrent] = useState<GpuMetrics>({
    supported: false,
    name: '通用显卡加速',
    utilization: 0,
    encode: 0,
    decode: 0,
    memoryUsedGB: 0,
    memoryTotalGB: 0,
    temperature: 0,
    driverVersion: '-',
  });
  const [gpuHistory, setGpuHistory] = useState<{ util: number[]; encode: number[]; memPercent: number[] }>({
    util: [],
    encode: [],
    memPercent: [],
  });

  // FFmpeg 本地渲染并发队列信号量（限制同时编码的视频进程数）
  const ffmpegSemRef = useRef<{ active: number; queue: Array<() => void> }>({ active: 0, queue: [] });
  // 停止运行全局中断标志：为 true 时排队中的任务不再启动，进行中的任务标记为已停止
  const isStoppedRef = useRef(false);

  // 新建任务双模式状态
  const [createTab, setCreateTab] = useState<'ai' | 'link'>('ai');
  const [topicInput, setTopicInput] = useState('');
  const [batchCount, setBatchCount] = useState(5);
  const [linkInput, setLinkInput] = useState('');

  // 每行裂变数量
  const [fissionCounts, setFissionCounts] = useState<Record<string, number>>({});
  const [poolRemainingSec, setPoolRemainingSec] = useState(2540);

  // 弹窗状态
  const [showSettings, setShowSettings] = useState(false);
  const [editingTask, setEditingTask] = useState<MasterTask | null>(null);
  const [settingsGroupInput, setSettingsGroupInput] = useState('');

  // 设置弹窗内新增/编辑提示词表单
  const [editingPresetId, setEditingPresetId] = useState<string | null>(null);
  const [presetNameInput, setPresetNameInput] = useState('');
  const [presetContentInput, setPresetContentInput] = useState('');

  // 模型与音色拉取状态
  const [llmModels, setLlmModels] = useState<string[]>([]);
  const [llmModelMsg, setLlmModelMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [voiceOptions, setVoiceOptions] = useState<{
    custom: { id: string; model?: string; status?: string }[];
    builtin: { id: string; name: string }[];
  }>({ custom: [], builtin: [] });
  const [voiceMsg, setVoiceMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [showClonePanel, setShowClonePanel] = useState(false);
  const [clonePrefix, setClonePrefix] = useState('');
  const [cloneAudioPath, setCloneAudioPath] = useState('');
  const [cloneAudioName, setCloneAudioName] = useState('');
  const [cloning, setCloning] = useState(false);
  const [auditioning, setAuditioning] = useState(false);

  // 全局轻量提示条
  const [toast, setToast] = useState<{
    msg: string; type: 'info' | 'warn' | 'error' | 'success'; id: number;
  } | null>(null);

  // API 与目录配置（持久化）
  const [settings, setSettings] = useState<AppSettings>(() => {
    const defaults = {
      llmUrl: 'https://api.deepseek.com/v1',
      llmKey: '',
      llmModel: 'deepseek-chat',
      bailianKey: '',
      bailianTtsModel: 'cosyvoice-v1',
      bailianVoice: 'longxiaochun',
      bailianAsrModel: 'paraformer-v2',
      apiConcurrency: 8,
      ffmpegConcurrency: 2,
      materialDir: 'D:\\百金来素材库',
      outputDir: 'D:\\百金来成品输出',
    };
    try {
      const saved = localStorage.getItem(STORAGE_SETTINGS_KEY);
      if (!saved) return defaults;
      const parsed = JSON.parse(saved) as Partial<AppSettings> & { concurrency?: number };
      const merged = { ...defaults, ...parsed };
      if (typeof parsed.concurrency === 'number' && typeof parsed.apiConcurrency !== 'number') {
        merged.apiConcurrency = parsed.concurrency;
      }
      return merged;
    } catch {
      return defaults;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_GROUPS_KEY, JSON.stringify(groups));
    } catch {
      // ignore
    }
  }, [groups]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_PRESETS_KEY, JSON.stringify(presets));
    } catch {
      // ignore
    }
  }, [presets]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      // ignore
    }
  }, [settings]);

  // Toast 自动消失
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [toast?.id]);

  const showToast = (msg: string, type: 'info' | 'warn' | 'error' | 'success' = 'info') =>
    setToast({ msg, type, id: Date.now() + Math.random() });

  // 浏览器预览模式下本地功能按钮明确提示，避免静默无反应
  const ensureDesktop = () => {
    if (!window.baijinlaiAPI) {
      showToast('请在桌面客户端窗口中运行此功能', 'warn');
      return false;
    }
    return true;
  };

  // 运行前校验素材与成品目录等必填项
  const validateRunConfig = () => {
    const missing: string[] = [];
    if (!settings.materialDir) missing.push('素材文件夹');
    if (!settings.outputDir) missing.push('成品输出目录');
    if (missing.length) {
      showToast('请先设置：' + missing.join('、'), 'warn');
      return false;
    }
    return true;
  };

  // 创建任务前校验 AI 接口与目录
  const validateCreateConfig = () => {
    const missing: string[] = [];
    if (!settings.llmUrl) missing.push('接口地址');
    if (!settings.llmKey) missing.push('API Key');
    if (!settings.materialDir) missing.push('素材文件夹');
    if (!settings.outputDir) missing.push('成品输出目录');
    if (missing.length) {
      showToast('请先填写：' + missing.join('、'), 'warn');
      return false;
    }
    return true;
  };

  // GPU 实时性能监控：Electron 端订阅主进程每秒推送；浏览器预览降级为平滑模拟波形
  useEffect(() => {
    const push = (m: GpuMetrics) => {
      setGpuCurrent(m);
      const memPct = m.memoryTotalGB > 0 ? Math.round((m.memoryUsedGB / m.memoryTotalGB) * 100) : 0;
      setGpuHistory((h) => ({
        util: [...h.util, m.utilization].slice(-60),
        encode: [...h.encode, m.encode].slice(-60),
        memPercent: [...h.memPercent, memPct].slice(-60),
      }));
    };
    const api = window.baijinlaiAPI;
    if (api?.onGpuMetrics) {
      const off = api.onGpuMetrics(push);
      api.getGpuMetrics?.().then(push).catch(() => {});
      return () => {
        if (typeof off === 'function') off();
      };
    }
    let t = 0;
    const timer = setInterval(() => {
      t += 1;
      const util = Math.round(35 + 25 * Math.sin(t / 4) + 15 * Math.sin(t / 1.7) + Math.random() * 8);
      const encode = Math.round(20 + 30 * Math.sin(t / 5 + 1) + 10 * Math.cos(t / 2) + Math.random() * 6);
      const mem = Math.round(45 + 15 * Math.sin(t / 8) + Math.random() * 4);
      push({
        supported: true,
        name: '模拟显卡 RTX 3070 Ti',
        utilization: Math.max(0, Math.min(100, util)),
        encode: Math.max(0, Math.min(100, encode)),
        decode: Math.max(0, Math.min(100, Math.round(util * 0.4))),
        memoryUsedGB: Number((mem * 0.08).toFixed(1)),
        memoryTotalGB: 8,
        temperature: Math.round(55 + 12 * Math.sin(t / 6) + Math.random() * 3),
        driverVersion: '551.23',
      });
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  // 素材池余量刷新
  const refreshPool = async () => {
    const api = window.baijinlaiAPI;
    if (!api?.getMaterialPoolInfo) return;
    try {
      const info = await api.getMaterialPoolInfo(settings.materialDir);
      if (info && typeof info.totalSec === 'number') setPoolRemainingSec(info.totalSec);
    } catch {
      /* ignore */
    }
  };

  // 监听主进程直出进度，按 fileName 回写到对应母版或裂变子项
  useEffect(() => {
    const api = window.baijinlaiAPI;
    if (!api) return;
    const off = api.onRenderProgress?.(({ fileName, progress }) => {
      if (isStoppedRef.current) return;
      setTasks((prev) =>
        prev.map((t): MasterTask => {
          if (t.fileName === fileName) {
            return { ...t, progress, status: progress >= 100 ? 'done' : 'rendering' };
          }
          const fissions = t.fissions.map((f): FissionItem =>
            f.fileName === fileName
              ? { ...f, progress, status: progress >= 100 ? 'done' : 'rendering' }
              : f
          );
          return { ...t, fissions };
        })
      );
    });
    refreshPool();
    return () => {
      if (off) off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 素材目录变更时静默重扫，更新素材池余量
  useEffect(() => {
    const api = window.baijinlaiAPI;
    if (!api?.getMaterialPoolInfo) return;
    api
      .getMaterialPoolInfo(settings.materialDir)
      .then((info) => {
        if (info && typeof info.totalSec === 'number') setPoolRemainingSec(info.totalSec);
      })
      .catch(() => { /* ignore */ });
  }, [settings.materialDir]);

  // 添加自定义分组
  const addCustomGroup = (rawName: string) => {
    const name = rawName.trim();
    if (!name) return;
    if (!groups.includes(name)) {
      setGroups((prev) => [...prev, name]);
    }
    setSelectedCreateGroup(name);
  };

  const handleConfirmInlineGroup = () => {
    if (inlineGroupName.trim()) {
      addCustomGroup(inlineGroupName);
    }
    setInlineGroupName('');
    setIsAddingGroupInline(false);
  };

  // 保存或更新提示词预设
  const handleSavePreset = () => {
    const name = presetNameInput.trim();
    const content = presetContentInput.trim();
    if (!name || !content) return;

    if (editingPresetId) {
      setPresets((prev) =>
        prev.map((p) => (p.id === editingPresetId ? { ...p, name, content } : p))
      );
      setEditingPresetId(null);
    } else {
      const newId = `preset-${Date.now()}`;
      setPresets((prev) => [...prev, { id: newId, name, content }]);
      setSelectedPresetId(newId);
    }
    setPresetNameInput('');
    setPresetContentInput('');
  };

  const handleEditPresetClick = (preset: PromptPreset) => {
    setEditingPresetId(preset.id);
    setPresetNameInput(preset.name);
    setPresetContentInput(preset.content);
  };

  // 调用 AI 接口生成单条文案（走主进程 IPC，规避浏览器 CORS；无 Key 时回退演示文案）
  const requestAiScript = async (preset: PromptPreset, supplementalTopic: string, index: number): Promise<string> => {
    const api = window.baijinlaiAPI;
    const topicMsg = supplementalTopic.trim()
      ? `${supplementalTopic.trim()} 第${index + 1}条差异化版本`
      : `第${index + 1}条独立口播文案`;

    if (api?.generateScripts && settings.llmKey.trim()) {
      const result = await api.generateScripts({
        baseUrl: settings.llmUrl,
        apiKey: settings.llmKey,
        model: settings.llmModel,
        systemPrompt: preset.content,
        topic: topicMsg,
        count: 1,
      });
      const text = result?.[0]?.trim();
      if (!text) throw new Error('接口返回内容为空');
      return text;
    }

    await new Promise((r) => setTimeout(r, 450 + Math.random() * 500));
    return `${preset.name} ${supplementalTopic ? `${supplementalTopic} - ` : ''}第${index + 1}条生成文案预览，请在系统设置中填写 API Key 以请求真实模型接口。`;
  };

  // 全局进度统计
  const allItemsCount = tasks.reduce((acc, t) => acc + 1 + t.fissions.length, 0);
  const doneItemsCount = tasks.reduce(
    (acc, t) => acc + (t.status === 'done' ? 1 : 0) + t.fissions.filter((f) => f.status === 'done').length,
    0
  );
  const renderingItemsCount = tasks.reduce(
    (acc, t) => acc + (t.status === 'rendering' ? 1 : 0) + t.fissions.filter((f) => f.status === 'rendering').length,
    0
  );
  const globalPercent = allItemsCount === 0 ? 0 : Math.round((doneItemsCount / allItemsCount) * 100);

  const formatSec = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}分${s < 10 ? '0' : ''}${s}秒`;
  };

  // 新建任务：AI写文案（按预设提示词并发请求，生成后合成配音）或 视频链接提取
  const handleCreateTasks = async () => {
    const targetGroup = selectedCreateGroup || '默认分组';
    if (!ensureDesktop()) return;

    if (createTab === 'ai') {
      // 有任务正在生成中则忽略，避免并发批次重叠
      if (tasks.some((t) => t.status === 'queued' || t.status === 'scripting' || t.status === 'synthesizing')) return;
      if (!validateCreateConfig()) return;

      const count = Math.max(1, Math.min(100, batchCount));
      const activePreset = presets.find((p) => p.id === selectedPresetId) || presets[0];
      if (!activePreset) return;

      // 1. 立即创建任务卡片占位并显示生成中状态
      const created: MasterTask[] = Array.from({ length: count }).map((_, idx) => {
        const uid = `T-${Math.floor(100 + Math.random() * 899)}-${idx + 1}`;
        return {
          id: uid,
          group: targetGroup,
          presetName: activePreset.name,
          sourceType: 'ai',
          selected: false,
          expanded: false,
          script: '排队等待生成文案',
          audioName: `百炼_${uid}.mp3`,
          audioDurationSec: 0,
          fileName: `${uid}_母版.mp4`,
          status: 'queued',
          progress: 0,
          fissions: [],
        };
      });

      setTasks((prev) => [...created, ...prev]);
      const currentTopic = topicInput;
      setTopicInput('');

      // 2. 全部置为排队中后，按 apiConcurrency 调度；拿到名额的任务才切换为文案生成中
      const api = window.baijinlaiAPI;
      const jobs = created.map((targetTask, currentIndex) => async () => {
        setTasks((prev) =>
          prev.map((t): MasterTask => (t.id === targetTask.id ? { ...t, status: 'scripting' } : t))
        );
        try {
          const generatedText = await requestAiScript(activePreset, currentTopic, currentIndex);
          setTasks((prev) =>
            prev.map((t): MasterTask =>
              t.id === targetTask.id ? { ...t, script: generatedText, status: 'synthesizing' } : t
            )
          );

          let audioName = `百炼_${targetTask.id}.mp3`;
          let audioPath: string | undefined;
          let durationSec = Number(Math.max(4, generatedText.length * 0.22).toFixed(1));

          if (api?.synthesizeTTS && settings.bailianKey.trim()) {
            try {
              const audio = await api.synthesizeTTS({
                apiKey: settings.bailianKey,
                model: settings.bailianTtsModel,
                voice: settings.bailianVoice,
                text: generatedText,
                outDir: `${settings.outputDir}\\音频缓存`,
                fileName: `${targetTask.id}.mp3`,
              });
              audioName = audio.name;
              audioPath = audio.path;
              durationSec = audio.durationSec;
            } catch {
              /* 合成失败时保留估算时长，不阻断任务 */
            }
          }

          setTasks((prev) =>
            prev.map((t): MasterTask =>
              t.id === targetTask.id
                ? { ...t, audioName, audioPath, audioDurationSec: durationSec, status: 'ready' }
                : t
            )
          );
        } catch (err: any) {
          setTasks((prev) =>
            prev.map((t): MasterTask =>
              t.id === targetTask.id
                ? { ...t, script: `文案生成失败：${err?.message || '请求异常'}`, status: 'error' }
                : t
            )
          );
        }
      });

      await runWithConcurrency(jobs, settings.apiConcurrency);
    } else {
      const api = window.baijinlaiAPI;
      const urls = linkInput
        .split('\n')
        .map((u) => u.trim())
        .filter(Boolean);
      if (urls.length === 0) return;
      const linkMissing: string[] = [];
      if (!settings.bailianKey) linkMissing.push('DashScope API Key');
      if (!settings.materialDir) linkMissing.push('素材文件夹');
      if (!settings.outputDir) linkMissing.push('成品输出目录');
      if (linkMissing.length) {
        showToast('请先填写：' + linkMissing.join('、'), 'warn');
        return;
      }

      if (!api?.extractFromLink) {
        const created: MasterTask[] = urls.map((url, idx) => {
          const uid = `T-${Math.floor(100 + Math.random() * 899)}`;
          return {
            id: uid,
            group: targetGroup,
            sourceType: 'link',
            selected: false,
            expanded: false,
            script: `已从链接 ${url} 提取音轨并识别为文字，已通过阿里云百炼重新合成新配音，第${idx + 1}条。`,
            audioName: `百炼提取_${uid}.mp3`,
            audioDurationSec: Number((14 + Math.random() * 6).toFixed(1)),
            fileName: `${uid}_母版.mp4`,
            status: 'ready',
            progress: 0,
            fissions: [],
          };
        });
        setTasks((prev) => [...created, ...prev]);
        setLinkInput('');
        return;
      }

      for (const url of urls) {
        const uid = `T-${Math.floor(100 + Math.random() * 899)}`;
        setTasks((prev) => [
          {
            id: uid,
            group: targetGroup,
            sourceType: 'link',
            selected: false,
            expanded: false,
            script: url,
            audioName: '提取中',
            audioDurationSec: 0,
            fileName: `${uid}_母版.mp4`,
            status: 'extracting',
            progress: 0,
            fissions: [],
          },
          ...prev,
        ]);
        try {
          const ex = await api.extractFromLink({
            url,
            bailianKey: settings.bailianKey,
            bailianAsrModel: settings.bailianAsrModel,
            bailianTtsModel: settings.bailianTtsModel,
            bailianVoice: settings.bailianVoice,
            outDir: `${settings.outputDir}\\音频缓存`,
          });
          setTasks((prev) =>
            prev.map((t): MasterTask =>
              t.id === uid
                ? {
                    ...t,
                    script: ex.script || url,
                    audioName: ex.audioName,
                    audioDurationSec: ex.durationSec,
                    audioPath: ex.audioPath,
                    status: 'ready',
                    progress: 0,
                  }
                : t
            )
          );
        } catch (err) {
          setTasks((prev) =>
            prev.map((t): MasterTask =>
              t.id === uid
                ? { ...t, script: `链接提取失败：${String((err as any)?.message || err)}`, status: 'error' }
                : t
            )
          );
        }
      }
      setLinkInput('');
    }
  };

  // 裂变新画面
  const handleFission = (master: MasterTask) => {
    const count = Math.max(1, Math.min(50, fissionCounts[master.id] || 1));
    const consume = master.audioDurationSec * count;
    if (poolRemainingSec < consume) return;

    const startIdx = master.fissions.length + 1;
    const newFissions: FissionItem[] = Array.from({ length: count }).map((_, i) => {
      const num = startIdx + i;
      const padNum = num < 10 ? `0${num}` : `${num}`;
      return {
        id: `${master.id}-F${num}`,
        index: num,
        fileName: `${master.id}_裂变${padNum}.mp4`,
        selected: false,
        status: 'ready',
        progress: 0,
      };
    });

    setPoolRemainingSec((prev) => Math.max(0, prev - consume));
    setTasks((prev) =>
      prev.map((t): MasterTask =>
        t.id === master.id
          ? { ...t, expanded: true, fissions: [...t.fissions, ...newFissions] }
          : t
      )
    );
  };

  // 运行态判定集合（用于顶部停止按钮显隐与批量入口防重入）
  const MASTER_RUNNING: MasterStatus[] = ['queued', 'scripting', 'synthesizing', 'extracting', 'picking', 'rendering'];
  const FISSION_RUNNING = ['queued', 'picking', 'rendering'];

  // 统一更新某个母版或其子项的阶段状态（fileName 命中母版则改母版，否则改对应裂变）
  const updateItemStatus = (
    masterId: string,
    fileName: string,
    status: MasterStatus,
    progress: number
  ) => {
    setTasks((prev) =>
      prev.map((t): MasterTask => {
        if (t.id !== masterId) return t;
        return {
          ...t,
          status: fileName === t.fileName ? status : t.status,
          progress: fileName === t.fileName ? progress : t.progress,
          fissions: t.fissions.map((f): FissionItem =>
            f.fileName === fileName ? { ...f, status: status as FissionItem['status'], progress } : f
          ),
        };
      })
    );
  };

  // 排空等待中的信号量队列：让排队任务立即拿到名额，随后由 isStoppedRef 拦截不再启动渲染
  const flushFfmpegQueue = () => {
    const sem = ffmpegSemRef.current;
    const waiting = sem.queue.splice(0);
    waiting.forEach((resolve) => resolve());
  };

  // 触发单条母版（含其下所有未完成裂变）直出：真实显卡直出，无 API 时回退演示
  // 按 ffmpegConcurrency 限制本地同时编码的视频进程数
  const acquireFfmpeg = () =>
    new Promise<void>((resolve) => {
      const limit = Math.max(1, settings.ffmpegConcurrency || 2);
      const sem = ffmpegSemRef.current;
      if (sem.active < limit) {
        sem.active += 1;
        resolve();
        return;
      }
      sem.queue.push(resolve);
    });
  const releaseFfmpeg = () => {
    const sem = ffmpegSemRef.current;
    sem.active = Math.max(0, sem.active - 1);
    const next = sem.queue.shift();
    if (next) {
      sem.active += 1;
      next();
    }
  };

  const renderMasterAndChildren = async (masterId: string) => {
    const api = window.baijinlaiAPI;
    const master = tasks.find((t) => t.id === masterId);
    if (!master) return;

    if (!api?.exportTask || !api?.pickMaterialClips || !master.audioPath) {
      setTasks((prev) =>
        prev.map((t): MasterTask =>
          t.id === masterId
            ? {
                ...t,
                status: 'rendering',
                progress: 50,
                fissions: t.fissions.map((f): FissionItem =>
                  f.status === 'done' ? f : { ...f, status: 'rendering', progress: 50 }
                ),
              }
            : t
        )
      );
      setTimeout(() => {
        setTasks((prev) =>
          prev.map((t): MasterTask =>
            t.id === masterId
              ? {
                  ...t,
                  status: 'done',
                  progress: 100,
                  fissions: t.fissions.map((f): FissionItem => ({ ...f, status: 'done', progress: 100 })),
                }
              : t
          )
        );
      }, 900);
      return;
    }

    const items = [
      { fileName: master.fileName },
      ...master.fissions.filter((f) => f.status !== 'done').map((f) => ({ fileName: f.fileName })),
    ];
    setTasks((prev) =>
      prev.map((t): MasterTask =>
        t.id === masterId
          ? {
              ...t,
              status: 'queued',
              progress: 0,
              fissions: t.fissions.map((f): FissionItem =>
                f.status === 'done' ? f : { ...f, status: 'queued', progress: 0 }
              ),
            }
          : t
      )
    );
    const clipDuration = Math.max(1.5, (master.audioDurationSec || 5) / 3);
    for (const item of items) {
      if (isStoppedRef.current) {
        updateItemStatus(masterId, item.fileName, 'stopped', 0);
        continue;
      }
      await acquireFfmpeg();
      if (isStoppedRef.current) {
        releaseFfmpeg();
        updateItemStatus(masterId, item.fileName, 'stopped', 0);
        continue;
      }
      updateItemStatus(masterId, item.fileName, 'picking', 0);
      try {
        const clips = await api.pickMaterialClips({ dir: settings.materialDir, count: 3, clipDuration });
        if (isStoppedRef.current) {
          updateItemStatus(masterId, item.fileName, 'stopped', 0);
          continue;
        }
        updateItemStatus(masterId, item.fileName, 'rendering', 0);
        await api.exportTask({
          groupName: master.group,
          masterTaskId: master.id,
          fileName: item.fileName,
          videoClips: clips,
          audioPath: master.audioPath,
          outputDir: settings.outputDir,
        });
        updateItemStatus(masterId, item.fileName, 'done', 100);
      } catch (err) {
        if (isStoppedRef.current) {
          updateItemStatus(masterId, item.fileName, 'stopped', 0);
        } else {
          alert(`直出失败 ${item.fileName}：${String((err as any)?.message || err)}`);
        }
      } finally {
        releaseFfmpeg();
      }
    }
    refreshPool();
  };

  const renderSingleFission = async (masterId: string, fissionId: string) => {
    const api = window.baijinlaiAPI;
    const master = tasks.find((t) => t.id === masterId);
    const fission = master?.fissions.find((f) => f.id === fissionId);
    if (!master || !fission) return;

    if (!api?.exportTask || !api?.pickMaterialClips || !master.audioPath) {
      setTasks((prev) =>
        prev.map((t): MasterTask =>
          t.id === masterId
            ? {
                ...t,
                fissions: t.fissions.map((f): FissionItem =>
                  f.id === fissionId ? { ...f, status: 'rendering', progress: 55 } : f
                ),
              }
            : t
        )
      );
      setTimeout(() => {
        setTasks((prev) =>
          prev.map((t): MasterTask =>
            t.id === masterId
              ? {
                  ...t,
                  fissions: t.fissions.map((f): FissionItem =>
                    f.id === fissionId ? { ...f, status: 'done', progress: 100 } : f
                  ),
                }
              : t
          )
        );
      }, 800);
      return;
    }

    setTasks((prev) =>
      prev.map((t): MasterTask =>
        t.id === masterId
          ? {
              ...t,
              fissions: t.fissions.map((f): FissionItem =>
                f.id === fissionId ? { ...f, status: 'queued', progress: 0 } : f
              ),
            }
          : t
      )
    );
    await acquireFfmpeg();
    if (isStoppedRef.current) {
      releaseFfmpeg();
      updateItemStatus(masterId, fission.fileName, 'stopped', 0);
      return;
    }
    updateItemStatus(masterId, fission.fileName, 'picking', 0);
    const clipDuration = Math.max(1.5, (master.audioDurationSec || 5) / 3);
    try {
      const clips = await api.pickMaterialClips({ dir: settings.materialDir, count: 3, clipDuration });
      if (isStoppedRef.current) {
        updateItemStatus(masterId, fission.fileName, 'stopped', 0);
        return;
      }
      updateItemStatus(masterId, fission.fileName, 'rendering', 0);
      await api.exportTask({
        groupName: master.group,
        masterTaskId: master.id,
        fileName: fission.fileName,
        videoClips: clips,
        audioPath: master.audioPath,
        outputDir: settings.outputDir,
      });
      updateItemStatus(masterId, fission.fileName, 'done', 100);
    } catch (err) {
      if (isStoppedRef.current) {
        updateItemStatus(masterId, fission.fileName, 'stopped', 0);
      } else {
        alert(`直出失败 ${fission.fileName}：${String((err as any)?.message || err)}`);
      }
    } finally {
      releaseFfmpeg();
    }
    refreshPool();
  };

  const visibleTasks = filterGroup === 'ALL' ? tasks : tasks.filter((t) => t.group === filterGroup);
  const selectedMasterIds = visibleTasks.filter((t) => t.selected).map((t) => t.id);
  const isRunning = tasks.some(
    (t) => MASTER_RUNNING.includes(t.status) || t.fissions.some((f) => FISSION_RUNNING.includes(f.status))
  );

  // 拉取 AI 模型列表（主进程代理，规避跨域）
  const handleFetchModels = async () => {
    if (!ensureDesktop()) return;
    if (!settings.llmUrl || !settings.llmKey) {
      showToast('请先填写接口地址与 API Key', 'warn');
      return;
    }
    setLlmModelMsg({ text: '正在读取模型列表', ok: true });
    try {
      const res = await window.baijinlaiAPI!.fetchLlmModels({
        baseUrl: settings.llmUrl,
        apiKey: settings.llmKey,
      });
      setLlmModels(res.models || []);
      setLlmModelMsg({ text: `已读取 ${res.count} 个模型`, ok: true });
    } catch (e) {
      setLlmModelMsg({ text: `读取失败：${String((e as Error)?.message || e)}`, ok: false });
    }
  };

  // 拉取百炼已克隆音色与内置音色
  const handleListVoices = async () => {
    if (!ensureDesktop()) return;
    if (!settings.bailianKey) {
      showToast('请先填写 DashScope API Key', 'warn');
      return;
    }
    setVoiceMsg({ text: '正在读取音色列表', ok: true });
    try {
      const res = await window.baijinlaiAPI!.listBailianVoices({ apiKey: settings.bailianKey });
      setVoiceOptions({ custom: res.custom || [], builtin: res.builtin || [] });
      if (res.error) setVoiceMsg({ text: `读取克隆音色失败：${res.error}`, ok: false });
      else setVoiceMsg({ text: `已读取 ${(res.custom || []).length} 个克隆音色`, ok: true });
    } catch (e) {
      setVoiceMsg({ text: `读取失败：${String((e as Error)?.message || e)}`, ok: false });
    }
  };

  // 试听当前选中音色
  const handleAudition = async () => {
    if (!ensureDesktop()) return;
    if (!settings.bailianKey) { showToast('请先填写 DashScope API Key', 'warn'); return; }
    if (!settings.bailianVoice) { showToast('请先选择默认音色', 'warn'); return; }
    setAuditioning(true);
    try {
      const res = await window.baijinlaiAPI!.auditionBailianVoice({
        apiKey: settings.bailianKey,
        model: settings.bailianTtsModel,
        voice: settings.bailianVoice,
      });
      const url = 'file:///' + res.path.replace(/\\/g, '/');
      const audio = new Audio(url);
      audio.play().catch(() => showToast('试听播放失败', 'error'));
    } catch (e) {
      showToast(`试听失败：${String((e as Error)?.message || e)}`, 'error');
    } finally {
      setAuditioning(false);
    }
  };

  // 选择克隆参考音频
  const handlePickCloneAudio = async () => {
    if (!ensureDesktop()) return;
    const r = await window.baijinlaiAPI!.selectAudioFile();
    if (r && r.path) {
      setCloneAudioPath(r.path);
      setCloneAudioName(r.name);
    }
  };

  // 新建声音克隆
  const handleCloneVoice = async () => {
    if (!ensureDesktop()) return;
    if (!settings.bailianKey) { showToast('请先填写 DashScope API Key', 'warn'); return; }
    if (!cloneAudioPath) { showToast('请选择参考音频文件', 'warn'); return; }
    if (!/^[A-Za-z0-9]{1,10}$/.test(clonePrefix)) {
      showToast('音色前缀仅限 1 到 10 位数字或英文字母', 'warn');
      return;
    }
    setCloning(true);
    try {
      const res = await window.baijinlaiAPI!.createBailianVoice({
        apiKey: settings.bailianKey,
        targetModel: settings.bailianTtsModel,
        audioPath: cloneAudioPath,
        prefix: clonePrefix,
      });
      setSettings({ ...settings, bailianVoice: res.voiceId });
      showToast('克隆成功，已自动选中新音色', 'success');
      setShowClonePanel(false);
      setCloneAudioPath('');
      setCloneAudioName('');
      setClonePrefix('');
      handleListVoices();
    } catch (e) {
      showToast(`克隆失败：${String((e as Error)?.message || e)}`, 'error');
    } finally {
      setCloning(false);
    }
  };

  // 运行选中：把所有已勾选母版（含其未完成裂变）投入并发队列
  const runSelected = () => {
    if (!ensureDesktop() || !validateRunConfig()) return;
    isStoppedRef.current = false;
    visibleTasks
      .filter((t) => t.selected && !MASTER_RUNNING.includes(t.status))
      .forEach((t) => renderMasterAndChildren(t.id));
  };

  // 运行未完成：自动筛选当前列表中尚未全部完成的母版并投入队列
  const runIncomplete = () => {
    if (!ensureDesktop() || !validateRunConfig()) return;
    isStoppedRef.current = false;
    visibleTasks
      .filter(
        (t) =>
          !MASTER_RUNNING.includes(t.status) &&
          (t.status !== 'done' || t.fissions.some((f) => f.status !== 'done'))
      )
      .forEach((t) => renderMasterAndChildren(t.id));
  };

  // 停止运行：清空排队任务 + 通知主进程终止子进程，进行中的任务标记为已停止（已完成保留）
  const stopRun = () => {
    if (!ensureDesktop()) return;
    isStoppedRef.current = true;
    const api = window.baijinlaiAPI;
    api?.stopAllRender?.().catch(() => { /* ignore */ });
    flushFfmpegQueue();
    const stopTargets: MasterStatus[] = ['queued', 'scripting', 'synthesizing', 'extracting', 'picking', 'rendering'];
    setTasks((prev) =>
      prev.map((t): MasterTask => ({
        ...t,
        status: stopTargets.includes(t.status) ? 'stopped' : t.status,
        fissions: t.fissions.map((f): FissionItem =>
          FISSION_RUNNING.includes(f.status) ? { ...f, status: 'stopped' } : f
        ),
      }))
    );
    setTimeout(() => {
      isStoppedRef.current = false;
    }, 1500);
  };

  // 单条任务改派分组：界面立即更新，同步把本地已导出成品文件夹移动到新分组目录
  const moveTaskToGroup = async (taskId: string, newGroup: string) => {
    const target = tasks.find((t) => t.id === taskId);
    if (!target || target.group === newGroup) return;
    const oldGroup = target.group;
    setTasks((prev) =>
      prev.map((t): MasterTask => (t.id === taskId ? { ...t, group: newGroup } : t))
    );
    const api = window.baijinlaiAPI;
    if (api?.moveTaskGroup) {
      try {
        await api.moveTaskGroup({
          oldGroup,
          newGroup,
          masterTaskId: taskId,
          outputDir: settings.outputDir,
        });
      } catch {
        /* 磁盘移动失败不回滚界面分组 */
      }
    }
  };

  // 行内新建分组并直接把当前任务划分进去
  const confirmRowNewGroup = (taskId: string) => {
    const name = rowNewGroupName.trim();
    if (!name) {
      setAddingGroupTaskId(null);
      return;
    }
    if (!groups.includes(name)) setGroups((prev) => [...prev, name]);
    moveTaskToGroup(taskId, name);
    setAddingGroupTaskId(null);
    setRowNewGroupName('');
  };

  // 批量移动：仅作用于当前可见且已勾选的任务，避免跨列表误操作
  const handleBatchMoveGroup = (newGroup: string) => {
    const targets = visibleTasks.filter((t) => t.selected && t.group !== newGroup);
    if (targets.length === 0) return;
    const api = window.baijinlaiAPI;
    setTasks((prev) =>
      prev.map((t): MasterTask =>
        t.selected && t.group !== newGroup ? { ...t, group: newGroup } : t
      )
    );
    targets.forEach((t) => {
      api
        ?.moveTaskGroup?.({
          oldGroup: t.group,
          newGroup,
          masterTaskId: t.id,
          outputDir: settings.outputDir,
        })
        .catch(() => {
          /* ignore */
        });
    });
  };

  return (
    <div className="h-screen bg-[#0B0D12] text-zinc-100 flex flex-col font-sans overflow-hidden select-none">
      {toast && (
        <div
          className="fixed top-5 left-1/2 -translate-x-1/2 z-[100] px-4 py-2 rounded-xl shadow-lg text-sm border bg-zinc-900/95 backdrop-blur max-w-[80vw]"
          style={{
            borderColor:
              toast.type === 'error' ? '#f87171' :
              toast.type === 'warn' ? '#fbbf24' :
              toast.type === 'success' ? '#34d399' : '#71717a',
            color:
              toast.type === 'error' ? '#fca5a5' :
              toast.type === 'warn' ? '#fcd34d' :
              toast.type === 'success' ? '#6ee7b7' : '#e4e4e7',
          }}
        >
          {toast.msg}
        </div>
      )}
      {/* 顶部全局导航栏 */}
      <header className="h-14 border-b border-zinc-800/90 bg-[#0F1219] px-5 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-amber-400 to-amber-600 flex items-center justify-center shadow-lg shadow-amber-500/20">
            <Sparkles className="w-4 h-4 text-zinc-950 stroke-[2.5]" />
          </div>
          <span className="font-bold tracking-wide text-base bg-gradient-to-r from-amber-200 via-amber-400 to-amber-200 bg-clip-text text-transparent">
            百发百中百金来
          </span>
        </div>

        {/* 双模式切换 */}
        <div className="flex items-center bg-zinc-900 p-1 rounded-xl border border-zinc-800">
          <button
            onClick={() => setActiveMode('batch')}
            className={`px-4 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-all cursor-pointer ${
              activeMode === 'batch'
                ? 'bg-gradient-to-r from-amber-500 to-amber-600 text-zinc-950 font-semibold'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Zap className="w-3.5 h-3.5" /> 批量生产列表
          </button>
          <button
            onClick={() => setActiveMode('editor')}
            className={`px-4 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-all cursor-pointer ${
              activeMode === 'editor'
                ? 'bg-gradient-to-r from-amber-500 to-amber-600 text-zinc-950 font-semibold'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Layers className="w-3.5 h-3.5" /> 精修剪辑台
          </button>
        </div>

        {/* 右侧硬件状态与设置 */}
        <div className="flex items-center gap-3">
          <button
            onClick={() => setShowGpuModal(true)}
            className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-zinc-900 hover:bg-zinc-800 border border-amber-500/20 text-xs text-zinc-200 cursor-pointer"
          >
            <span className={`w-2 h-2 rounded-full ${gpuCurrent.encode > 0 ? 'bg-amber-400 animate-pulse' : 'bg-zinc-600'}`} />
            <Cpu className="w-3.5 h-3.5 text-amber-400" />
            <span className="font-mono">{gpuCurrent.name} 编码 {gpuCurrent.encode}% {gpuCurrent.temperature}°C</span>
          </button>
          <button
            onClick={() => setShowSettings(true)}
            className="px-3 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700/80 text-xs text-zinc-200 flex items-center gap-1.5 cursor-pointer"
          >
            <Settings className="w-3.5 h-3.5 text-amber-400" />
            <span>系统与接口设置</span>
          </button>
        </div>
      </header>

      {activeMode === 'batch' ? (
        <div className="flex-1 flex flex-col overflow-hidden">
          {/* 全局状态进度看板 */}
          <div className="bg-[#11151E] border-b border-zinc-800/80 px-6 py-2.5 flex flex-col gap-2 shrink-0">
            <div className="flex items-center justify-between text-xs">
              <div className="flex items-center gap-6">
                <span className="text-zinc-400">
                  母版任务：<strong className="text-zinc-100 font-mono">{tasks.length}</strong>
                </span>
                <span className="text-zinc-400">
                  成片总计：<strong className="text-amber-400 font-mono">{allItemsCount}</strong>
                </span>
                <span className="text-zinc-400">
                  渲染中：<strong className="text-blue-400 font-mono">{renderingItemsCount}</strong>
                </span>
                <span className="text-zinc-400">
                  已直出：<strong className="text-emerald-400 font-mono">{doneItemsCount}</strong>
                </span>
              </div>

              <div className="flex items-center gap-3">
                <span className="text-amber-300 bg-amber-500/10 border border-amber-500/20 px-2.5 py-1 rounded-lg font-mono">
                  素材池余量：{formatSec(poolRemainingSec)}
                </span>
                <button
                  onClick={() => {
                    if (!ensureDesktop()) return;
                    window.baijinlaiAPI?.openOutputFolder?.(settings.outputDir);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 flex items-center gap-1.5 cursor-pointer"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-amber-400" /> 打开成品目录
                </button>
                <span className="font-mono text-emerald-400 font-bold w-10 text-right">{globalPercent}%</span>
              </div>
            </div>

            <div className="w-full h-1.5 bg-zinc-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-amber-500 via-amber-400 to-emerald-400 transition-all duration-500"
                style={{ width: `${globalPercent}%` }}
              />
            </div>
          </div>

          {/* 双模式新建任务台 */}
          <div className="px-6 py-3 bg-[#0D1017] border-b border-zinc-800/80 flex items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-2 flex-1 min-w-0">
              {/* 新建模式切换 */}
              <div className="flex bg-zinc-900 p-0.5 rounded-xl border border-zinc-800 shrink-0 text-xs">
                <button
                  onClick={() => setCreateTab('ai')}
                  className={`px-3 py-1.5 rounded-lg cursor-pointer transition-all ${
                    createTab === 'ai'
                      ? 'bg-zinc-800 text-amber-400 font-medium'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  AI写文案
                </button>
                <button
                  onClick={() => setCreateTab('link')}
                  className={`px-3 py-1.5 rounded-lg flex items-center gap-1 cursor-pointer transition-all ${
                    createTab === 'link'
                      ? 'bg-zinc-800 text-amber-400 font-medium'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  <Link2 className="w-3.5 h-3.5" /> 视频链接提取
                </button>
              </div>

              {/* 自定义分组选择与快捷新建 */}
              {isAddingGroupInline ? (
                <div className="flex items-center gap-1 bg-zinc-900 border border-amber-500/60 rounded-xl px-2 py-1 shrink-0">
                  <input
                    autoFocus
                    type="text"
                    value={inlineGroupName}
                    onChange={(e) => setInlineGroupName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleConfirmInlineGroup();
                      if (e.key === 'Escape') {
                        setInlineGroupName('');
                        setIsAddingGroupInline(false);
                      }
                    }}
                    placeholder="新分组名"
                    className="w-20 bg-transparent text-xs text-zinc-100 outline-none px-1"
                  />
                  <button
                    onClick={handleConfirmInlineGroup}
                    className="p-1 rounded-lg bg-amber-500/20 text-amber-400 hover:bg-amber-500/30 cursor-pointer"
                  >
                    <Check className="w-3 h-3" />
                  </button>
                  <button
                    onClick={() => {
                      setInlineGroupName('');
                      setIsAddingGroupInline(false);
                    }}
                    className="p-1 rounded-lg text-zinc-400 hover:text-zinc-200 cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ) : (
                <div className="flex items-center bg-zinc-900 border border-zinc-700/80 rounded-xl overflow-hidden shrink-0">
                  <select
                    value={selectedCreateGroup}
                    onChange={(e) => setSelectedCreateGroup(e.target.value)}
                    className="bg-transparent pl-2.5 pr-1.5 py-2 text-xs text-amber-300 font-medium outline-none cursor-pointer"
                  >
                    {groups.map((g) => (
                      <option key={g} value={g} className="bg-zinc-900 text-zinc-100">
                        {g}
                      </option>
                    ))}
                  </select>
                  <button
                    onClick={() => setIsAddingGroupInline(true)}
                    className="px-2 py-2 border-l border-zinc-800 text-zinc-400 hover:text-amber-400 hover:bg-zinc-800 transition-colors cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {createTab === 'ai' ? (
                <>
                  {/* 预设提示词组选择器 */}
                  <div className="flex items-center bg-zinc-900 border border-zinc-700/80 rounded-xl overflow-hidden shrink-0">
                    <select
                      value={selectedPresetId}
                      onChange={(e) => setSelectedPresetId(e.target.value)}
                      className="bg-transparent pl-2.5 pr-2 py-2 text-xs text-zinc-200 font-medium outline-none cursor-pointer max-w-[150px]"
                    >
                      {presets.map((p) => (
                        <option key={p.id} value={p.id} className="bg-zinc-900 text-zinc-100">
                          {p.name}
                        </option>
                      ))}
                    </select>
                    <button
                      onClick={() => setShowSettings(true)}
                      className="px-2 py-2 border-l border-zinc-800 text-zinc-400 hover:text-amber-400 hover:bg-zinc-800 transition-colors cursor-pointer"
                    >
                      <Settings className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  {/* 补充主题输入框（可选） */}
                  <input
                    type="text"
                    value={topicInput}
                    onChange={(e) => setTopicInput(e.target.value)}
                    placeholder="补充选题方向，留空则直接按所选提示词生成..."
                    className="flex-1 min-w-[140px] max-w-sm bg-zinc-900 border border-zinc-700/80 focus:border-amber-500 rounded-xl px-3 py-2 text-xs text-zinc-100 outline-none"
                  />

                  <div className="flex items-center bg-zinc-900 border border-zinc-700/80 rounded-xl px-2.5 py-1.5 text-xs shrink-0">
                    <span className="text-zinc-400 mr-1">数量</span>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={batchCount}
                      onChange={(e) => setBatchCount(Number(e.target.value))}
                      className="w-8 bg-transparent text-amber-400 font-mono font-bold text-center outline-none"
                    />
                  </div>
                </>
              ) : (
                <textarea
                  rows={1}
                  value={linkInput}
                  onChange={(e) => setLinkInput(e.target.value)}
                  placeholder="粘贴视频链接，多条请换行..."
                  className="flex-1 max-w-lg bg-zinc-900 border border-zinc-700/80 focus:border-amber-500 rounded-xl px-3.5 py-2 text-xs text-zinc-100 outline-none resize-none"
                />
              )}

              <button
                onClick={handleCreateTasks}
                className="px-4 py-2 rounded-xl bg-gradient-to-r from-amber-400 to-amber-600 hover:from-amber-300 hover:to-amber-500 text-zinc-950 font-semibold text-xs flex items-center gap-1.5 cursor-pointer shrink-0"
              >
                <PlusCircle className="w-3.5 h-3.5" />
                {createTab === 'ai' ? '生成任务' : '提取并生成'}
              </button>
            </div>

            {/* 右侧分组筛选与批量操作 */}
            <div className="flex items-center gap-2 shrink-0">
              <select
                value={filterGroup}
                onChange={(e) => setFilterGroup(e.target.value)}
                className="bg-zinc-900 border border-zinc-800 rounded-xl px-2.5 py-2 text-xs text-zinc-300 outline-none cursor-pointer"
              >
                <option value="ALL">全部分组</option>
                {groups.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
              </select>

              <button
                disabled={selectedMasterIds.length === 0 || isRunning}
                onClick={runSelected}
                className="px-3 py-2 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 disabled:opacity-40 text-xs text-amber-300 font-medium flex items-center gap-1.5 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" /> 运行选中
              </button>
              <button
                disabled={isRunning}
                onClick={runIncomplete}
                className="px-3 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 text-xs text-zinc-200 flex items-center gap-1.5 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5 text-amber-400" /> 运行未完成
              </button>
              {isRunning && (
                <button
                  onClick={stopRun}
                  className="px-3 py-2 rounded-xl bg-red-500/15 hover:bg-red-500/25 border border-red-500/40 text-xs text-red-400 font-semibold flex items-center gap-1.5 cursor-pointer"
                >
                  <Square className="w-3.5 h-3.5 fill-current" /> 停止运行
                </button>
              )}
              <button
                disabled={selectedMasterIds.length === 0}
                onClick={() => setTasks((prev) => prev.filter((t) => !t.selected))}
                className="px-3 py-2 rounded-xl bg-zinc-900 hover:bg-red-950/50 border border-zinc-800 disabled:opacity-40 text-xs text-zinc-400 hover:text-red-400 flex items-center gap-1.5 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" /> 删除
              </button>
              <select
                value={batchMoveGroup}
                disabled={selectedMasterIds.length === 0}
                onChange={(e) => {
                  const g = e.target.value;
                  if (!g) return;
                  setBatchMoveGroup(g);
                  handleBatchMoveGroup(g);
                  setBatchMoveGroup('');
                }}
                className="bg-zinc-900 border border-zinc-800 rounded-xl px-2.5 py-2 text-xs text-zinc-300 outline-none cursor-pointer disabled:opacity-40"
              >
                <option value="" disabled>
                  批量移动分组
                </option>
                {groups.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* 树状折叠任务列表 */}
          <div className="flex-1 overflow-auto px-6 py-4">
            <div className="rounded-2xl border border-zinc-800/90 bg-[#11151E] overflow-hidden">
              <table className="w-full text-left border-collapse table-fixed">
                <thead>
                  <tr className="border-b border-zinc-800 bg-zinc-900/90 text-[11px] text-zinc-400">
                    <th className="w-10 py-3 px-3 text-center">
                      <input
                        type="checkbox"
                        checked={visibleTasks.length > 0 && visibleTasks.every((t) => t.selected)}
                        onChange={() => {
                          const all = visibleTasks.every((t) => t.selected);
                          setTasks((prev) =>
                            prev.map((t): MasterTask =>
                              filterGroup === 'ALL' || t.group === filterGroup
                                ? { ...t, selected: !all }
                                : t
                            )
                          );
                        }}
                        className="accent-amber-500 cursor-pointer"
                      />
                    </th>
                    <th className="w-44 py-3 px-2">任务目录 / 所属分组</th>
                    <th className="w-[360px] py-3 px-3">口播文案</th>
                    <th className="w-48 py-3 px-3">百炼语音资产</th>
                    <th className="w-44 py-3 px-3">画面裂变</th>
                    <th className="w-52 py-3 px-3">任务进度</th>
                    <th className="w-40 py-3 px-3 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/70 text-xs">
                  {visibleTasks.map((task) => {
                    const fCount = fissionCounts[task.id] ?? 1;
                    return (
                      <React.Fragment key={task.id}>
                        {/* 母版主行 */}
                        <tr className={task.selected ? 'bg-amber-500/5' : 'hover:bg-zinc-900/50'}>
                          <td className="py-3 px-3 text-center">
                            <input
                              type="checkbox"
                              checked={task.selected}
                              onChange={() =>
                                setTasks((prev) =>
                                  prev.map((t): MasterTask =>
                                    t.id === task.id ? { ...t, selected: !t.selected } : t
                                  )
                                )
                              }
                              className="accent-amber-500 cursor-pointer"
                            />
                          </td>

                          {/* 文件夹编号与可切换分组 */}
                          <td className="py-3 px-2">
                            <div className="flex items-center gap-1.5">
                              {task.fissions.length > 0 ? (
                                <button
                                  onClick={() =>
                                    setTasks((prev) =>
                                      prev.map((t): MasterTask =>
                                        t.id === task.id ? { ...t, expanded: !t.expanded } : t
                                      )
                                    )
                                  }
                                  className="p-0.5 rounded hover:bg-zinc-800 text-amber-400 cursor-pointer"
                                >
                                  {task.expanded ? (
                                    <ChevronDown className="w-3.5 h-3.5" />
                                  ) : (
                                    <ChevronRight className="w-3.5 h-3.5" />
                                  )}
                                </button>
                              ) : (
                                <span className="w-4" />
                              )}
                              <span className="font-mono font-bold text-amber-400 truncate">{task.id}</span>
                              {addingGroupTaskId === task.id ? (
                                <input
                                  autoFocus
                                  value={rowNewGroupName}
                                  onChange={(e) => setRowNewGroupName(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') confirmRowNewGroup(task.id);
                                    if (e.key === 'Escape') {
                                      setAddingGroupTaskId(null);
                                      setRowNewGroupName('');
                                    }
                                  }}
                                  onBlur={() => confirmRowNewGroup(task.id)}
                                  placeholder="新分组名"
                                  className="w-20 px-1.5 py-0.5 rounded bg-zinc-950 border border-amber-500/60 text-amber-300 text-[10px] outline-none shrink-0"
                                />
                              ) : (
                                <select
                                  value={task.group}
                                  onChange={(e) => {
                                    if (e.target.value === '__new_group__') {
                                      setAddingGroupTaskId(task.id);
                                      setRowNewGroupName('');
                                    } else {
                                      moveTaskToGroup(task.id, e.target.value);
                                    }
                                  }}
                                  className="px-1.5 py-0.5 rounded bg-zinc-800 text-amber-300/90 text-[10px] outline-none cursor-pointer shrink-0"
                                >
                                  {groups.map((g) => (
                                    <option key={g} value={g} className="bg-zinc-900 text-zinc-100">
                                      {g}
                                    </option>
                                  ))}
                                  <option value="__new_group__" className="bg-zinc-900 text-amber-400">
                                    + 新建分组
                                  </option>
                                </select>
                              )}
                            </div>
                            <div className="pl-5 mt-1 flex items-center gap-1.5 text-[10px] text-zinc-500 truncate">
                              {task.presetName && (
                                <span className="text-zinc-400">[{task.presetName}]</span>
                              )}
                              {task.fissions.length > 0 && (
                                <button
                                  onClick={() =>
                                    setTasks((prev) =>
                                      prev.map((t): MasterTask =>
                                        t.id === task.id ? { ...t, expanded: !t.expanded } : t
                                      )
                                    )
                                  }
                                  className="text-amber-400/90 hover:underline cursor-pointer"
                                >
                                  含{task.fissions.length}条裂变
                                </button>
                              )}
                            </div>
                          </td>

                          {/* 固定视口文案 */}
                          <td className="py-3 px-3">
                            <div
                              onClick={() => setEditingTask(task)}
                              className={`w-full h-11 overflow-y-auto pr-1 leading-relaxed bg-zinc-950/60 border rounded-lg px-2.5 py-1.5 cursor-pointer group relative ${
                                task.status === 'scripting'
                                  ? 'border-amber-500/40 text-amber-300/80'
                                  : task.status === 'error'
                                  ? 'border-red-500/40 text-red-400'
                                  : 'border-zinc-800/80 hover:border-amber-500/50 text-zinc-300'
                              }`}
                            >
                              {task.script}
                              <Edit3 className="w-3 h-3 text-amber-400 opacity-0 group-hover:opacity-100 absolute right-1.5 bottom-1.5" />
                            </div>
                          </td>

                          {/* 语音信息 */}
                          <td className="py-3 px-3">
                            <div className="flex items-center gap-2">
                              <button className="w-6 h-6 rounded-full bg-amber-500/15 text-amber-400 flex items-center justify-center shrink-0">
                                <Volume2 className="w-3 h-3" />
                              </button>
                              <div className="truncate">
                                <div className="text-zinc-200 truncate">{task.audioName}</div>
                                <div className="text-[11px] font-mono text-emerald-400">
                                  {task.audioDurationSec > 0 ? `${task.audioDurationSec}s` : '等待文案'}
                                </div>
                              </div>
                            </div>
                          </td>

                          {/* 裂变操作 */}
                          <td className="py-3 px-3">
                            <div className="flex items-center gap-1.5">
                              <input
                                type="number"
                                min={1}
                                max={50}
                                value={fCount}
                                onChange={(e) =>
                                  setFissionCounts((prev) => ({
                                    ...prev,
                                    [task.id]: Number(e.target.value),
                                  }))
                                }
                                className="w-10 bg-zinc-950 border border-zinc-700 rounded-lg py-1 text-center font-mono text-amber-300 outline-none"
                              />
                              <button
                                onClick={() => handleFission(task)}
                                className="px-2.5 py-1 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-300 font-medium flex items-center gap-1 cursor-pointer shrink-0"
                              >
                                <Copy className="w-3 h-3" /> 裂变新画面
                              </button>
                            </div>
                          </td>

                          {/* 任务进度：文案 音频 画面 视频 四阶段状态灯 */}
                          <td className="py-3 px-3">
                            <StageProgress ui={deriveMasterUI(task)} />
                          </td>

                          {/* 操作 */}
                          <td className="py-3 px-3 text-right">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                onClick={() => {
                                  if (!ensureDesktop() || !validateRunConfig()) return;
                                  isStoppedRef.current = false;
                                  renderMasterAndChildren(task.id);
                                }}
                                className="px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 flex items-center gap-1 cursor-pointer"
                              >
                                <Zap className="w-3 h-3 text-amber-400" /> {task.status === 'done' ? '重新运行' : '运行'}
                              </button>
                              <button
                                onClick={() => setActiveMode('editor')}
                                className="px-2.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-300 cursor-pointer"
                              >
                                精修
                              </button>
                            </div>
                          </td>
                        </tr>

                        {/* 折叠展开的裂变子项行 */}
                        {task.expanded &&
                          task.fissions.map((fission) => (
                            <tr
                              key={fission.id}
                              className="bg-[#0C0F16] hover:bg-zinc-900/40 text-zinc-400"
                            >
                              <td className="py-2 px-3 text-center" />
                              <td className="py-2 px-2 pl-6">
                                <div className="flex items-center gap-1.5 text-[11px]">
                                  <CornerDownRight className="w-3 h-3 text-zinc-600 shrink-0" />
                                  <span className="font-mono text-zinc-300">{fission.fileName}</span>
                                </div>
                              </td>
                              <td className="py-2 px-3 text-[11px] text-zinc-500 truncate">
                                归属目录：{task.group}/{task.id}/
                              </td>
                              <td className="py-2 px-3 text-[11px] text-zinc-500 font-mono">
                                复用 {task.audioName}
                              </td>
                              <td className="py-2 px-3 text-[11px] text-zinc-500">
                                独立随机画面
                              </td>
                              <td className="py-2 px-3">
                                <StageProgress ui={deriveFissionUI(fission)} />
                              </td>
                              <td className="py-2 px-3 text-right">
                                <div className="inline-flex items-center gap-1.5">
                                  <button
                                    onClick={() => renderSingleFission(task.id, fission.id)}
                                    className="px-2 py-1 rounded bg-zinc-800/80 hover:bg-zinc-700 text-[11px] text-zinc-200 cursor-pointer"
                                  >
                                    运行
                                  </button>
                                  <button
                                    onClick={() =>
                                      setTasks((prev) =>
                                        prev.map((t): MasterTask =>
                                          t.id === task.id
                                            ? {
                                                ...t,
                                                fissions: t.fissions.filter(
                                                  (f) => f.id !== fission.id
                                                ),
                                              }
                                            : t
                                        )
                                      )
                                    }
                                    className="p-1 rounded hover:text-red-400 text-zinc-500 cursor-pointer"
                                  >
                                    <Trash2 className="w-3 h-3" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          ))}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex-1 flex flex-col items-center justify-center text-zinc-400 gap-3">
          <Layers className="w-10 h-10 text-amber-400" />
          <div className="text-sm text-zinc-200">多轨精修剪辑台</div>
          <button
            onClick={() => setActiveMode('batch')}
            className="px-4 py-2 rounded-xl bg-amber-500 text-zinc-950 font-semibold text-xs cursor-pointer"
          >
            返回生产列表
          </button>
        </div>
      )}

      {/* 系统与接口设置弹窗 */}
      {showSettings && (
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
                  </div>
                  <div>
                    <label className="text-zinc-400 block mb-1">语音合成模型</label>
                    <input
                      value={settings.bailianTtsModel}
                      onChange={(e) => setSettings({ ...settings, bailianTtsModel: e.target.value })}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-zinc-200"
                    />
                  </div>
                  <div className="col-span-2">
                    <label className="text-zinc-400 block mb-1">默认音色</label>
                    <div className="flex items-center gap-2">
                      <select
                        value={settings.bailianVoice}
                        onChange={(e) => setSettings({ ...settings, bailianVoice: e.target.value })}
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
                            <option value="longxiaochun">longxiaochun</option>
                          )}
                        </optgroup>
                      </select>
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
                      onClick={async () => {
                        if (!ensureDesktop()) return;
                        const p = await window.baijinlaiAPI?.selectFolder?.();
                        if (p) setSettings((s) => ({ ...s, materialDir: p }));
                      }}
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
                      onClick={async () => {
                        if (!ensureDesktop()) return;
                        const p = await window.baijinlaiAPI?.selectFolder?.();
                        if (p) setSettings((s) => ({ ...s, outputDir: p }));
                      }}
                      className="px-3 py-2 rounded-lg bg-zinc-800 text-zinc-200 cursor-pointer"
                    >
                      浏览
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div className="px-6 py-3.5 border-t border-zinc-800 bg-zinc-900/60 flex justify-end">
              <button
                onClick={() => setShowSettings(false)}
                className="px-5 py-2 rounded-xl bg-gradient-to-r from-amber-400 to-amber-600 text-zinc-950 font-semibold text-xs cursor-pointer"
              >
                保存设置
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 单条文案编辑弹窗 */}
      {editingTask && (
        <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50 p-4">
          <div className="w-full max-w-lg rounded-2xl bg-[#121620] border border-zinc-800 p-5 space-y-4">
            <div className="flex items-center justify-between text-sm font-bold text-amber-400">
              <span>编辑文案 {editingTask.id}</span>
              <button
                onClick={() => setEditingTask(null)}
                className="text-zinc-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <textarea
              rows={6}
              value={editingTask.script}
              onChange={(e) => setEditingTask({ ...editingTask, script: e.target.value })}
              className="w-full bg-zinc-950 border border-zinc-800 focus:border-amber-500 rounded-xl p-3 text-xs text-zinc-200 leading-relaxed outline-none"
            />
            <div className="flex justify-end gap-2 text-xs">
              <button
                onClick={() => setEditingTask(null)}
                className="px-4 py-2 rounded-xl bg-zinc-800 text-zinc-300 cursor-pointer"
              >
                取消
              </button>
              <button
                onClick={() => {
                  setTasks((prev) =>
                    prev.map((t) => (t.id === editingTask.id ? editingTask : t))
                  );
                  setEditingTask(null);
                }}
                className="px-4 py-2 rounded-xl bg-amber-500 text-zinc-950 font-semibold cursor-pointer"
              >
                保存修改
              </button>
            </div>
          </div>
        </div>
      )}

      <GpuMonitorModal
        open={showGpuModal}
        onClose={() => setShowGpuModal(false)}
        current={gpuCurrent}
        history={gpuHistory}
      />
    </div>
  );
}
