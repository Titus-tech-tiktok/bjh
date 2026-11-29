import React from 'react';
import {
  ChevronDown, ChevronRight, Edit3, Volume2, Copy, Zap, CornerDownRight, Trash2, Square,
} from 'lucide-react';
import { MasterTask, FissionItem, StageName, StageState, ProgressUI } from '../types';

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

export interface TaskTableProps {
  visibleTasks: MasterTask[];
  filterGroup: string;
  setTasks: React.Dispatch<React.SetStateAction<MasterTask[]>>;
  groups: string[];
  fissionCounts: Record<string, number>;
  setFissionCounts: React.Dispatch<React.SetStateAction<Record<string, number>>>;
  addingGroupTaskId: string | null;
  setAddingGroupTaskId: React.Dispatch<React.SetStateAction<string | null>>;
  rowNewGroupName: string;
  setRowNewGroupName: React.Dispatch<React.SetStateAction<string>>;
  confirmRowNewGroup: (taskId: string) => void;
  moveTaskToGroup: (taskId: string, newGroup: string) => void;
  setEditingTask: (task: MasterTask | null) => void;
  handleFission: (master: MasterTask) => void;
  ensureDesktop: () => boolean;
  validateRunConfig: () => boolean;
  isStoppedRef: React.MutableRefObject<boolean>;
  renderMasterAndChildren: (masterId: string) => void;
  setActiveMode: (mode: 'batch' | 'editor') => void;
  renderSingleFission: (masterId: string, fissionId: string) => void;
  // 音频试听
  playingTaskId: string | null;
  onPlayAudio: (taskId: string, audioPath: string) => void;
  onStopAudio: () => void;
}

