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
  status: 'queued' | 'ready' | 'picking' | 'rendering' | 'done' | 'stopped';
  progress: number;
}

export type MasterStatus =
  | 'queued' | 'extracting' | 'scripting' | 'synthesizing'
  | 'ready' | 'picking' | 'rendering' | 'done' | 'error' | 'stopped';

export interface MasterTask {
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
