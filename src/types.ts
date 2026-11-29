export interface PromptPreset {
  id: string;
  name: string;
  content: string;
}

export interface FissionItem {
  id: string;
  index: number;
  fileName: string;
  selected: boolean;
  status: 'queued' | 'ready' | 'picking' | 'rendering' | 'done' | 'stopped' | 'error';
  progress: number;
  // 失败原因：界面要能直接告诉用户为什么没出片，而不是任务悄无声息
  errorMsg?: string;
}

export type MasterStatus =
  | 'queued' | 'extracting' | 'scripting' | 'synthesizing'
  | 'ready' | 'picking' | 'rendering' | 'done' | 'error' | 'stopped';

export interface MasterTask {
  id: string;
  // 界面显示名：「序号_清洗后的文件名」，只用于看，允许跨批次重复
  displayName?: string;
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
  // 失败原因（素材不足、渲染失败等）：持久化和界面都要能看到
  errorMsg?: string;
  // 【新增】本地音频任务的来源文件夹。
  // 用途：重复扫描时按「sourceDir + audioName」判断是否为同一个任务，避免重复建卡。
  // 老任务没有这个字段（undefined），按"不参与去重"处理，不会被误匹配。
  sourceDir?: string;
}

export type StageName = '文案' | '音频' | '画面' | '视频';
export type StageState = 'pending' | 'active' | 'done' | 'error';
export interface ProgressUI {
  stages: { name: StageName; state: StageState }[];
  text: string;
}

export interface AppSettings {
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
  // 网络代理：system=跟随系统 / manual=手动填写 / off=直连
  proxyMode: 'system' | 'manual' | 'off';
  proxyUrl: string;
  // cookies.txt 路径（抖音等需要登录态的站点）
  cookiesFile: string;
  // 本地音频文件夹（每个音频生成一个任务）
  audioFolder: string;
}

export type MsgState = { text: string; ok: boolean } | null;

export interface VoiceOptions {
  custom: { id: string; model?: string; status?: string }[];
  builtin: { id: string; name: string }[];
}

export interface ToastMsg {
  msg: string;
  type: 'info' | 'warn' | 'error' | 'success';
  id: number;
}
