/**
 * client/src/components/studio/canvas/ShotSideDrawerPanel.tsx
 * 剧本片段外层侧边抽屉面板 (Flat Inspector & Generation Drawer)
 *
 * 布局规范：
 * 1. 上方固定关键区：视频播映窗、候选版本切换、连续性模式、AI 推演与一键渲染视频；
 * 2. 下方标签切换区：「片段剧本」与「视频提示词」同层切换，无需进入二级子界面。
 */

import React, { useState, useEffect, useMemo } from 'react';
import type { CanvasShotNode, ProjectData, TaskRecord } from '../../../types/index.js';
import type { MediaLightboxItem } from '../stages/visual/MediaLightboxModal.js';
import { ShotScriptCard } from './ShotScriptCard.js';
import { TiptapMentionEditor } from './TiptapMentionEditor.js';
import { toMentionText, toStorageText } from './EntityMentionText.js';
import { captureShotContinuityFrame, updateShotPrompt } from '../../../lib/api.js';
import {
  ContinuityFramePickerModal,
  type ContinuityVideoSource,
} from './ContinuityFramePickerModal.js';

interface ShotSideDrawerPanelProps {
  node: CanvasShotNode;
  allNodes: CanvasShotNode[];
  projectId: string;
  clipId: string;
  projectData?: ProjectData | null;
  tasks: TaskRecord[];
  isBusy?: boolean;
  onClose: () => void;
  onRefreshProject?: () => void;
  onNodeUpdate: (updatedNode: CanvasShotNode) => void;
  onRenderVideo: (node: CanvasShotNode, customPrompt?: string) => Promise<void>;
  onExtractMotionPrompt: (shotId: string, targetClipId?: string) => Promise<void>;
  onSelectCandidate: (nodeId: string, taskId: string) => Promise<void>;
  onToggleContinuity: (node: CanvasShotNode) => Promise<void>;
  onEnlargeMedia?: (item: MediaLightboxItem & { gallery?: MediaLightboxItem[] }) => void;
}