export default function TaskTable(props: TaskTableProps) {
  const {
    visibleTasks, filterGroup, setTasks, groups, fissionCounts, setFissionCounts,
    addingGroupTaskId, setAddingGroupTaskId, rowNewGroupName, setRowNewGroupName,
    confirmRowNewGroup, moveTaskToGroup, setEditingTask, handleFission,
    ensureDesktop, validateRunConfig, isStoppedRef, renderMasterAndChildren,
    setActiveMode, renderSingleFission,
    playingTaskId, onPlayAudio, onStopAudio,
  } = props;

  return (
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
              <th className="w-48 py-3 px-3">音频</th>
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
                        <span className="font-mono font-bold text-amber-400 truncate">{task.displayName || task.id}</span>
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
                        {(() => {
                          // 本地音频模式没有文案：script 里存的是「【本地音频】文件名」这种占位，
                          // 直接展示会让人误以为是文案。这里识别出来，改显示明确提示。
                          const isLocalAudioPlaceholder =
                            typeof task.script === 'string' &&
                            task.script.startsWith('【本地音频】');
                          const isEmpty = !task.script || !task.script.trim();
                          if (isEmpty || isLocalAudioPlaceholder) {
                            return (
                              <span className="text-zinc-500 italic">
                                无文案（本地音频模式，直接用原声出片）
                              </span>
                            );
                          }
                          return task.script;
                        })()}
                        {!(typeof task.script === 'string' && task.script.startsWith('【本地音频】')) && (
                          <Edit3 className="w-3 h-3 text-amber-400 opacity-0 group-hover:opacity-100 absolute right-1.5 bottom-1.5" />
                        )}
                      </div>
                    </td>

                    {/* 语音信息（带试听） */}
                    <td className="py-3 px-3">
                      <div className="flex items-center gap-2">
                        {(() => {
                          const hasAudio = !!task.audioPath;
                          const playing = playingTaskId === task.id;
                          return (
                            <button
                              disabled={!hasAudio}
                              title={hasAudio ? (playing ? '点击停止' : '点击试听') : '音频文件尚未生成，无法试听'}
                              onClick={() => {
                                if (!hasAudio) return;
                                if (playing) {
                                  onStopAudio();
                                } else {
                                  onPlayAudio(task.id, task.audioPath!);
                                }
                              }}
                              className={`w-6 h-6 rounded-full flex items-center justify-center shrink-0 ${
                                !hasAudio
                                  ? 'bg-zinc-900 text-zinc-600 cursor-not-allowed'
                                  : playing
                                  ? 'bg-red-500/20 text-red-400 hover:bg-red-500/30 cursor-pointer'
                                  : 'bg-amber-500/15 text-amber-400 hover:bg-amber-500/25 cursor-pointer'
                              }`}
                            >
                              {playing ? <Square className="w-3 h-3 fill-current" /> : <Volume2 className="w-3 h-3" />}
                            </button>
                          );
                        })()}
                        <div className="truncate">
                          <div className="text-zinc-200 truncate">{task.audioName}</div>
                          <div className="text-[11px] font-mono text-emerald-400">
                            {/* 【修复】原来只有"有秒数"和"等待文案"两种。
                                配音失败时 durationSec=0，却显示"等待文案"——文案早就有了，
                                这是误导。现在按情况区分：配音失败 / 还没生成 / 真实秒数。 */}
                            {task.audioDurationSec > 0
                              ? `${task.audioDurationSec}s`
                              : task.errorMsg
                                ? '未配音（失败）'
                                : task.script && !task.script.startsWith('排队等待')
                                  ? '未配音'
                                  : '等待文案'}
                          </div>
                          {/* 【修复】原来这里只显示一句固定的
                              「配音未生成或失败，请点该行「重新生成」/ 重新运行」，
                              完全不读 errorMsg。
                              实测后果：API Key 无效时，接口明明返回了
                              「API Key 无效或已过期（HTTP 401）… 服务商原文：…」，
                              界面上却只说"配音失败"，把用户引向完全错误的方向。
                              现在优先显示 errorMsg 原文，固定文案只在没有 errorMsg 时兜底。 */}
                          {task.audioDurationSec <= 0 && task.errorMsg && (
                            <div
                              className="text-[10px] text-rose-400 mt-0.5 leading-tight line-clamp-2 whitespace-pre-wrap"
                              title={task.errorMsg}
                            >
                              {task.errorMsg.trim() || '配音未生成或失败，请点该行「重新生成」/ 重新运行'}
                            </div>
                          )}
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
                        {(() => {
                          // 运行中状态：从点下到结束之间，按钮必须是禁用态，
                          // 否则用户会反复点击，重复触发渲染，互相抢素材和 FFmpeg 进程，
                          // 结果就是"点了很多次一条都出不来"。
                          const busy =
                            task.status === 'queued' ||
                            task.status === 'picking' ||
                            task.status === 'rendering' ||
                            task.status === 'scripting' ||
                            task.status === 'synthesizing' ||
                            task.status === 'extracting';
                          const label = busy
                            ? task.status === 'picking'
                              ? '取画面中…'
                              : task.status === 'rendering'
                              ? '渲染中…'
                              : '处理中…'
                            : task.status === 'done'
                            ? '重新运行'
                            : '运行';
                          return (
                            <button
                              disabled={busy}
                              onClick={() => {
                                if (busy) return;
                                if (!ensureDesktop() || !validateRunConfig()) return;
                                isStoppedRef.current = false;
                                renderMasterAndChildren(task.id);
                              }}
                              className={`px-2.5 py-1.5 rounded-lg flex items-center gap-1 ${
                                busy
                                  ? 'bg-zinc-900 text-zinc-500 cursor-not-allowed'
                                  : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 cursor-pointer'
                              }`}
                              title={busy ? '任务正在运行中，请等待完成或点右上角停止' : ''}
                            >
                              <Zap className={`w-3 h-3 ${busy ? 'text-zinc-600' : 'text-amber-400'}`} />
                              {label}
                            </button>
                          );
                        })()}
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
                          归属目录：{task.group}/{task.displayName || task.id}/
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
  );
}
