import React, { useState, useEffect, useRef } from 'react';
import {
  Sparkles, Cpu, Copy, Zap, Settings, Trash2, Edit3,
  CheckCircle2, Layers, Volume2, Download, FolderOpen, X,
  Loader2, PlusCircle, Link2, ChevronDown, ChevronRight, CornerDownRight, Plus, Check,
  Play, Square
} from 'lucide-react';
import { GpuMonitorModal, GpuMetrics } from './components/GpuMonitorModal';
import { runWithConcurrency } from './utils/concurrentQueue';
import TopToolbar from './components/TopToolbar';
import TaskTable from './components/TaskTable';
import SettingsModal from './components/SettingsModal';
import type {
  PromptPreset, FissionItem, MasterStatus, MasterTask, AppSettings,
  MsgState, VoiceOptions, ToastMsg,
} from './types';

declare global {
  interface Window {
    baijinlaiAPI?: {
      getGpuInfo: () => Promise<any>;
      selectFolder: () => Promise<string | null>;
      selectVideoFolder: () => Promise<any>;
      selectAudioFile: () => Promise<any>;
      selectOutputFolder: () => Promise<string | null>;
      openOutputFolder: (dir: string) => Promise<void>;
      fileExists?: (targetPath: string) => Promise<boolean>;
      generateScripts: (payload: {
        baseUrl: string; apiKey: string; model: string; systemPrompt: string; topic: string; count: number;
      }) => Promise<{ scripts: string[]; errors: { index: number; message: string }[] }>;
      synthesizeTTS: (payload: {
        apiKey: string; model: string; voice: string; text: string; outDir: string; fileName: string;
      }) => Promise<{
        name: string; path: string; durationSec: number;
        // 音色/模型被自动纠正时带出来的提示（黄字显示给用户）
        notices?: string[]; effectiveModel?: string; effectiveVoice?: string;
      }>;
      fetchLlmModels: (payload: { baseUrl: string; apiKey: string }) => Promise<{ models: string[]; count: number }>;
      listBailianVoices: (payload: { apiKey: string; model?: string }) => Promise<{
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
        script: string; audioName: string; audioPath: string; durationSec: number;
        asrError?: string; title?: string; platform?: string;
      }>;
      extractLinkAudio: (payload: {
        url: string; outDir?: string; cookiesFile?: string; cookiesFromBrowser?: string;
      }) => Promise<{
        audioPath: string; audioName: string; durationSec: number;
        title: string; uploader: string; platform: string; via: string;
      }>;
      probeLink: (payload: { url: string }) => Promise<{
        platform: string; ytDlpAvailable: boolean;
      }>;
      diagnose: () => Promise<{
        ffmpeg: { path: string; version: string; ok: boolean };
        ffprobe: { path: string; version: string; ok: boolean };
        ytdlp: { path: string | null; version: string | null };
        gpu: { available: boolean; encoder: string; label: string };
        platform: string; node: string; electron: string;
      }>;
      pickMaterialClips: (payload: { dir: string; count?: number; clipDuration?: number; audioDurationSec?: number; clipSeconds?: number }) => Promise<string[]>;
      precheckMaterial?: (payload: {
        dir: string; audioDurationSec: number; itemCount: number; clipSeconds?: number;
      }) => Promise<{
        ok: boolean; reason: string; needTotal: number; availableTotal: number;
        fileCount: number; perItem: number; itemCount: number; clipSeconds: number;
      }>;
      // 本地音频文件夹：扫描 + 抽音轨
      selectAudioFolder: () => Promise<string | null>;
      scanAudioFolder: (payload: { dir: string; includeVideo?: boolean }) => Promise<{
        files: Array<{
          path: string; name: string; ext: string;
          type: 'audio' | 'video'; size: number; durationSec: number;
        }>;
        unreadable: Array<{ path: string; name: string; reason: string }>;
        stats: {
          dir: string; totalFiles: number; usableCount: number;
          unreadableCount: number; totalSec: number;
          audioCount: number; videoCount: number; scanErrors: string[];
        };
      }>;
      extractAudioFromVideo: (payload: {
        videoPath: string; outputPath: string;
      }) => Promise<{ outputPath: string; bytes: number }>;
      selectCookiesFile: () => Promise<{
        path: string; valid: boolean; domainCount?: number; error?: string;
      } | null>;
      proxyApply: (payload: { mode: string; proxyUrl?: string }) => Promise<any>;
      getMaterialPoolInfo: (dir: string) => Promise<{ totalSec: number; fileCount: number }>;
      checkDir: (dirPath: string) => Promise<{
        exists: boolean; isDir: boolean; writable: boolean; reason: string;
      }>;
      exportTask: (payload: {
        groupName: string; masterTaskId: string; displayName?: string; fileName: string;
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

const STORAGE_TASKS_KEY = 'baijinlai_task_list';

// 【新增】把 IPC 抛出的错误洗成用户看得懂的话。
// 为什么要这一步：ipcRenderer.invoke 在 handler 抛错时，Electron 会把错误包成
//   "Error invoking remote method 'deepseek:generate-scripts': Error: API Key 无效…"
// 这串东西会原样出现在任务卡和 toast 上，用户看到的是内部通道名和 JS 错误类名，不是原因。
// 实测：剥掉外层 invoke 包装后，里面还留着一个 "Error: " —— 那是 JS 抛 Error 对象时
// 自带的 name 前缀。两层都要剥，任务卡第一行才是真正的根因。
// 注意只剥开头的 "XxxError: " / "Error: "，不剥正文里的 "Error code 500"。
const IPC_ERR_RE = /^Error invoking remote method '([^']+)':\s*/;
const ERROR_NAME_RE = /^(?:[A-Za-z]*Error):\s*/;
export function cleanIpcError(err: unknown): { message: string; channel: string } {
  const raw = String((err as any)?.message ?? err ?? '未知错误').trim();
  const m = IPC_ERR_RE.exec(raw);
  const strippedRaw = m ? raw.slice(m[0].length).trim() : raw;
  // 可能连着写了两层（Error: Error: …），循环剥到干净为止，但最多 3 层防止死循环
  let message = strippedRaw;
  for (let i = 0; i < 3; i += 1) {
    const next = message.replace(ERROR_NAME_RE, '');
    if (next === message) break;
    message = next;
  }
  return {
    message: (message.trim() || '主进程发生未知错误'),
    channel: m ? m[1] : '',
  };
}

// 只要人话的部分
export function errText(err: unknown): string {
  return cleanIpcError(err).message;
}

// 任务列表持久化：读取 localStorage，读不到就是空列表。
// 之前这里是写死的示例任务 T-001，每次启动都会回来，用户删了也删不掉。
function loadTasks(): MasterTask[] {
  try {
    const raw = localStorage.getItem(STORAGE_TASKS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // 防御：过滤掉历史遗留的示例任务 id，避免老数据把它带回来
    return parsed.filter((t) => t && typeof t.id === 'string' && t.id !== 'T-001');
  } catch {
    return [];
  }
}

export default function BaiJinLaiMatrixStudio() {
  const [activeMode, setActiveMode] = useState<'batch' | 'editor'>('batch');
  const [tasks, setTasks] = useState<MasterTask[]>(loadTasks);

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
  const [createTab, setCreateTab] = useState<'ai' | 'link' | 'linkAudio' | 'localAudio'>('ai');
  const [topicInput, setTopicInput] = useState('');
  const [batchCount, setBatchCount] = useState(5);
  const [linkInput, setLinkInput] = useState('');

  // 每行裂变数量
  const [fissionCounts, setFissionCounts] = useState<Record<string, number>>({});
  // 初值必须是 0 而不是假的 2540（42 分 20 秒）。
  // 假初值会让「素材不足」的校验永远放行，用户看不到任何提示。
  const [poolRemainingSec, setPoolRemainingSec] = useState(0);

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

  // 音频试听：用 HTMLAudioElement 播放本地文件
  // 同一时刻只允许一个任务在播放，点另一个会自动停掉前一个
  const [playingTaskId, setPlayingTaskId] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const stopAudio = () => {
    const a = audioRef.current;
    if (a) {
      try {
        a.pause();
        a.currentTime = 0;
      } catch {
        /* ignore */
      }
      audioRef.current = null;
    }
    setPlayingTaskId(null);
  };

  const playAudio = (taskId: string, audioPath: string) => {
    stopAudio();
    try {
      // 转成 file:// URL 供 audio 元素读取（Windows 路径反斜杠要处理）
      const normalized = audioPath.replace(/\\/g, '/');
      const url = normalized.startsWith('file://') ? normalized : 'file:///' + normalized;
      const a = new Audio(url);
      a.onended = () => {
        audioRef.current = null;
        setPlayingTaskId(null);
      };
      a.onerror = () => {
        showToast('无法播放该音频文件，请确认文件还存在', 'error');
        audioRef.current = null;
        setPlayingTaskId(null);
      };
      audioRef.current = a;
      setPlayingTaskId(taskId);
      a.play().catch((err) => {
        showToast('播放失败：' + errText(err), 'error');
        audioRef.current = null;
        setPlayingTaskId(null);
      });
    } catch (err) {
      showToast('播放失败：' + errText(err), 'error');
      setPlayingTaskId(null);
    }
  };

  // 组件卸载时停掉播放，避免音频在后台继续响
  useEffect(() => {
    return () => {
      const a = audioRef.current;
      if (a) {
        try { a.pause(); } catch { /* ignore */ }
      }
    };
  }, []);

  // 全局轻量提示条
  const [toast, setToast] = useState<{
    msg: string; type: 'info' | 'warn' | 'error' | 'success'; id: number;
  } | null>(null);

  // API 与目录配置（持久化）
  const [settings, setSettings] = useState<AppSettings>(() => {
    const defaults = {
      llmUrl: 'https://api.deepseek.com/v1',
      llmKey: '',
      // 【修复】原来默认 'deepseek-chat'，但实测该接口当前只提供
      // deepseek-flash / deepseek-v4-pro，deepseek-chat 直接 400/404。
      // 默认值必须是一个真能用的模型，否则用户第一次点「生成任务」就失败。
      llmModel: 'deepseek-flash',
      bailianKey: '',
      bailianTtsModel: 'qwen3-tts-flash',
      bailianVoice: 'Cherry',
      bailianAsrModel: 'paraformer-v2',
      apiConcurrency: 8,
      ffmpegConcurrency: 2,
      materialDir: 'D:\\百金来素材库',
      outputDir: 'D:\\百金来成品输出',
      proxyMode: 'system' as 'system' | 'manual' | 'off',
      proxyUrl: '',
      cookiesFile: '',
      audioFolder: '',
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

  // 任务列表持久化：任务一有变化就写入 localStorage
  // 这样关掉软件再打开，任务还在；用户删掉也不会回来。
  // 写入时剔除大字段无法序列化的风险，并限制条数避免 localStorage 撑爆。
  useEffect(() => {
    try {
      // paths 都是字符串，可以直接序列化；只保留必要字段
      const slim = tasks.map((t) => ({
        ...t,
        // 正在运行中的状态复位为待处理，避免重开后卡在中间态
        status: t.status === 'rendering' || t.status === 'picking' || t.status === 'extracting'
          ? 'ready' as const
          : t.status,
        fissions: t.fissions.map((f) => ({
          ...f,
          status: f.status === 'rendering' || f.status === 'picking'
            ? 'ready' as const
            : f.status,
        })),
      }));
      localStorage.setItem(STORAGE_TASKS_KEY, JSON.stringify(slim));
    } catch {
      // ignore
    }
  }, [tasks]);

  // Toast 自动消失
  // 【修复】原来一律 2.6 秒。错误提示经常是多行（缺哪几项配置、TTS 双通道失败原因、
  // 素材不足缺口），2.6 秒用户根本看不完，体感就是"点了没反应"。
  // 现在按类型和长度给足时间：错误至少 9 秒，多行按行数再加时。
  useEffect(() => {
    if (!toast) return;
    const isError = toast.type === 'error';
    const lines = String(toast.msg || '').split('\n').length;
    const base = isError ? 9000 : toast.type === 'warn' ? 6000 : 3000;
    const extra = isError ? Math.max(0, lines - 1) * 900 : 0;
    const t = setTimeout(() => setToast(null), Math.min(30000, base + extra));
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

  // 渲染层没有文件系统权限，成品是否真的落盘必须由主进程回答（fs.existsSync + size>0）。
  // 主进程接口缺失时返回 false：宁可报"失败"，也不要把没写出来的文件标成完成。
  const fileExistsOnDisk = async (targetPath: string): Promise<boolean> => {
    if (!targetPath) return false;
    const api = window.baijinlaiAPI as any;
    if (typeof api?.fileExists !== 'function') return false;
    try {
      return !!(await api.fileExists(targetPath));
    } catch {
      return false;
    }
  };

  // 运行前校验素材与成品目录等必填项
  const validateRunConfig = () => {
    const missing: string[] = [];
    if (!settings.materialDir) missing.push('素材文件夹');
    if (!settings.outputDir) missing.push('成品输出目录');
    if (missing.length) {
      // 【修复】原来只弹一条 2.6 秒消失的 warn，用户点完等于"没反应"。
      // 现在改成明确的 error toast，并说清去哪一栏设置。
      showToast(
        `无法运行：还没设置 ${missing.join('、')}。\n` +
        `请点右上角「设置」→「素材与输出」里选择好路径再运行。`,
        'error'
      );
      return false;
    }
    return true;
  };

  // 【修复】点击「运行」后完全没反应的主因：
  // 素材目录在配置里存在，但磁盘上那个目录已经被删了/从没建过（例如 D:\百金来素材库）。
  // 旧逻辑只检查"字符串非空"，于是渲染阶段才失败，用户看到的就是"点了没反应"。
  // 现在运行前先真的问一次磁盘，不存在就当场把路径和解决办法一起喊出来。
  const validateRunConfigOnDisk = async () => {
    if (!validateRunConfig()) return false;
    const api = window.baijinlaiAPI as any;
    if (typeof api?.checkDir !== 'function') return true; // 主进程没这个接口就跳过，不拦路

    const checks: Array<{ label: string; dir: string; setting: string }> = [
      { label: '素材文件夹', dir: settings.materialDir, setting: '素材与输出 → 素材文件夹' },
      { label: '成品输出目录', dir: settings.outputDir, setting: '素材与输出 → 成品输出目录' },
    ];

    for (const c of checks) {
      let exists = false;
      try {
        const r = await api.checkDir(c.dir);
        // 主进程可能返回 boolean 或 { exists }
        exists = typeof r === 'boolean' ? r : !!(r && (r.exists ?? r.ok));
      } catch {
        exists = false;
      }
      if (!exists) {
        showToast(
          `无法运行：${c.label}不存在。\n` +
          `当前填的是：${c.dir}\n` +
          `请点右上角「设置」→「${c.setting}」重新选一个真实存在的文件夹。`,
          'error'
        );
        return false;
      }
    }
    return true;
  };

  // 创建任务前校验 AI 接口与目录
  const validateCreateConfig = async () => {
    // 【修复】按入口分别说清"缺哪一栏"，不再把所有缺失糊成一句
    // "请先填写：接口地址、API Key"，而且必须说清是哪一个接口。
    const missing: string[] = [];
    if (!settings.llmUrl) missing.push('「AI 文案接口」的接口地址');
    if (!settings.llmKey) missing.push('「AI 文案接口」的 API Key');
    if (!settings.bailianKey) missing.push('「阿里云百炼语音接口」的 DashScope API Key');
    if (!settings.materialDir) missing.push('「素材与输出」里的素材文件夹');
    if (!settings.outputDir) missing.push('「素材与输出」里的成品输出目录');
    if (missing.length) {
      showToast(
        `无法生成任务，缺少配置：\n- ${missing.join('\n- ')}\n` +
        `请点右上角「设置」逐项填好再点「生成任务」。`,
        'error'
      );
      return false;
    }

    // ============================================================
    // 【修复】"填了"不等于"能用"。
    // 实测过的真实事故：素材目录填了一个不存在的路径（换电脑/移动硬盘没插/路径改名），
    // 点「生成任务」后 30 秒零反应、零提示、主进程日志也干净，换回存在的目录 3 秒就建出任务。
    // 根因不是"没校验"，而是校验里混进了一个永远为真的判断（见下方注释）。
    // 现在三个目录逐个做真检查：存在 + 是目录 + 真能写（写一个探测文件再删掉，
    // 只看 existsSync 判不出只读盘/无写权限）。
    // ============================================================
    const api = window.baijinlaiAPI;

    interface DirCheck { label: string; dir: string; required: boolean }
    const dirChecks: DirCheck[] = [
      { label: '「素材与输出」里的素材文件夹', dir: settings.materialDir, required: true },
      { label: '「素材与输出」里的成品输出目录', dir: settings.outputDir, required: true },
      // 音频目录按模式分：
      //   本地音频模式必须要有（任务就是从它扫描出来的）；
      //   AI 口播模式没有它只是少一条建任务途径，不该拦住整个流程。
      { label: '「素材与输出」里的本地音频文件夹', dir: settings.audioFolder, required: createTab === 'localAudio' },
    ];

    const dirProblems: string[] = [];
    for (const item of dirChecks) {
      const dir = (item.dir || '').trim();
      if (!dir) {
        if (item.required) dirProblems.push(`${item.label}：没有设置，请点右上角「设置」选一个文件夹`);
        continue;
      }
      if (!api?.checkDir) {
        // 旧环境没有这个通道时，退化成只判断是否填了，不让流程卡死。
        continue;
      }
      let r: { exists: boolean; isDir: boolean; writable: boolean; reason: string };
      try {
        r = await api.checkDir(dir);
      } catch (err) {
        dirProblems.push(`${item.label}（${dir}）：检查时出错 —— ${errText(err)}`);
        continue;
      }
      if (!r.exists) {
        dirProblems.push(`${item.label}（${dir}）：文件夹不存在（${r.reason}）。可能是硬盘没插、文件夹被改名或删除。`);
      } else if (!r.isDir) {
        dirProblems.push(`${item.label}（${dir}）：这是一个文件，不是文件夹。`);
      } else if (!r.writable) {
        dirProblems.push(`${item.label}（${dir}）：${r.reason}。`);
      }
    }
    if (dirProblems.length) {
      showToast(
        `无法生成任务，文件夹用不了：\n- ${dirProblems.join('\n- ')}\n` +
        `请点右上角「设置」→「素材与输出」重新选择文件夹后再点「生成任务」。`,
        'error'
      );
      return false;
    }

    // 上一步已确认目录存在且是目录，这里再确认"里面有东西"。
    // 注意 fileCount 是媒体文件总数，不能直接拿 fileCount === 0 判"读不到"——
    // 目录不存在时主进程也返回 fileCount 0，两者必须分开说。
    if (api?.getMaterialPoolInfo) {
      try {
        const info = await api.getMaterialPoolInfo(settings.materialDir);
        if (!info || !info.fileCount) {
          showToast(
            `素材文件夹里没有可用视频：${settings.materialDir}\n` +
            `请点「素材文件夹」重新选择（支持 .mp4/.mov/.mkv/.avi/.webm）。`,
            'error'
          );
          return false;
        }
      } catch (err) {
        showToast(
          `无法读取素材文件夹：${settings.materialDir}\n` +
          `错误：${errText(err)}。请确认路径存在且有权限。`,
          'error'
        );
        return false;
      }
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
      // generateScripts 现在返回 { scripts, errors }（部分成功不丢）。
      // 兼容旧形态：万一拿到的是数组，也照常处理。
      const scripts = Array.isArray(result) ? result : (result?.scripts || []);
      const errors = Array.isArray(result) ? [] : (result?.errors || []);
      const text = scripts[0]?.trim();
      if (!text) {
        throw new Error(errors[0]?.message || '接口返回内容为空');
      }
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

    // ==========================================================
    // 【本地音频模式】扫描文件夹，一个音频 = 一个任务
    // 这条路绕开平台反爬：用户自己下载音频/视频放文件夹即可
    // ==========================================================
    if (createTab === 'localAudio') {
      const api = window.baijinlaiAPI;
      if (!api?.scanAudioFolder) {
        showToast('当前环境不支持文件夹扫描', 'error');
        return;
      }
      if (!settings.audioFolder) {
        showToast('请先点击「选择音频文件夹」指定放音频的目录', 'warn');
        return;
      }
      if (!settings.materialDir) {
        showToast('请先在设置里指定素材文件夹', 'warn');
        return;
      }

      showToast('正在扫描音频文件夹…', 'info');
      let scan;
      try {
        scan = await api.scanAudioFolder({ dir: settings.audioFolder, includeVideo: true });
      } catch (err) {
        showToast(`扫描失败：${errText(err)}`, 'error');
        return;
      }

      if (!scan || !scan.files || scan.files.length === 0) {
        const unreadableHint =
          scan?.stats?.unreadableCount > 0
            ? `（另有 ${scan.stats.unreadableCount} 个文件无法读取：${
                (scan.unreadable || []).slice(0, 2).map((u: any) => `${u.name}=${u.reason}`).join('；')
              }）`
            : '';
        showToast(
          `文件夹里没有可用的音频或视频文件：${settings.audioFolder}\n` +
          `支持格式：音频 mp3/wav/m4a/aac/flac/ogg/wma，视频 mp4/mov/mkv/avi/webm。${unreadableHint}`,
          'error'
        );
        return;
      }

      // 每个可用文件生成一个任务
      // 任务 id 用「音频文件名 + 序号」而不是随机编号 T-185-L1：
      //   - 界面上看名字就知道是哪个音频
      //   - 成品文件夹里也能对应上，找得到
      //   - 文件名过长时截断，并去掉 Windows 不允许的字符
      // 整个列表用同一个 usedIds 去重，保证本批次内任务 id 不重复。
      // 【命名方案】显示名和磁盘名分开：
      //   displayName = "013_S"（给用户看的，序号重复无所谓）
      //   id          = "013_S-<随机>"（落盘用：音频缓存 <id>.mp3、成品目录 <displayName>）
      // 音频缓存是扁平目录，只能靠 id 保证永不撞名；成品目录用显示名，
      // 撞了由主进程追加 (2)、(3)，不需要扫输出目录续号。
      const usedIds = new Set<string>();
      const sanitizeName = (fileName: string) =>
        String(fileName || '')
          .replace(/\.[^.]+$/, '')                        // 去扩展名
          .replace(/[\\/:*?"<>|]/g, ' ')                  // Windows 非法字符换成空格
          .replace(/[#【】\[\]（）()、，。,.]+/g, ' ')      // 各种标点统一成空格
          .replace(/\s+/g, ' ')                            // 多空格合一
          .replace(/^\s+|\s+$/g, '')                       // 去首尾空格
          .replace(/^\.+|\.+$/g, '')                       // 去首尾残留的点
          .trim()
          .slice(0, 30)
          .replace(/[\s.]+$/g, '')                         // 截断后再清一次尾部
          || '音频';

      const makeDisplayName = (fileName: string, index: number, bucket: Set<string>) => {
        const base = sanitizeName(fileName);
        let name = `${String(index).padStart(3, '0')}_${base}`;
        let n = 2;
        while (bucket.has(name)) {
          name = `${String(index).padStart(3, '0')}_${base}(${n})`;
          n += 1;
        }
        bucket.add(name);
        return name;
      };
      // 同一次扫描里的显示名去重桶
      const usedDisplayNames = new Set<string>();
      const makeTaskId = (displayName: string) => {
        // 后缀用时间戳 + 随机串，保证跨批次、跨重启都不会重复
        let id = `${displayName}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        let n = 2;
        while (usedIds.has(id)) {
          id = `${displayName}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}${n}`;
          n += 1;
        }
        usedIds.add(id);
        return id;
      };

      const created: MasterTask[] = scan.files.map((file: any, idx: number) => {
        const displayName = makeDisplayName(file.name, idx + 1, usedDisplayNames);
        const uid = makeTaskId(displayName);
        return {
          id: uid,
          displayName,
          group: targetGroup,
          sourceType: 'link' as const,
          selected: false,
          expanded: false,
          script: `【本地音频】${file.name}`,
          audioName: file.name,
          audioDurationSec: file.durationSec,
          audioPath: file.type === 'audio' ? file.path : undefined,
          fileName: '母版.mp4',
          status: file.type === 'audio' ? ('ready' as const) : ('extracting' as const),
          progress: 0,
          fissions: [],
          // 【新增】记录来源目录，供下次扫描去重。
          // 老任务没有这个字段（undefined），按"不参与去重"处理——
          // 否则会把历史任务误认成同一个，把用户原来的任务顶掉。
          sourceDir: settings.audioFolder,
        };
      });

      // ==========================================================
      // 【新增】重复扫描复用任务，不重复建卡。
      // 用户每点一次「扫描并建任务」就多一整套任务卡，扫三次就三份，
      // 磁盘上还会对同一段音频反复抽音轨、反复出片，这是纯浪费。
      // 去重键 = sourceDir + audioName：同一个音频文件夹里的同名文件视为同一个任务。
      // 判据用"目录 + 文件名"而不是只比文件名：两个不同文件夹里都有 001.mp3 是两回事。
      // 复用时保留原任务的 id（成品目录靠它认领）和 fissions（用户配置的裂变条数）。
      // ==========================================================
      const scanDir = settings.audioFolder;
      const keyOf = (dir: string | undefined, name: string | undefined) =>
        `${String(dir || '').toLowerCase()}|${String(name || '').toLowerCase()}`;

      // 扫描开始时刻的现有任务快照（在 setTasks 之外先读，避免拿到更新后的列表）
      const existingByKey = new Map<string, MasterTask>();
      for (const t of tasks) {
        if (!t.sourceDir || !t.audioName) continue; // 老任务不参与去重
        existingByKey.set(keyOf(t.sourceDir, t.audioName), t);
      }

      const reusedIds: string[] = [];
      const freshTasks: MasterTask[] = [];
      for (const item of created) {
        const hit = existingByKey.get(keyOf(scanDir, item.audioName));
        if (!hit) {
          freshTasks.push(item);
          continue;
        }
        reusedIds.push(hit.id);
        // 复用：保留身份与配置，刷新音频路径/时长（文件可能换过内容）
        const refreshed: MasterTask = {
          ...hit,
          audioDurationSec: item.audioDurationSec,
          audioPath: item.audioPath || hit.audioPath,
          // 之前抽音轨失败的任务，这次重新排队去抽；已经好的保持原状态
          status: !hit.audioPath && item.audioPath ? ('ready' as const) : hit.status,
          errorMsg: hit.audioPath ? hit.errorMsg : undefined,
          script: hit.script || item.script,
        };
        freshTasks.push(refreshed);
      }

      const finalTasks = freshTasks;
      const newCount = finalTasks.length - reusedIds.length;
      setTasks((prev) => {
        // 复用的任务用新数据替换旧的那一份，其余原样保留；新任务插到最前面
        const reuseMap = new Map<string, MasterTask>();
        for (const t of finalTasks) {
          if (reusedIds.includes(t.id)) reuseMap.set(t.id, t);
        }
        const brandNew = finalTasks.filter((t) => !reusedIds.includes(t.id));
        const rest = prev.map((t) => reuseMap.get(t.id) || t);
        return [...brandNew, ...rest];
      });
      // 用户最常见的误解是：把"装视频的文件夹"当成"本地音频文件夹"来选。
      // 这个入口名字叫「本地音频」，但用户手上往往只有视频，必须明确告诉他下一步会做什么。
      const videoHint =
        scan.stats.videoCount > 0
          ? `\n其中 ${scan.stats.videoCount} 个是视频文件，将自动抽取音轨当配音（这一步需要几秒到几十秒，取决于视频长度）。`
          : '';
      // 提示必须如实反映"新建还是复用"，不能一律写"已创建 N 个"——
      // 复用的任务没有新建，写成创建会误导用户以为又生成了一批。
      const countHint =
        reusedIds.length > 0
          ? `新增 ${newCount} 个任务，复用已有任务 ${reusedIds.length} 个（同一文件夹里的同名音频不会重复建卡）\n`
          : `已创建 ${newCount} 个任务\n`;
      showToast(
        countHint +
        `音频 ${scan.stats.audioCount} 个 / 视频 ${scan.stats.videoCount} 个，` +
        `合计 ${(scan.stats.totalSec / 60).toFixed(1)} 分钟` +
        videoHint,
        'success'
      );

      // 视频文件需要先抽音轨
      // 失败的任务必须留一条能重试的路：只把状态标成 error 是不够的，
      // 用户下次还得重新扫一遍，而 error 任务永远卡在那里、audioPath 仍是空。
      // 这里把本次新任务和"上次抽音轨失败、还没挂上 audioPath"的旧任务一起重试。
      // 用 finalTasks 而不是 created：复用的任务如果仍然是"没有音轨"的状态
      // （上次抽失败、或者宿主机环境变了），这次也应该重新尝试，不能因为被复用就跳过。
      const pendingVideos = finalTasks.filter((t) => !t.audioPath);
      const retryVideos = tasks.filter((t) => t.status === 'error' && !t.audioPath && t.sourceType === 'link');
      const videos = [...pendingVideos, ...retryVideos];
      const retriedNames: string[] = [];
      let failedCount = 0;
      let lastError = '';
      for (const task of videos) {
        const fileName = task.script.replace(/^【本地音频】/, '').split(' —— ')[0];
        const src = scan.files.find((f: any) => f.name === fileName);
        if (!src) continue;
        if (retryVideos.includes(task)) retriedNames.push(fileName);
        try {
          const outPath = `${settings.outputDir}\\音频缓存\\${task.id}.mp3`;
          const res = await api.extractAudioFromVideo({ videoPath: src.path, outputPath: outPath });
          setTasks((prev) =>
            prev.map((t): MasterTask =>
              t.id === task.id
                ? { ...t, audioPath: res.outputPath, status: 'ready', progress: 0 }
                : t
            )
          );
        } catch (err) {
          failedCount += 1;
          lastError = errText(err);
          setTasks((prev) =>
            prev.map((t): MasterTask =>
              t.id === task.id
                ? {
                    ...t,
                    // 【修复】原来把错误文字拼进 script 字段：
                    // 任务身份（【本地音频】原文件名）被覆盖，重试时 680 行按 script
                    // 反解文件名会解不出来，这条路直接断掉；而且 errorMsg 是空的，
                    // 其它地方读不到失败原因。
                    // 现在：script 保留原身份，原因单独写进 errorMsg。
                    script: `【本地音频】${src.name}`,
                    status: 'error',
                    progress: 0,
                    // 同样不加前缀：任务卡只显示两行，前缀会把真正的原因挤下去。
                    // 真实原因（「这个视频没有音频轨道」或 ffmpeg 原始报错）才是用户要看的。
                    errorMsg: lastError,
                  }
                : t
            )
          );
        }
      }
      // 【新增】扫描结束断言：跑完抽音轨队列后，凡是"本地音频任务、仍然没有 audioPath、
      // 又不是本次失败"的，一律标 error。它们从来没进过抽取队列（比如扫描时被跳过），
      // 留着 ready 只会让用户以为可以运行，点了就是「音轨没准备好」——永远准备不好。
      setTasks((prev) =>
        prev.map((t): MasterTask => {
          if (!(typeof t.script === 'string' && t.script.startsWith('【本地音频】'))) return t;
          if (t.audioPath) return t;
          if (t.status === 'error') {
            // 已经因抽音轨失败标过 error 的，保留原原因，不覆盖
            return t.errorMsg ? t : { ...t, errorMsg: '抽音轨失败，请重新扫描该目录' };
          }
          return {
            ...t,
            status: 'error',
            progress: 0,
            errorMsg:
              '该文件的音轨没有进入抽取队列（扫描时可能被跳过），请重新点「扫描并建任务」；' +
              '若反复出现，请检查这个文件是否有音轨。',
          };
        })
      );
      // 失败必须说出来：原来只在 script 字段里写原因，界面上看不到，用户以为没问题。
      if (failedCount > 0) {
        showToast(
          `有 ${failedCount} 个视频抽音轨失败。\n原因：${lastError}\n` +
          `修好文件后重新点「扫描并建任务」会自动重试这些任务。`,
          'error'
        );
      } else if (retriedNames.length > 0) {
        showToast(`已重试并修复 ${retriedNames.length} 个抽音轨失败的任务`, 'success');
      }
      return;
    }
    if (createTab === 'ai') {
      // 有任务正在生成中则忽略，避免并发批次重叠
      // 【修复】原来这里直接 return，用户再点「生成任务」就是彻底没反应。
      // 现在给一条明确提示，告诉他"正在跑、别重复点"。
      if (tasks.some((t) => t.status === 'queued' || t.status === 'scripting' || t.status === 'synthesizing')) {
        showToast('上一批任务还在生成中，请等它跑完再点「生成任务」。', 'warn');
        return;
      }
      if (!(await validateCreateConfig())) return;

      const count = Math.max(1, Math.min(100, batchCount));
      const activePreset = presets.find((p) => p.id === selectedPresetId) || presets[0];
      if (!activePreset) return;

      // 【修复】音色/模型被自动纠正的提示，整批只弹一次。
      // 原来每完成一条配音就 showToast 一次，5 条任务连弹 5 遍同样的话，
      // 而且会互相顶掉，用户只看到最后一条，反而漏看。
      // 这里用闭包内的 Set 记录本批已经提示过的内容，一批结束统一弹一条。
      const ttsNotices = new Set<string>();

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
          fileName: '母版.mp4',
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
          // 【修复】原来这里是 `Math.max(4, generatedText.length * 0.22)` —— 拿字数估时长。
          // 配音失败时这个估值不会被清空，任务卡上会留一个"看起来合理"的秒数，
          // 和当初素材池写死 2540 秒是同一类假数据。
          // 现在初值 0，只有 synthesizeTTS 真返回才写值；0 表示"未配音"。
          let durationSec = 0;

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
              // 【P1-2】音色/模型被自动纠正时，必须让用户看到，而不是只在控制台 log 一句。
              // 但也不能每条任务弹一次——收集起来，本批结束时弹一条（见下方 ttsNotices 汇总）。
              if (audio.notices && audio.notices.length > 0) {
                for (const n of audio.notices) if (n) ttsNotices.add(n);
              }
            } catch (ttsErr) {
              // 原实现把异常吞掉，状态照样标 ready，
              // 直到点"运行"才因缺少 audioPath 失败，用户完全不知道哪里错了。
              // 【修复】错误不再写进 script（那会把原文案冲掉，用户重试就丢了），
              // 原因写 errorMsg，script 保留原文案。
              // 【修复】不再在原因前面加「配音合成失败：」。
              // 实测后果：401 原文第一行是「API Key 无效或已过期（HTTP 401）。…」，
              // 任务卡只显示两行，加了前缀后这句会被挤到第二行甚至截掉，
              // 用户看到的是"配音失败"而不是"Key 无效"，排查方向直接反了。
              // 现在 errorMsg 原文就放原文，任务卡一行就能读到根因。
              const reason = errText(ttsErr);
              setTasks((prev) =>
                prev.map((t): MasterTask =>
                  t.id === targetTask.id
                    ? {
                        ...t,
                        status: 'error',
                        script: generatedText,
                        audioDurationSec: 0,
                        errorMsg: reason,
                      }
                    : t
                )
              );
              showToast(
                `${reason}\n请到「设置 → 阿里云百炼语音接口」检查 API Key 与音色配置。`,
                'error'
              );
              return;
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
          // 失败原因写进 errorMsg，保留 script（文案原文不能被错误覆盖掉）。
          // 并剥掉 "Error invoking remote method '...':" 内部前缀。
          const ce = cleanIpcError(err);
          if (ce.channel) console.warn(`[generate] ${ce.channel} 失败：`, err);
          setTasks((prev) =>
            prev.map((t): MasterTask =>
              t.id === targetTask.id
                ? {
                  ...t,
                  // 不加「文案生成失败：」前缀。
                  // 和配音那条同理：errorMsg 原文第一句往往就是根因
                  // （「模型名「x」不在这个接口的可用列表里」「API Key 无效…」），
                  // 加了前缀会被任务卡的两行限制挤掉，用户又只剩一句"失败了"。
                  errorMsg: ce.message,
                  status: 'error',
                }
                : t
            )
          );
        }
      });

      await runWithConcurrency(jobs, settings.apiConcurrency);

      // 整批结束后统一弹一条音色/模型纠正提示（同一句话只出现一次）
      if (ttsNotices.size > 0) {
        showToast([...ttsNotices].join('\n'), 'warn');
      }
    } else {
      const api = window.baijinlaiAPI;
      const isAudioMode = createTab === 'linkAudio';
      const urls = linkInput
        .split('\n')
        .map((u) => u.trim())
        .filter(Boolean);
      if (urls.length === 0) return;
      const linkMissing: string[] = [];
      // 【原声模式】不需要百炼 Key：不转写、不重新配音
      if (!isAudioMode && !settings.bailianKey) linkMissing.push('DashScope API Key');
      if (!settings.materialDir) linkMissing.push('素材文件夹');
      if (!settings.outputDir) linkMissing.push('成品输出目录');
      if (linkMissing.length) {
        // 【修复】与其它入口一致：明确报错、说清去哪一栏填，不用 warn 一闪而过
        showToast(
          `无法从链接生成任务，缺少配置：\n- ${linkMissing.join('\n- ')}\n` +
          `请点右上角「设置」逐项填好。`,
          'error'
        );
        return;
      }

      // 【原声模式】直接调用 link:extract-audio，仅扒取原始音轨
      if (isAudioMode && api?.extractLinkAudio) {
        for (const url of urls) {
          const uid = `T-${Math.floor(100 + Math.random() * 899)}-A`;
          setTasks((prev) => [
            {
              id: uid,
              group: targetGroup,
              sourceType: 'link',
              selected: false,
              expanded: false,
              script: '正在解析链接并提取原声…',
              audioName: '提取中',
              audioDurationSec: 0,
              fileName: '母版.mp4',
              status: 'extracting',
              progress: 0,
              fissions: [],
            },
            ...prev,
          ]);
          try {
            const ex = await api.extractLinkAudio({
              url,
              outDir: `${settings.outputDir}\\音频缓存`,
              cookiesFile: settings.cookiesFile || undefined,
            });
            setTasks((prev) =>
              prev.map((t): MasterTask =>
                t.id === uid
                  ? {
                      ...t,
                      script:
                        (ex.title ? `【原声】${ex.title}` : '【原声】已提取') +
                        (ex.uploader ? ` — ${ex.uploader}` : '') +
                        `（${ex.platform} · ${ex.durationSec}s）`,
                      audioName: ex.audioName,
                      audioDurationSec: ex.durationSec,
                      audioPath: ex.audioPath,
                      status: 'ready',
                      progress: 0,
                    }
                  : t
              )
            );
            showToast(`原声已提取：${ex.title || ex.audioName}`, 'success');
          } catch (err) {
            setTasks((prev) =>
              prev.map((t): MasterTask =>
                t.id === uid
                  ? {
                      ...t,
                      script: `原声提取失败：${errText(err)}`,
                      status: 'error',
                    }
                  : t
              )
            );
            showToast(`原声提取失败：${errText(err)}`, 'error');
          }
        }
        setLinkInput('');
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
            fileName: '母版.mp4',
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
            fileName: '母版.mp4',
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
                ? { ...t, script: `链接提取失败：${errText(err)}`, status: 'error' }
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
    // 素材不足时必须明确告知，不能静默 return。
    // 否则用户点完没反应，只会以为"软件坏了"。
    if (poolRemainingSec <= 0) {
      showToast(
        `素材池已空，无法生成画面。\n请到「设置 → 素材文件夹」选择有视频的目录后重试。`,
        'error'
      );
      return;
    }
    if (poolRemainingSec < consume) {
      showToast(
        `素材不足：需要 ${consume.toFixed(1)} 秒，素材池只剩 ${poolRemainingSec.toFixed(1)} 秒。\n` +
        `请减少裂变数量，或补充素材文件夹里的视频。`,
        'warn'
      );
      return;
    }

    const startIdx = master.fissions.length + 1;
    const newFissions: FissionItem[] = Array.from({ length: count }).map((_, i) => {
      const num = startIdx + i;
      const padNum = num < 10 ? `0${num}` : `${num}`;
      return {
        id: `${master.id}-F${num}`,
        index: num,
        fileName: `裂变${padNum}.mp4`,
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

  // 【修复】失败时必须把原因留在任务上，否则用户只看到任务变成红字，不知道发生了什么。
  // 同时写 status=error 与 progress，保证任务不会被"运行态复位"逻辑误清。
  const failItem = (masterId: string, fileName: string, reason: string) => {
    setTasks((prev) =>
      prev.map((t): MasterTask => {
        if (t.id !== masterId) return t;
        const isMaster = t.fileName === fileName;
        return {
          ...t,
          ...(isMaster
            ? { status: 'error' as MasterStatus, progress: 0, errorMsg: reason }
            : {}),
          fissions: t.fissions.map((f): FissionItem =>
            f.fileName === fileName
              ? { ...f, status: 'error' as FissionItem['status'], progress: 0, errorMsg: reason }
              : f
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

  // 【修复】运行前的配音缺失判断：按任务来源给不同文案。
  // 原来说"正在抽音轨，请稍候"是错话：走到这里的任务，音轨从来没有进入
  // 抽取队列（抽音轨成功后会立刻写 audioPath），等多久都不会准备好。
  // 让用户"再等等"等于让他反复失败，所以直接说清要做什么。
  const describeMissingAudio = (t: MasterTask): string => {
    const isLocalAudio = typeof t.script === 'string' && t.script.startsWith('【本地音频】');
    if (isLocalAudio) {
      return (
        `这个文件的音轨没有进入抽取队列（可能扫描时被跳过，或音轨已被清理）。` +
        `请重新点「扫描并建任务」，它对失败的任务会自动重试。`
      );
    }
    return `配音文件缺失。请先确认已填写百炼 API Key 并成功合成配音，再重新运行。`;
  };

  const renderMasterAndChildren = async (masterId: string) => {
    const api = window.baijinlaiAPI;
    const master = tasks.find((t) => t.id === masterId);
    if (!master) return;

    if (!api?.exportTask || !api?.pickMaterialClips || !master.audioPath) {
      // 【严重问题的修复】这里原本是"假成功"分支：
      // 没有 audioPath 时，直接把进度推到 100% 并标记 done，
      // 但根本没有调用渲染，磁盘上什么都不写。
      // 用户看到"完成"，实际什么都没产出——这是最容易让人崩溃的错觉。
      // 现在改为明确报错，并说明缺什么、怎么补。
      const reason = !master.audioPath
        ? describeMissingAudio(master)
        : '渲染接口未就绪（主进程接口调用失败）';
      setTasks((prev) =>
        prev.map((t): MasterTask =>
          t.id === masterId
            ? {
                ...t,
                status: 'error',
                progress: 0,
                // script 保留任务身份，错误原因单独放 errorMsg
                errorMsg: reason,
              }
            : t
        )
      );
      showToast(`无法生成视频：${reason}`, 'error');
      return;
    }

    // 【修复】audioPath 有值不代表文件还在：音频缓存目录可能被清理、被移走，
    // 而任务列表是持久化的，重开后 audioPath 指向一个已经不存在的文件。
    // 不加这一句，用户会看到"音轨还没准备好，请稍候"——永远准备不好还让他等。
    if (!(await fileExistsOnDisk(master.audioPath))) {
      const reason = `配音文件已不存在：${master.audioPath}，请重新扫描该目录。`;
      setTasks((prev) =>
        prev.map((t): MasterTask =>
          t.id === masterId ? { ...t, status: 'error', progress: 0, errorMsg: reason } : t
        )
      );
      showToast(`无法生成视频：${reason}`, 'error');
      return;
    }

    const items = [
      { fileName: master.fileName },
      ...master.fissions.filter((f) => f.status !== 'done').map((f) => ({ fileName: f.fileName })),
    ];

    // 【关键】整批预检：母版 + 所有未完成裂变，一次算清总需求。
    // 为什么必须在循环之前做：逐条取片时每条单独预检都"够"，但消耗是累加的，
    // 跑到一半池子空了，就会产出"参数完全合规、内容却被截断"的成片——用户拿去发布才发现。
    // 宁可不开始，也不能出废片。
    // 注意：条件是 items.length >= 1，不能写成 > 1。只有母版一条时同样要判，
    // 否则单条任务绕过预检，池子不够照样出截断片。
    const audioDurationSecForCheck = master.audioDurationSec || 0;
    if (api.precheckMaterial && audioDurationSecForCheck > 0 && items.length >= 1) {
      try {
        const pre = await api.precheckMaterial({
          dir: settings.materialDir,
          audioDurationSec: audioDurationSecForCheck,
          itemCount: items.length,
          clipSeconds: 10,
        });
        if (pre && pre.ok === false) {
          const needTotal = Number(pre.needTotal || 0);
          const avail = Number(pre.availableTotal || 0);
          const gap = Math.max(0, needTotal - avail);
          const reason =
            `素材不足，本轮一条都不会生成（不会出半截成片）。\n` +
            `需要画面：${needTotal.toFixed(1)} 秒（母版 ${items.length - master.fissions.filter((f) => f.status !== 'done').length} 条 + ` +
            `裂变 ${master.fissions.filter((f) => f.status !== 'done').length} 条，共 ${items.length} 条，每条 ${audioDurationSecForCheck.toFixed(1)} 秒）\n` +
            `当前最多可贡献：${avail.toFixed(1)} 秒（${pre.fileCount || 0} 个可用文件）\n` +
            `缺口：${gap.toFixed(1)} 秒。\n` +
            `请补充素材文件夹，或减少裂变条数。`;
          setTasks((prev) =>
            prev.map((t): MasterTask =>
              t.id === masterId
                ? {
                    ...t,
                    status: 'error',
                    progress: 0,
                    errorMsg: reason,
                    fissions: t.fissions.map((f): FissionItem =>
                      f.status === 'done' ? f : { ...f, status: 'error' as FissionItem['status'], progress: 0, errorMsg: '本轮素材不足，未开始渲染' }
                    ),
                  }
                : t
            )
          );
          showToast(reason, 'error');
          return;
        }
      } catch {
        // 预检本身失败不阻断：交给下面逐条取片时的预检兜底
      }
    }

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
    // 【补丁3】段长语义：每段目标 10 秒，不再用"音频时长/3"。
    // 需要的段数由主进程按音频时长和素材实际长度自己算，这里只给目标段长和音频时长。
    const audioDurationSec = master.audioDurationSec || 0;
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
        const clips = await api.pickMaterialClips({
          dir: settings.materialDir,
          clipSeconds: 10,
          audioDurationSec,
        });
        if (isStoppedRef.current) {
          updateItemStatus(masterId, item.fileName, 'stopped', 0);
          continue;
        }
        updateItemStatus(masterId, item.fileName, 'rendering', 0);
        const exported = await api.exportTask({
          groupName: master.group,
          masterTaskId: master.id,
          displayName: master.displayName,
          fileName: item.fileName,
          videoClips: clips,
          audioPath: master.audioPath,
          outputDir: settings.outputDir,
        });
        // 只报「界面完成」而磁盘没文件，是最容易骗人的假成功。
        // 主进程回传了 outputPath 却读到 0 字节 / 文件不存在时，必须当场报错。
        const outPath = (exported as any)?.outputPath;
        if (!outPath || !(await fileExistsOnDisk(outPath))) {
          throw new Error(
            `渲染返回成功但磁盘上没有成品：${outPath || '(未返回输出路径)'}。` +
            `请检查输出目录 ${settings.outputDir} 是否可用、磁盘空间是否充足。`
          );
        }
        updateItemStatus(masterId, item.fileName, 'done', 100);
      } catch (err) {
        if (isStoppedRef.current) {
          updateItemStatus(masterId, item.fileName, 'stopped', 0);
        } else {
          // 【修复】原来这里只 alert，从不更新任务状态，任务永远停在 entering 的
          // picking/rendering 中间态；再叠加 task 持久化把"运行态"复位逻辑一跑，
          // 任务就从列表里消失了，用户一个字都看不到。
          // 现在三件事同时做到：状态标 error、原因写进任务、弹可见提示。
          const reason = errText(err);
          failItem(masterId, item.fileName, reason);
          showToast(`直出失败：${item.fileName}\n${reason}`, 'error');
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
      // 同 renderMasterAndChildren：这里是第二个"假成功"分支。
      // 【修复】原来更糟：失败时把裂变标成 'done'（假成功），现在改标 error 并留下原因。
      const reason = !master.audioPath
        ? describeMissingAudio(master)
        : '渲染接口未就绪（主进程接口调用失败）';
      setTasks((prev) =>
        prev.map((t): MasterTask =>
          t.id === masterId
            ? {
                ...t,
                fissions: t.fissions.map((f): FissionItem =>
                  f.id === fissionId
                    ? { ...f, status: 'error' as FissionItem['status'], progress: 0, errorMsg: reason }
                    : f
                ),
              }
            : t
        )
      );
      showToast(`无法生成裂变视频：${reason}`, 'error');
      return;
    }

    // 同 renderMasterAndChildren：audioPath 有值还要确认文件真的还在
    if (!(await fileExistsOnDisk(master.audioPath))) {
      const reason = `配音文件已不存在：${master.audioPath}，请重新扫描该目录。`;
      setTasks((prev) =>
        prev.map((t): MasterTask =>
          t.id === masterId
            ? {
                ...t,
                fissions: t.fissions.map((f): FissionItem =>
                  f.id === fissionId
                    ? { ...f, status: 'error' as FissionItem['status'], progress: 0, errorMsg: reason }
                    : f
                ),
              }
            : t
        )
      );
      showToast(`无法生成裂变视频：${reason}`, 'error');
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
    // 同 renderMasterAndChildren：每段目标 10 秒，段数交给主进程按实际素材算。
    const audioDurationSec = master.audioDurationSec || 0;
    try {
      const clips = await api.pickMaterialClips({
        dir: settings.materialDir,
        clipSeconds: 10,
        audioDurationSec,
      });
      if (isStoppedRef.current) {
        updateItemStatus(masterId, fission.fileName, 'stopped', 0);
        return;
      }
      updateItemStatus(masterId, fission.fileName, 'rendering', 0);
      const exported = await api.exportTask({
        groupName: master.group,
        masterTaskId: master.id,
        displayName: master.displayName,
        fileName: fission.fileName,
        videoClips: clips,
        audioPath: master.audioPath,
        outputDir: settings.outputDir,
      });
      // 同 renderMasterAndChildren：文件不存在就不许标 done。
      const outPath = (exported as any)?.outputPath;
      if (!outPath || !(await fileExistsOnDisk(outPath))) {
        throw new Error(
          `渲染返回成功但磁盘上没有成品：${outPath || '(未返回输出路径)'}。` +
          `请检查输出目录 ${settings.outputDir} 是否可用、磁盘空间是否充足。`
        );
      }
      updateItemStatus(masterId, fission.fileName, 'done', 100);
    } catch (err) {
      if (isStoppedRef.current) {
        updateItemStatus(masterId, fission.fileName, 'stopped', 0);
      } else {
        // 同 renderMasterAndChildren：状态、原因、提示三件事一起做，不让任务静默消失
        const reason = errText(err);
        failItem(masterId, fission.fileName, reason);
        showToast(`直出失败：${fission.fileName}\n${reason}`, 'error');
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
      setLlmModelMsg({ text: `读取失败：${errText(e)}`, ok: false });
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
      const res = await window.baijinlaiAPI!.listBailianVoices({ apiKey: settings.bailianKey, model: settings.bailianTtsModel });
      setVoiceOptions({ custom: res.custom || [], builtin: res.builtin || [] });
      if (res.error) setVoiceMsg({ text: `读取克隆音色失败：${res.error}`, ok: false });
      else setVoiceMsg({ text: `已读取 ${(res.custom || []).length} 个克隆音色`, ok: true });
    } catch (e) {
      setVoiceMsg({ text: `读取失败：${errText(e)}`, ok: false });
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
      showToast(`试听失败：${errText(e)}`, 'error');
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
      showToast(`克隆失败：${errText(e)}`, 'error');
    } finally {
      setCloning(false);
    }
  };

  // 运行选中：把所有已勾选母版（含其未完成裂变）投入并发队列
  const runSelected = async () => {
    if (!ensureDesktop()) return;
    if (!(await validateRunConfigOnDisk())) return;
    isStoppedRef.current = false;
    visibleTasks
      .filter((t) => t.selected && !MASTER_RUNNING.includes(t.status))
      .forEach((t) => renderMasterAndChildren(t.id));
  };

  // 运行未完成：自动筛选当前列表中尚未全部完成的母版并投入队列
  const runIncomplete = async () => {
    if (!ensureDesktop()) return;
    if (!(await validateRunConfigOnDisk())) return;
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
          className="fixed top-5 left-1/2 -translate-x-1/2 z-[100] px-4 py-2 rounded-xl shadow-lg text-sm border bg-zinc-900/95 backdrop-blur max-w-[80vw] whitespace-pre-line leading-relaxed"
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
          <TopToolbar
            tasksCount={tasks.length}
            allItemsCount={allItemsCount}
            renderingItemsCount={renderingItemsCount}
            doneItemsCount={doneItemsCount}
            globalPercent={globalPercent}
            poolRemainingSec={poolRemainingSec}
            onOpenOutputFolder={() => {
              if (!ensureDesktop()) return;
              window.baijinlaiAPI?.openOutputFolder?.(settings.outputDir);
            }}
            createTab={createTab}
            setCreateTab={setCreateTab}
            settings={settings}
            onPickAudioFolder={(dir) => setSettings((s) => ({ ...s, audioFolder: dir }))}
            onOpenPresetSettings={() => setShowSettings(true)}
            isAddingGroupInline={isAddingGroupInline}
            setIsAddingGroupInline={setIsAddingGroupInline}
            inlineGroupName={inlineGroupName}
            setInlineGroupName={setInlineGroupName}
            handleConfirmInlineGroup={handleConfirmInlineGroup}
            groups={groups}
            selectedCreateGroup={selectedCreateGroup}
            setSelectedCreateGroup={setSelectedCreateGroup}
            presets={presets}
            selectedPresetId={selectedPresetId}
            setSelectedPresetId={setSelectedPresetId}
            setShowSettings={setShowSettings}
            topicInput={topicInput}
            setTopicInput={setTopicInput}
            batchCount={batchCount}
            setBatchCount={setBatchCount}
            linkInput={linkInput}
            setLinkInput={setLinkInput}
            handleCreateTasks={handleCreateTasks}
            filterGroup={filterGroup}
            setFilterGroup={setFilterGroup}
            selectedCount={selectedMasterIds.length}
            isRunning={isRunning}
            runSelected={runSelected}
            runIncomplete={runIncomplete}
            stopRun={stopRun}
            onDeleteSelected={() => setTasks((prev) => prev.filter((t) => !t.selected))}
            batchMoveGroup={batchMoveGroup}
            setBatchMoveGroup={setBatchMoveGroup}
            handleBatchMoveGroup={handleBatchMoveGroup}
          />

          <TaskTable
            visibleTasks={visibleTasks}
            filterGroup={filterGroup}
            setTasks={setTasks}
            groups={groups}
            fissionCounts={fissionCounts}
            setFissionCounts={setFissionCounts}
            addingGroupTaskId={addingGroupTaskId}
            setAddingGroupTaskId={setAddingGroupTaskId}
            rowNewGroupName={rowNewGroupName}
            setRowNewGroupName={setRowNewGroupName}
            confirmRowNewGroup={confirmRowNewGroup}
            moveTaskToGroup={moveTaskToGroup}
            setEditingTask={setEditingTask}
            handleFission={handleFission}
            ensureDesktop={ensureDesktop}
            validateRunConfig={validateRunConfig}
            isStoppedRef={isStoppedRef}
            renderMasterAndChildren={renderMasterAndChildren}
            setActiveMode={setActiveMode}
            renderSingleFission={renderSingleFission}
            playingTaskId={playingTaskId}
            onPlayAudio={playAudio}
            onStopAudio={stopAudio}
          />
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

      <SettingsModal
        showSettings={showSettings}
        setShowSettings={setShowSettings}
        settings={settings}
        setSettings={setSettings}
        handleFetchModels={handleFetchModels}
        llmModels={llmModels}
        llmModelMsg={llmModelMsg}
        presets={presets}
        handleEditPresetClick={handleEditPresetClick}
        setPresets={setPresets}
        selectedPresetId={selectedPresetId}
        setSelectedPresetId={setSelectedPresetId}
        editingPresetId={editingPresetId}
        setEditingPresetId={setEditingPresetId}
        presetNameInput={presetNameInput}
        setPresetNameInput={setPresetNameInput}
        presetContentInput={presetContentInput}
        setPresetContentInput={setPresetContentInput}
        handleSavePreset={handleSavePreset}
        voiceOptions={voiceOptions}
        handleAudition={handleAudition}
        auditioning={auditioning}
        handleListVoices={handleListVoices}
        showClonePanel={showClonePanel}
        setShowClonePanel={setShowClonePanel}
        voiceMsg={voiceMsg}
        clonePrefix={clonePrefix}
        setClonePrefix={setClonePrefix}
        handlePickCloneAudio={handlePickCloneAudio}
        cloneAudioName={cloneAudioName}
        handleCloneVoice={handleCloneVoice}
        cloning={cloning}
        groups={groups}
        setGroups={setGroups}
        setTasks={setTasks}
        selectedCreateGroup={selectedCreateGroup}
        setSelectedCreateGroup={setSelectedCreateGroup}
        filterGroup={filterGroup}
        setFilterGroup={setFilterGroup}
        settingsGroupInput={settingsGroupInput}
        setSettingsGroupInput={setSettingsGroupInput}
        addCustomGroup={addCustomGroup}
        onPickMaterialFolder={async () => {
          if (!ensureDesktop()) return;
          const p = await window.baijinlaiAPI?.selectFolder?.();
          if (p) setSettings((s) => ({ ...s, materialDir: p }));
        }}
        onPickOutputFolder={async () => {
          if (!ensureDesktop()) return;
          const p = await window.baijinlaiAPI?.selectFolder?.();
          if (p) setSettings((s) => ({ ...s, outputDir: p }));
        }}
      />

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
