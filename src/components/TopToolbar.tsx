import { FolderOpen, Link2, Check, X, Plus, Settings, PlusCircle, Play, Square, Trash2, AudioLines } from 'lucide-react';
import { PromptPreset } from '../types';

function formatSec(sec: number): string {
  if (!Number.isFinite(sec)) return '...';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h > 0 ? `${h}时${m}分` : `${m}分${s}秒`;
}

export interface TopToolbarProps {
  tasksCount: number;
  allItemsCount: number;
  renderingItemsCount: number;
  doneItemsCount: number;
  globalPercent: number;
  poolRemainingSec: number;
  onOpenOutputFolder: () => void;
  createTab: 'ai' | 'link' | 'linkAudio' | 'localAudio';
  settings: { audioFolder?: string };
  onPickAudioFolder: (dir: string) => void;
  onOpenPresetSettings: () => void;
  setCreateTab: (tab: 'ai' | 'link' | 'linkAudio' | 'localAudio') => void;
  isAddingGroupInline: boolean;
  setIsAddingGroupInline: (v: boolean) => void;
  inlineGroupName: string;
  setInlineGroupName: (v: string) => void;
  handleConfirmInlineGroup: () => void;
  groups: string[];
  selectedCreateGroup: string;
  setSelectedCreateGroup: (v: string) => void;
  presets: PromptPreset[];
  selectedPresetId: string;
  setSelectedPresetId: (v: string) => void;
  setShowSettings: (v: boolean) => void;
  topicInput: string;
  setTopicInput: (v: string) => void;
  batchCount: number;
  setBatchCount: (v: number) => void;
  linkInput: string;
  setLinkInput: (v: string) => void;
  handleCreateTasks: () => void;
  filterGroup: string;
  setFilterGroup: (v: string) => void;
  selectedCount: number;
  isRunning: boolean;
  runSelected: () => void;
  runIncomplete: () => void;
  stopRun: () => void;
  onDeleteSelected: () => void;
  batchMoveGroup: string;
  setBatchMoveGroup: (v: string) => void;
  handleBatchMoveGroup: (g: string) => void;
}