export const ShotSideDrawerPanel: React.FC<ShotSideDrawerPanelProps> = ({
  node,
  allNodes,
  projectId,
  clipId,
  projectData,
  tasks,
  isBusy,
  onClose,
  onRefreshProject,
  onNodeUpdate,
  onRenderVideo,
  onExtractMotionPrompt,
  onSelectCandidate,
  onToggleContinuity,
  onEnlargeMedia,
}) => {
  const [activeTab, setActiveTab] = useState<'script' | 'prompt'>('script');
  const [customPrompt, setCustomPrompt] = useState('');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [isSavingPrompt, setIsSavingPrompt] = useState(false);
  const [savePromptSuccess, setSavePromptSuccess] = useState(false);
  const [savePromptError, setSavePromptError] = useState<string | null>(null);

  const lookdevEntities = useMemo(() => {
    return (
      projectData?.artifacts?.lookdev_entities ||
      (projectData as any)?.lookdev_entities ||
      projectData?.entities ||
      null
    );
  }, [projectData]);

  // 同步当前选中节点的数据（自动把实体全名转换为 @提及 微胶囊）
  useEffect(() => {
    setCustomPrompt(
      toMentionText((node.videoPrompt || '').replace(/[@＠]{2,}/g, '@'), lookdevEntities)
    );
    setSelectedTaskId(node.activeTaskId || node.candidateTaskIds?.[0] || null);
    setSavePromptError(null);
  }, [node.id, node.videoPrompt, node.activeTaskId, node.candidateTaskIds, lookdevEntities]);

  // 存储形态统一为 {实体名}：旧数据（纯全名）经 toMentionText → toStorageText 规约后再比较，打字/还原判定与服务端一致
  const normalizedOriginalPrompt = toStorageText(
    toMentionText((node.videoPrompt || '').replace(/[@＠]{2,}/g, '@'), lookdevEntities),
    lookdevEntities
  ).trim();
  const normalizedCurrentPrompt = toStorageText(customPrompt, lookdevEntities).trim();
  const isPromptModified = normalizedCurrentPrompt !== normalizedOriginalPrompt;

  const handleSavePrompt = async () => {
    const sid = node.shotId || node.id;
    if (!projectId || !sid) return;
    setIsSavingPrompt(true);
    setSavePromptError(null);
    try {
      await updateShotPrompt(projectId, sid, 'video', normalizedCurrentPrompt);
      onNodeUpdate({
        ...node,
        videoPrompt: normalizedCurrentPrompt,
      });
      onRefreshProject?.();
      setSavePromptSuccess(true);
      setTimeout(() => setSavePromptSuccess(false), 2000);
    } catch (err: any) {
      setSavePromptError(err?.message || '保存视频提示词失败');
    } finally {
      setIsSavingPrompt(false);
    }
  };

  const candidates = node.candidateTaskIds || [];
  const selectedTask = useMemo(
    () => tasks.find((t) => t.taskId === selectedTaskId),
    [tasks, selectedTaskId]
  );

  const currentVideoUrl =
    selectedTask?.output?.mediaUrl ||
    selectedTask?.output?.videoUrl ||
    node.videoUrl;

  const isExtractingPrompt = tasks.some(
    (t) =>
      (t.status === 'running' || t.status === 'pending') &&
      t.toolName === 'film.shot_motion_prompt' &&
      t.input?.shotId === node.shotId
  );

  const isRenderingVideo = tasks.some(
    (t) =>
      (t.status === 'running' || t.status === 'pending') &&
      t.toolName === 'film.shot_video' &&
      t.input?.shotId === node.shotId
  );

  const continuityMode = (node.continuityMode || 'auto') as 'auto' | 'linked' | 'detached';
  const continuityLabel =
    continuityMode === 'linked'
      ? '🔗 继承尾帧'
      : continuityMode === 'detached'
      ? '✂️ 独立机位'
      : '🤖 智能连续';

  // 与服务端 compileRef2VVideoPrompt 完全对齐：实时展示本镜渲染实际使用的环境/接戏参考图
  const continuityRefPreview = useMemo(() => {
    const targetClipId = node.clipId || clipId;
    const targetShotId = node.shotId || node.id;
    const boards: any[] = Array.isArray(projectData?.storyboards) ? projectData.storyboards : [];
    const board = boards.find((b) => b?.clipId === targetClipId || b?.sourceNodeId === targetClipId);
    const shots: any[] = Array.isArray(board?.shots) ? board.shots : [];
    const currIdx = shots.findIndex((s) => (s?.shotId || s?.id) === targetShotId);
    const currShot = currIdx >= 0 ? shots[currIdx] : null;
    const currLocId = currShot?.locationId || node.location;

    const locations: any[] = Array.isArray(lookdevEntities?.locations) ? lookdevEntities.locations : [];
    const matchedLoc = locations.find(
      (l) =>
        (currShot?.locationId && (l.locationId === currShot.locationId || l.id === currShot.locationId)) ||
        (currShot?.location && l.name === currShot.location) ||
        (node.location && l.name === node.location)
    );
    const locFallback = {
      kind: 'location' as const,
      imageUrl: (matchedLoc?.imageUrl || matchedLoc?.referenceImageUrl || '') as string,
      label: matchedLoc?.name ? `场景母本 · ${matchedLoc.name}` : '场景母本图',
    };

    if (continuityMode === 'detached') {
      return { ...locFallback, note: '独立机位 · 不承接前序尾帧' };
    }
    if (currShot?.customContinuityFrameUrl) {
      return {
        kind: 'custom' as const,
        imageUrl: String(currShot.customContinuityFrameUrl),
        label: '手动选定接戏帧',
        note: '创作者指定 · 替代空场景母本',
      };
    }
    if (currIdx <= 0) {
      return { ...locFallback, note: '分幕首镜 · 使用场景母本' };
    }

    const isTightOrOtsFrame = (promptText?: string): boolean => {
      const prevPrompt = String(promptText || '');
      const lastCamSegment = prevPrompt.split(/\[机位[^\]]*\]/).pop() || '';
      const lastCamHeader = (prevPrompt.match(/\[机位[^\]]*\]/g) || []).pop() || '';
      return /(?:大特写|微距|特写|近景|中近景|过肩|推近.{0,8}(?:面部|人脸|脸部|眼睛)|\bCU\b|\bECU\b|\bMCU\b|\bOTS\b)/i.test(
        `${lastCamHeader} ${lastCamSegment.slice(0, 40)}`
      );
    };

    if (continuityMode === 'linked') {
      const immediate = shots[currIdx - 1];
      const isSameScene = !currLocId || !immediate?.locationId || currLocId === immediate.locationId;
      const linkedFrame = immediate?.videoWideFrameUrl || immediate?.videoLastFrameUrl;
      if (linkedFrame && isSameScene) {
        return {
          kind: 'prev_frame' as const,
          imageUrl: String(linkedFrame),
          label: `承接 片段 ${String(currIdx).padStart(2, '0')}（${immediate.shotId}）${
            immediate.videoWideFrameUrl ? '定格/全景帧' : '尾帧'
          }`,
          note: '强连续起幅 · 替代空场景母本',
        };
      }
      return { ...locFallback, note: '前序暂无同场景尾帧 · 回落场景母本' };
    }

    for (let i = currIdx - 1; i >= 0; i--) {
      const cand = shots[i];
      const isSameScene = !currLocId || !cand?.locationId || currLocId === cand.locationId;
      if (!isSameScene) break;
      if (cand?.videoWideFrameUrl) {
        return {
          kind: 'prev_frame' as const,
          imageUrl: String(cand.videoWideFrameUrl),
          label: `承接 片段 ${String(i + 1).padStart(2, '0')}（${cand.shotId}）全景/定格帧`,
          note: '同场景空间接戏帧 · 替代空场景母本',
        };
      }
      if (!cand?.videoLastFrameUrl) continue;
      if (isTightOrOtsFrame(cand.videoPrompt)) continue;
      return {
        kind: 'prev_frame' as const,
        imageUrl: String(cand.videoLastFrameUrl),
        label: `承接 片段 ${String(i + 1).padStart(2, '0')}（${cand.shotId}）尾帧`,
        note: i < currIdx - 1 ? '已跳过特写/近景尾帧 · 替代空场景母本' : '同场景空间参考 · 替代空场景母本',
      };
    }

    return { ...locFallback, note: '前序均为特写/近景或无尾帧 · 使用场景母本' };
  }, [node.clipId, node.shotId, node.id, node.location, clipId, projectData, lookdevEntities, continuityMode]);

  // 上游可用视频源：优先直接展示「整幕成片」；仅当尚未合片（如只有 1 个上游片段）时直接播放该上游片段
  const upstreamVideoSources = useMemo<ContinuityVideoSource[]>(() => {
    const targetClipId = node.clipId || clipId;
    const targetShotId = node.shotId || node.id;
    const boards: any[] = Array.isArray(projectData?.storyboards) ? projectData.storyboards : [];
    const board = boards.find((b) => b?.clipId === targetClipId || b?.sourceNodeId === targetClipId);
    const shots: any[] = Array.isArray(board?.shots) ? board.shots : [];
    const currIdx = shots.findIndex((s) => (s?.shotId || s?.id) === targetShotId);
    const prevList = currIdx > 0 ? shots.slice(0, currIdx) : [];

    const renderedPrev = prevList.filter((s) => Boolean(s?.videoUrl));
    if (board?.mergedVideoUrl && renderedPrev.length > 0) {
      return [
        {
          id: 'merged',
          label: '整幕成片',
          videoUrl: String(board.mergedVideoUrl),
          isMerged: true,
        },
      ];
    }
    return prevList
      .map((s, idx) =>
        s?.videoUrl
          ? {
              id: String(s.shotId || s.id || idx),
              label: `片段 ${String(idx + 1).padStart(2, '0')}`,
              videoUrl: String(s.videoUrl),
            }
          : null
      )
      .filter((item): item is ContinuityVideoSource => Boolean(item));
  }, [node.clipId, node.shotId, node.id, clipId, projectData]);

  const [isPickerOpen, setIsPickerOpen] = useState(false);
  const [isClearingCustom, setIsClearingCustom] = useState(false);

  const handleSelectContinuityFrame = async (videoUrl: string, timeSec: number) => {
    const sid = node.shotId || node.id;
    if (!projectId || !sid) return;
    await captureShotContinuityFrame(projectId, sid, { timeSec, videoUrl });
    onRefreshProject?.();
  };

  const handleClearCustomContinuityFrame = async () => {
    const sid = node.shotId || node.id;
    if (!projectId || !sid) return;
    setIsClearingCustom(true);
    try {
      await captureShotContinuityFrame(projectId, sid, { clear: true });
      onRefreshProject?.();
    } finally {
      setIsClearingCustom(false);
    }
  };

  return (
    <aside
      className="absolute top-4 left-4 bottom-4 z-40 w-[450px] max-w-[calc(100vw-2rem)] bg-white/95 backdrop-blur-md border border-slate-200/90 rounded-3xl shadow-xl flex flex-col overflow-hidden overscroll-contain animate-in slide-in-from-left-4 duration-200 select-none"
      onMouseDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      {/* 1. 顶部标题栏 */}
      <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between bg-slate-50/70 shrink-0">
        <div className="flex items-center space-x-2.5 overflow-hidden">
          <span className="text-lg">🎬</span>
          <div className="truncate">
            <h3 className="text-sm font-bold text-slate-800 truncate">{node.title}</h3>
            <span className="text-[11px] text-slate-500 font-mono">
              {node.clipId || clipId} · {node.shotId || node.id}
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="w-7 h-7 rounded-lg text-slate-400 hover:bg-slate-200/60 hover:text-slate-700 flex items-center justify-center text-sm font-bold"
          title="关闭侧边抽屉"
        >
          ✕
        </button>
      </div>

      {/* 2. 上方固定关键区：视频预览 + 关键状态与一键操作 */}
      <div className="px-5 pt-4 pb-3 border-b border-slate-100 space-y-3 bg-white shrink-0">
        {/* 16:9 播放器 */}
        <div className="relative aspect-video rounded-2xl overflow-hidden bg-slate-900 border border-slate-200 group">
          {currentVideoUrl ? (
            <video
              key={currentVideoUrl}
              src={currentVideoUrl}
              controls
              playsInline
              className="w-full h-full object-cover"
            />
          ) : (
            <div className="h-full flex flex-col items-center justify-center text-xs text-slate-400 gap-1">
              <span className="text-2xl opacity-60">🎬</span>
              <span>暂无片段视频（H3 Ref2V 直出）</span>
            </div>
          )}

          {currentVideoUrl && onEnlargeMedia && (
            <button
              type="button"
              onClick={() => {
                const gallery: MediaLightboxItem[] = allNodes
                  .filter((n) => Boolean(n.videoUrl))
                  .map((n) => ({
                    title: `${n.title} · 视频`,
                    videoUrl: n.videoUrl || undefined,
                  }));
                onEnlargeMedia({
                  title: `${node.title} · 视频`,
                  videoUrl: currentVideoUrl,
                  gallery: gallery.length > 0 ? gallery : undefined,
                });
              }}
              className="absolute top-2.5 right-2.5 px-2 py-1 rounded-lg bg-black/65 hover:bg-black/85 backdrop-blur-xs text-white text-xs opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer z-10"
              title="全屏放大查看"
            >
              ⛶
            </button>
          )}
        </div>

        {/* 关键状态与连续性切换行 */}
        <div className="flex items-center justify-between text-xs gap-2">
          <span
            className={`inline-flex items-center gap-1.5 font-medium truncate ${
              node.videoUrl
                ? 'text-emerald-600'
                : node.videoPrompt
                ? 'text-indigo-600'
                : 'text-slate-400'
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                node.videoUrl
                  ? 'bg-emerald-500 ring-2 ring-emerald-200'
                  : node.videoPrompt
                  ? 'bg-indigo-500 ring-2 ring-indigo-200'
                  : 'bg-slate-300'
              }`}
            />
            {isRenderingVideo
              ? '视频生成中...'
              : isExtractingPrompt
              ? '提示词推演中...'
              : node.videoUrl
              ? '视频已生成'
              : node.videoPrompt
              ? '提示词已就绪'
              : '片段待制作'}
          </span>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => onToggleContinuity(node)}
              className={`px-2 py-0.5 rounded-full text-[11px] font-medium border transition ${
                continuityMode === 'linked'
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                  : continuityMode === 'detached'
                  ? 'bg-slate-100 text-slate-600 border-slate-200 hover:bg-slate-200'
                  : 'bg-indigo-50 text-indigo-700 border-indigo-200 hover:bg-indigo-100'
              }`}
              title="点击切换前序片段接戏连续性模式"
            >
              {continuityLabel}
            </button>
            <span className="text-[11px] font-mono text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded">
              {node.durationSec || 4}s
            </span>
          </div>
        </div>

        {/* 实际生效的环境/接戏参考图预览条 */}
        {continuityRefPreview && (
          <div className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-xl bg-slate-50 border border-slate-200/80">
            {continuityRefPreview.imageUrl ? (
              <button
                type="button"
                onClick={() =>
                  onEnlargeMedia?.({
                    title: continuityRefPreview.label,
                    imageUrl: continuityRefPreview.imageUrl,
                  })
                }
                className="w-14 h-8 rounded-lg overflow-hidden border border-slate-200 bg-slate-900 shrink-0 hover:ring-2 hover:ring-indigo-300 transition cursor-pointer"
                title="点击放大查看实际接戏参考图"
              >
                <img
                  src={continuityRefPreview.imageUrl}
                  alt={continuityRefPreview.label}
                  className="w-full h-full object-cover"
                />
              </button>
            ) : (
              <div className="w-14 h-8 rounded-lg border border-dashed border-slate-300 bg-slate-100 shrink-0 flex items-center justify-center text-[10px] text-slate-400">
                无图
              </div>
            )}
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span
                  className={`px-1.5 py-0.2 rounded text-[10px] font-semibold shrink-0 ${
                    continuityRefPreview.kind === 'custom'
                      ? 'bg-emerald-100 text-emerald-700'
                      : continuityRefPreview.kind === 'prev_frame'
                      ? 'bg-indigo-100 text-indigo-700'
                      : 'bg-slate-200/80 text-slate-600'
                  }`}
                >
                  {continuityRefPreview.kind === 'custom'
                    ? '已选接戏帧'
                    : continuityRefPreview.kind === 'prev_frame'
                    ? '接戏尾帧'
                    : '场景母本'}
                </span>
                <span className="text-[11px] font-medium text-slate-700 truncate">
                  {continuityRefPreview.label}
                </span>
              </div>
              <div className="text-[10px] text-slate-500 truncate mt-0.5">
                {continuityRefPreview.note}
              </div>
            </div>

            {continuityMode !== 'detached' && upstreamVideoSources.length > 0 && (
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => setIsPickerOpen(true)}
                  className="px-2 py-1 rounded-lg text-[11px] font-semibold bg-white hover:bg-indigo-50 text-indigo-600 border border-indigo-200 transition cursor-pointer"
                  title="打开上游整片或前序片段挑选接戏参考帧"
                >
                  🎞️ 选接戏帧
                </button>
                {continuityRefPreview.kind === 'custom' && (
                  <button
                    type="button"
                    disabled={isClearingCustom}
                    onClick={handleClearCustomContinuityFrame}
                    className="px-1.5 py-1 rounded-lg text-[10px] font-medium text-slate-500 hover:text-rose-600 hover:bg-rose-50 border border-slate-200 transition cursor-pointer disabled:opacity-50"
                    title="清除手动选定的接戏帧，恢复自动匹配"
                  >
                    重置
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        <ContinuityFramePickerModal
          open={isPickerOpen}
          targetShotTitle={node.title}
          sources={upstreamVideoSources}
          onClose={() => setIsPickerOpen(false)}
          onConfirm={handleSelectContinuityFrame}
        />

        {/* 若有多个候选版本，顶部提供紧凑版本切换条 */}
        {candidates.length > 1 && (
          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
            {candidates.map((tid, idx) => {
              const isPlaying = selectedTaskId === tid;
              const isAdopted = node.activeTaskId === tid;
              return (
                <div key={tid} className="flex items-center shrink-0 rounded-lg border border-slate-200 bg-slate-50 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setSelectedTaskId(tid)}
                    className={`px-2 py-1 text-[11px] font-medium transition ${
                      isPlaying ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    版本 {idx + 1}
                    {isAdopted ? ' ✓' : ''}
                  </button>
                  {!isAdopted && isPlaying && (
                    <button
                      type="button"
                      onClick={() => onSelectCandidate(node.id, tid)}
                      className="px-1.5 py-1 text-[10px] text-indigo-600 hover:bg-indigo-50 border-l border-slate-200 font-semibold"
                    >
                      采纳
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* 主操作按钮组：推演提示词 + 生成视频 */}
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={isBusy || isExtractingPrompt}
            onClick={() => onExtractMotionPrompt(node.shotId || node.id, node.clipId || clipId)}
            className="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200/80 text-slate-800 text-xs font-semibold border border-slate-200 transition disabled:opacity-50 flex items-center justify-center gap-1.5"
          >
            <span>✨</span>
            <span>{isExtractingPrompt ? '推演中...' : node.videoPrompt ? '重推提示词' : '推演提示词'}</span>
          </button>

          <button
            type="button"
            disabled={isBusy || isRenderingVideo}
            onClick={() => onRenderVideo(node, normalizedCurrentPrompt || undefined)}
            className="px-3 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold shadow-xs transition disabled:opacity-50 flex items-center justify-center gap-1.5"
          >
            <span>🎬</span>
            <span>{isRenderingVideo ? '生成中...' : node.videoUrl ? '重新生成视频' : '生成视频'}</span>
          </button>
        </div>
      </div>

      {/* 3. 标签切换栏：片段剧本 / 视频提示词 */}
      <div className="px-5 pt-2.5 bg-slate-50/60 border-b border-slate-200/80 flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={() => setActiveTab('script')}
          className={`px-3.5 py-2 text-xs font-semibold border-b-2 transition -mb-px ${
            activeTab === 'script'
              ? 'border-indigo-600 text-indigo-700 bg-white rounded-t-lg'
              : 'border-transparent text-slate-500 hover:text-slate-800'
          }`}
        >
          📝 片段剧本
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('prompt')}
          className={`px-3.5 py-2 text-xs font-semibold border-b-2 transition -mb-px flex items-center gap-1.5 ${
            activeTab === 'prompt'
              ? 'border-indigo-600 text-indigo-700 bg-white rounded-t-lg'
              : 'border-transparent text-slate-500 hover:text-slate-800'
          }`}
        >
          <span>🎥</span>
          <span>视频提示词</span>
          {node.videoPrompt && (
            <span className="w-1.5 h-1.5 rounded-full bg-indigo-500" />
          )}
        </button>
      </div>

      {/* 4. 下方标签内容区 */}
      <div className="flex-1 overflow-y-auto p-5 text-slate-700 select-text">
        {activeTab === 'script' ? (
          <ShotScriptCard
            node={node}
            projectId={projectId}
            clipId={clipId}
            projectData={projectData}
            onRefreshProject={onRefreshProject}
            onNodeUpdate={onNodeUpdate}
          />
        ) : (
          <div className="space-y-3">
            {isPromptModified && (
              <div className="flex items-center justify-between px-3 py-1.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 animate-in fade-in duration-150">
                <span className="text-[11px] font-medium flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
                  <span>视频提示词已修改</span>
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setCustomPrompt(
                        toMentionText((node.videoPrompt || '').replace(/[@＠]{2,}/g, '@'), lookdevEntities)
                      )
                    }
                    className="px-2 py-0.5 rounded-md border border-amber-200 bg-white hover:bg-amber-100/60 text-[11px] font-medium text-amber-800 transition"
                  >
                    ↺ 还原
                  </button>
                  <button
                    type="button"
                    disabled={isSavingPrompt}
                    onClick={handleSavePrompt}
                    className="px-2.5 py-0.5 rounded-md bg-amber-600 hover:bg-amber-700 text-[11px] font-semibold text-white transition disabled:opacity-50"
                  >
                    {isSavingPrompt ? '保存中...' : '💾 保存'}
                  </button>
                </div>
              </div>
            )}

            {savePromptSuccess && (
              <div className="px-3 py-1.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-medium flex items-center gap-1.5">
                <span>✓</span>
                <span>视频提示词已保存</span>
              </div>
            )}

            {savePromptError && (
              <div className="px-3 py-1.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-medium">
                ⚠ {savePromptError}
              </div>
            )}

            {(isExtractingPrompt || isRenderingVideo) && (
              <div className="px-3 py-1.5 rounded-xl bg-indigo-50 border border-indigo-200 text-indigo-700 text-[11px] font-medium flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-indigo-500 animate-ping" />
                <span>{isExtractingPrompt ? '正在推演视频提示词，完成后将自动刷新...' : '正在渲染视频中，编辑区暂锁...'}</span>
              </div>
            )}

            <div className="flex items-center justify-between">
              <label className="text-xs font-bold text-slate-800">
                H3 Ref2V 视频动态提示词
              </label>
              <button
                type="button"
                onClick={() =>
                  setCustomPrompt(
                    toMentionText((node.videoPrompt || '').replace(/[@＠]{2,}/g, '@'), lookdevEntities)
                  )
                }
                className="text-[11px] text-slate-400 hover:text-slate-600"
              >
                还原已保存词
              </button>
            </div>

            <div className={isExtractingPrompt || isRenderingVideo ? 'pointer-events-none opacity-65 transition-opacity' : ''}>
              <TiptapMentionEditor
                value={customPrompt}
                onChange={(val) => setCustomPrompt(val)}
                entities={lookdevEntities}
                minRows={9}
                isModified={isPromptModified}
                placeholder="点击上方“推演提示词”自动生成，或输入 @ 快速插入角色/场景/道具并编辑「人物站位 + 时间戳多机位」视频提示词..."
              />
            </div>

            <div className="p-3 bg-indigo-50/60 rounded-xl border border-indigo-100 text-[11px] text-indigo-900 leading-relaxed">
              支持输入 <span className="font-mono font-semibold">@</span> 引用角色/场景/道具；修改后可先点右上角保存，也可直接点击顶部“生成视频”。
            </div>
          </div>
        )}
      </div>
    </aside>
  );
};