export default function TopToolbar(props: TopToolbarProps) {
  const {
    tasksCount, allItemsCount, renderingItemsCount, doneItemsCount, globalPercent,
    poolRemainingSec, onOpenOutputFolder, createTab, setCreateTab,
  settings, onPickAudioFolder, onOpenPresetSettings,
    isAddingGroupInline, setIsAddingGroupInline, inlineGroupName, setInlineGroupName,
    handleConfirmInlineGroup, groups, selectedCreateGroup, setSelectedCreateGroup,
    presets, selectedPresetId, setSelectedPresetId, setShowSettings,
    topicInput, setTopicInput, batchCount, setBatchCount, linkInput, setLinkInput,
    handleCreateTasks, filterGroup, setFilterGroup, selectedCount, isRunning,
    runSelected, runIncomplete, stopRun, onDeleteSelected,
    batchMoveGroup, setBatchMoveGroup, handleBatchMoveGroup,
  } = props;

  return (
    <>
      {/* 全局状态进度看板 */}
      <div className="bg-[#11151E] border-b border-zinc-800/80 px-6 py-2.5 flex flex-col gap-2 shrink-0">
        <div className="flex items-center justify-between text-xs">
          <div className="flex items-center gap-6">
            <span className="text-zinc-400">
              母版任务：<strong className="text-zinc-100 font-mono">{tasksCount}</strong>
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
              onClick={onOpenOutputFolder}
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
      <div className="px-6 py-3 bg-[#0D1017] border-b border-zinc-800/80 flex flex-col gap-2.5 shrink-0">
        {/* ===== 第一排：模式切换 ===== */}
        <div className="flex items-center gap-2">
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
            <button
              onClick={() => setCreateTab('linkAudio')}
              className={`px-3 py-1.5 rounded-lg flex items-center gap-1 cursor-pointer transition-all ${
                createTab === 'linkAudio'
                  ? 'bg-zinc-800 text-emerald-400 font-medium'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
              title="直接使用链接视频的原声，不转写也不重新配音，只消耗画面素材"
            >
              <AudioLines className="w-3.5 h-3.5" /> 链接原声
            </button>
            <button
              onClick={() => setCreateTab('localAudio')}
              className={`px-3 py-1.5 rounded-lg flex items-center gap-1 cursor-pointer transition-all ${
                createTab === 'localAudio'
                  ? 'bg-zinc-800 text-sky-400 font-medium'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
              title="扫描本地文件夹，每个音频/视频文件生成一个任务"
            >
              <FolderOpen className="w-3.5 h-3.5" /> 本地音频
            </button>
          </div>

          {/* 第一排右侧：当前分组筛选 */}
          <div className="flex items-center gap-2 ml-auto">
            <span className="text-[11px] text-zinc-500 whitespace-nowrap">筛选</span>
            <select
              value={filterGroup}
              onChange={(e) => setFilterGroup(e.target.value)}
              className="bg-zinc-900 border border-zinc-800 rounded-xl px-2.5 py-1.5 text-xs text-zinc-300 outline-none cursor-pointer"
            >
              <option value="ALL">全部分组</option>
              {groups.map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* ===== 第二排：参数与操作 ===== */}
        <div className="flex items-center gap-2 flex-wrap">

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
              {/* 预设提示词选择器：有预设直接展示，没有则提示去设置 */}
              {presets.length > 0 ? (
                <select
                  value={selectedPresetId}
                  onChange={(e) => setSelectedPresetId(e.target.value)}
                  title={presets.find((p) => p.id === selectedPresetId)?.content || ''}
                  className="shrink-0 bg-zinc-900 border border-zinc-700/80 rounded-xl pl-2.5 pr-7 py-2 text-xs text-amber-300 font-medium outline-none cursor-pointer max-w-[180px]"
                >
                  {presets.map((p) => (
                    <option key={p.id} value={p.id} className="bg-zinc-900 text-zinc-100">
                      {p.name}
                    </option>
                  ))}
                </select>
              ) : (
                <button
                  onClick={() => onOpenPresetSettings()}
                  className="shrink-0 px-3 py-2 rounded-xl bg-zinc-900 border border-amber-600/50 text-amber-400 hover:bg-zinc-800 text-xs cursor-pointer whitespace-nowrap"
                  title="还没有预设提示词，点这里去设置里添加"
                >
                  未设置提示词，点此去设置
                </button>
              )}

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
          ) : createTab === 'localAudio' ? (
            <div className="flex-1 max-w-lg flex items-center gap-2">
              <input
                readOnly
                value={settings.audioFolder || ''}
                placeholder="尚未选择音频文件夹..."
                className="flex-1 bg-zinc-900 border border-zinc-700/80 rounded-xl px-3 py-2 text-xs text-zinc-300 outline-none"
              />
              <button
                onClick={async () => {
                  const api = (window as any).baijinlaiAPI;
                  const dir = await api?.selectAudioFolder?.();
                  if (dir) onPickAudioFolder(dir);
                }}
                className="px-3 py-2 rounded-xl bg-sky-700 hover:bg-sky-600 text-white text-xs cursor-pointer whitespace-nowrap flex items-center gap-1"
              >
                <FolderOpen className="w-3.5 h-3.5" /> 选择文件夹
              </button>
            </div>
          ) : (
            <textarea
              rows={1}
              value={linkInput}
              onChange={(e) => setLinkInput(e.target.value)}
              placeholder={
                createTab === 'linkAudio'
                  ? '粘贴抖音/B站/小红书等分享链接，直接取其原声配画面...'
                  : '粘贴视频链接，多条请换行...'
              }
              className="flex-1 max-w-lg bg-zinc-900 border border-zinc-700/80 focus:border-amber-500 rounded-xl px-3.5 py-2 text-xs text-zinc-100 outline-none resize-none"
            />
          )}

          <button
            onClick={handleCreateTasks}
            className="px-4 py-2 rounded-xl bg-gradient-to-r from-amber-400 to-amber-600 hover:from-amber-300 hover:to-amber-500 text-zinc-950 font-semibold text-xs flex items-center gap-1.5 cursor-pointer shrink-0"
          >
            <PlusCircle className="w-3.5 h-3.5" />
            {createTab === 'ai'
              ? '生成任务'
              : createTab === 'linkAudio'
              ? '原声配画面'
              : createTab === 'localAudio'
              ? '扫描并建任务'
              : '提取并生成'}
          </button>


          <button
            disabled={selectedCount === 0 || isRunning}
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
            disabled={selectedCount === 0}
            onClick={onDeleteSelected}
            className="px-3 py-2 rounded-xl bg-zinc-900 hover:bg-red-950/50 border border-zinc-800 disabled:opacity-40 text-xs text-zinc-400 hover:text-red-400 flex items-center gap-1.5 cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" /> 删除
          </button>
          <select
            value={batchMoveGroup}
            disabled={selectedCount === 0}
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
    </>
  );
}
