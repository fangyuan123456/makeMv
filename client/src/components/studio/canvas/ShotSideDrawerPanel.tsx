/**
 * client/src/components/studio/canvas/ShotSideDrawerPanel.tsx
 * 剧本片段外层侧边抽屉面板 (Flat Inspector & Generation Drawer)
 *
 * 布局规范：
 * 1. 上方固定关键区：视频播映窗、候选版本切换、连续性模式、AI 推演与一键渲染视频；
 * 2. 下方标签切换区：「片段剧本」与「视频提示词」同层切换，无需进入二级子界面。
 */

import React, { useState, useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import type { CanvasShotNode, ProjectData, TaskRecord } from '../../../types/index.js';
import type { MediaLightboxItem } from '../stages/visual/MediaLightboxModal.js';
import { ShotScriptCard } from './ShotScriptCard.js';
import { TiptapMentionEditor } from './TiptapMentionEditor.js';
import { toMentionText, toStorageText } from './EntityMentionText.js';
import { runTask, selectShotVersion, updateShotPrompt } from '../../../lib/api.js';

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
  onEnlargeMedia,
}) => {
  const [activeTab, setActiveTab] = useState<'script' | 'prompt'>('script');
  const [showKeyframeModal, setShowKeyframeModal] = useState(false);
  const [activeGuideKey, setActiveGuideKey] = useState<string>('1');
  const [customPrompt, setCustomPrompt] = useState('');
  const [customFirstFramePrompt, setCustomFirstFramePrompt] = useState('');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [isSavingPrompt, setIsSavingPrompt] = useState(false);
  const [savePromptSuccess, setSavePromptSuccess] = useState(false);
  const [savePromptError, setSavePromptError] = useState<string | null>(null);
  const [isSavingMode, setIsSavingMode] = useState(false);

  const lookdevEntities = useMemo(() => {
    return (
      projectData?.artifacts?.lookdev_entities ||
      (projectData as any)?.lookdev_entities ||
      projectData?.entities ||
      null
    );
  }, [projectData]);

  const generationMode: 'ref2v' | 'addguide' =
    node.generationMode === 'addguide' ? 'addguide' : 'ref2v';

  const promptEditorEntities = useMemo(() => {
    if (generationMode !== 'addguide') return lookdevEntities;
    const headKeys = new Set<string>(['1']);
    const tailKeys = new Set<string>(['1']);
    for (const k of Object.keys(node.guideFrames || {})) {
      if (!k) continue;
      if (k.startsWith('tail_')) {
        const num = k.slice(5);
        if (num) tailKeys.add(num);
      } else {
        headKeys.add(k);
      }
    }
    const promptMatches = Array.from(
      String(node.videoPrompt || '').matchAll(/\{(首|尾)帧图(\d*)\}|[@＠](首|尾)帧图(\d*)/g)
    );
    for (const m of promptMatches) {
      const kind = m[1] || m[3];
      const num = m[2] || m[4] || '1';
      if (kind === '尾') {
        tailKeys.add(num);
      } else {
        headKeys.add(num);
      }
    }
    const shotMatches = Array.from(String(node.videoPrompt || '').matchAll(/镜头(\d+)[：:]/g));
    for (const m of shotMatches) {
      if (m[1]) {
        headKeys.add(m[1]);
        tailKeys.add(m[1]);
      }
    }
    const maxHeadKey = Math.max(1, ...Array.from(headKeys).map((k) => parseInt(k, 10) || 1));
    headKeys.add(String(maxHeadKey + 1));
    const maxTailKey = Math.max(1, ...Array.from(tailKeys).map((k) => parseInt(k, 10) || 1));
    tailKeys.add(String(maxTailKey + 1));

    const headGuides = Array.from(headKeys)
      .sort((a, b) => (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0))
      .map((k) => {
        const slot = node.guideFrames?.[k];
        const imageUrl = slot?.imageUrl || (k === '1' ? node.keyframeUrl : undefined);
        const promptZh = slot?.prompt || (k === '1' ? node.firstFramePrompt : undefined);
        return {
          id: `shot_guide_${k}`,
          name: `首帧图${k}`,
          imageUrl,
          promptZh,
        };
      });

    const tailGuides = Array.from(tailKeys)
      .sort((a, b) => (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0))
      .map((k) => {
        const slot = node.guideFrames?.[`tail_${k}`];
        return {
          id: `shot_tail_guide_${k}`,
          name: `尾帧图${k}`,
          imageUrl: slot?.imageUrl,
          promptZh: slot?.prompt,
        };
      });

    return {
      ...(lookdevEntities || {}),
      guides: [...headGuides, ...tailGuides],
    };
  }, [lookdevEntities, generationMode, node.keyframeUrl, node.firstFramePrompt, node.guideFrames, node.videoPrompt]);

  const isActiveTailGuide = activeGuideKey.startsWith('tail_');
  const activeGuideNum = isActiveTailGuide ? activeGuideKey.slice(5) : activeGuideKey;
  const activeGuideLabel = `${isActiveTailGuide ? '尾帧图' : '首帧图'}${activeGuideNum}`;
  const activeGuideShort = isActiveTailGuide ? '尾帧' : '首帧';

  const activeGuideSlot = node.guideFrames?.[activeGuideKey];
  const activeGuideImageUrl =
    activeGuideSlot?.imageUrl || (activeGuideKey === '1' ? node.keyframeUrl : undefined);
  const activeGuideSavedPrompt =
    activeGuideSlot?.prompt || (activeGuideKey === '1' ? node.firstFramePrompt || '' : '');
  const activeGuideVersions =
    activeGuideSlot?.versions || (activeGuideKey === '1' ? node.firstFrameVersions : undefined);
  const hasAnyGuideImage = Boolean(
    node.keyframeUrl || Object.values(node.guideFrames || {}).some((g) => Boolean(g?.imageUrl))
  );

  // 同步当前选中节点的数据（自动把实体全名转换为 @提及 微胶囊）
  useEffect(() => {
    setCustomPrompt(
      toMentionText((node.videoPrompt || '').replace(/[@＠]{2,}/g, '@'), promptEditorEntities)
    );
    setCustomFirstFramePrompt(
      toMentionText((activeGuideSavedPrompt || '').replace(/[@＠]{2,}/g, '@'), lookdevEntities)
    );
    setSelectedTaskId(node.activeTaskId || node.candidateTaskIds?.[0] || null);
    setSavePromptError(null);
  }, [node.id, node.videoPrompt, activeGuideSavedPrompt, node.activeTaskId, node.candidateTaskIds, lookdevEntities, promptEditorEntities]);

  // 存储形态统一为 {实体名}：旧数据（纯全名）经 toMentionText → toStorageText 规约后再比较，打字/还原判定与服务端一致
  const normalizedOriginalPrompt = toStorageText(
    toMentionText((node.videoPrompt || '').replace(/[@＠]{2,}/g, '@'), promptEditorEntities),
    promptEditorEntities
  ).trim();
  const normalizedCurrentPrompt = toStorageText(customPrompt, promptEditorEntities).trim();
  const isPromptModified = normalizedCurrentPrompt !== normalizedOriginalPrompt;

  const normalizedOriginalFirstPrompt = toStorageText(
    toMentionText((activeGuideSavedPrompt || '').replace(/[@＠]{2,}/g, '@'), lookdevEntities),
    lookdevEntities
  ).trim();
  const normalizedCurrentFirstPrompt = toStorageText(customFirstFramePrompt, lookdevEntities).trim();
  const isFirstPromptModified = normalizedCurrentFirstPrompt !== normalizedOriginalFirstPrompt;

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

  const handleSaveFirstPrompt = async () => {
    const sid = node.shotId || node.id;
    if (!projectId || !sid) return;
    setIsSavingPrompt(true);
    setSavePromptError(null);
    try {
      await updateShotPrompt(projectId, sid, 'first', normalizedCurrentFirstPrompt, {
        guideKey: activeGuideKey,
      });
      onNodeUpdate({
        ...node,
        guideFrames: {
          ...(node.guideFrames || {}),
          [activeGuideKey]: {
            ...(node.guideFrames?.[activeGuideKey] || {}),
            prompt: normalizedCurrentFirstPrompt,
          },
        },
        ...(activeGuideKey === '1' ? { firstFramePrompt: normalizedCurrentFirstPrompt } : {}),
      });
      onRefreshProject?.();
      setSavePromptSuccess(true);
      setTimeout(() => setSavePromptSuccess(false), 2000);
    } catch (err: any) {
      setSavePromptError(err?.message || '保存首帧提示词失败');
    } finally {
      setIsSavingPrompt(false);
    }
  };

  const handleSwitchGenerationMode = async (nextMode: 'ref2v' | 'addguide') => {
    const sid = node.shotId || node.id;
    if (!projectId || !sid || nextMode === generationMode) return;
    setIsSavingMode(true);
    setSavePromptError(null);
    try {
      let nextStoragePrompt = normalizedCurrentPrompt;
      if (nextMode === 'addguide') {
        const hasGuide = /\{(?:首|尾)帧图\d*\}|[@＠](?:首|尾)帧图\d*/.test(nextStoragePrompt);
        if (!hasGuide && nextStoragePrompt) {
          if (/镜头\d+[：:]/.test(nextStoragePrompt)) {
            let autoIdx = 0;
            nextStoragePrompt = nextStoragePrompt.replace(
              /(镜头(\d+)[：:][^\n]*)/g,
              (_m, line, num) => {
                autoIdx += 1;
                const k = num || String(autoIdx);
                return `${line}\n{首帧图${k}}`;
              }
            );
          } else {
            nextStoragePrompt = `{首帧图1}\n${nextStoragePrompt}`;
          }
        }
      } else {
        nextStoragePrompt = nextStoragePrompt
          .replace(/(?:^|\n)[ \t]*(?:\{(?:首|尾)帧图\d*\}|[@＠](?:首|尾)帧图\d*)[ \t]*(?=\n|$)/g, '')
          .replace(/(?:\{(?:首|尾)帧图\d*\}|[@＠](?:首|尾)帧图\d*)[ \t]*/g, '')
          .trim();
      }

      await updateShotPrompt(
        projectId,
        sid,
        'video',
        nextStoragePrompt !== normalizedOriginalPrompt ? nextStoragePrompt : undefined,
        { generationMode: nextMode }
      );
      onNodeUpdate({
        ...node,
        generationMode: nextMode,
        ...(nextStoragePrompt !== normalizedOriginalPrompt ? { videoPrompt: nextStoragePrompt } : {}),
      });
      if (nextMode === 'addguide') {
        setActiveTab('prompt');
      }
      onRefreshProject?.();
    } catch (err: any) {
      setSavePromptError(err?.message || '切换生成模式失败');
    } finally {
      setIsSavingMode(false);
    }
  };

  const handleExtractFramePrompt = async () => {
    const sid = node.shotId || node.id;
    if (!projectId || !sid) return;
    setSavePromptError(null);
    try {
      await runTask(projectId, 'film.shot_frame_prompt', {
        clipId: node.clipId || clipId,
        shotId: sid,
        guideKey: activeGuideKey,
      });
      onRefreshProject?.();
    } catch (err: any) {
      setSavePromptError(err?.message || '推演首帧提示词失败');
    }
  };

  const handleGenerateKeyframe = async () => {
    const sid = node.shotId || node.id;
    if (!projectId || !sid) return;
    setSavePromptError(null);
    try {
      await runTask(projectId, 'film.shot_keyframe', {
        clipId: node.clipId || clipId,
        shotId: sid,
        guideKey: activeGuideKey,
        ...(normalizedCurrentFirstPrompt ? { customPrompt: normalizedCurrentFirstPrompt } : {}),
        force: true,
      });
      onRefreshProject?.();
    } catch (err: any) {
      setSavePromptError(err?.message || '生成首帧图失败');
    }
  };

  const handleSelectKeyframeVersion = async (versionId: string) => {
    const sid = node.shotId || node.id;
    if (!projectId || !sid) return;
    try {
      await selectShotVersion(projectId, sid, 'first', versionId);
      const matched = node.firstFrameVersions?.find((v) => v.versionId === versionId);
      onNodeUpdate({
        ...node,
        ...(matched?.imageUrl ? { keyframeUrl: matched.imageUrl } : {}),
        selectedFirstFrameVersionId: versionId,
      });
      onRefreshProject?.();
    } catch (err: any) {
      setSavePromptError(err?.message || '切换首帧版本失败');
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

  const isExtractingFramePrompt = tasks.some(
    (t) =>
      (t.status === 'running' || t.status === 'pending') &&
      t.toolName === 'film.shot_frame_prompt' &&
      t.input?.shotId === node.shotId
  );

  const isRenderingKeyframe = tasks.some(
    (t) =>
      (t.status === 'running' || t.status === 'pending') &&
      t.toolName === 'film.shot_keyframe' &&
      t.input?.shotId === node.shotId
  );

  const isRenderingVideo = tasks.some(
    (t) =>
      (t.status === 'running' || t.status === 'pending') &&
      t.toolName === 'film.shot_video' &&
      t.input?.shotId === node.shotId
  );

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
            <div className="inline-flex rounded-lg bg-slate-100 p-0.5 border border-slate-200/80">
              <button
                type="button"
                disabled={isSavingMode || isRenderingVideo}
                onClick={() => handleSwitchGenerationMode('ref2v')}
                className={`px-2 py-0.5 rounded-md text-[10px] font-semibold transition ${
                  generationMode === 'ref2v'
                    ? 'bg-white text-indigo-700 shadow-2xs'
                    : 'text-slate-500 hover:text-slate-700'
                }`}
                title="直接使用角色与场景定妆图生成视频"
              >
                Ref2V直出
              </button>
              <button
                type="button"
                disabled={isSavingMode || isRenderingVideo}
                onClick={() => handleSwitchGenerationMode('addguide')}
                className={`px-2 py-0.5 rounded-md text-[10px] font-semibold transition ${
                  generationMode === 'addguide'
                    ? 'bg-white text-violet-700 shadow-2xs'
                    : 'text-slate-500 hover:text-slate-700'
                }`}
                title="先生成首帧图，再用 AddGuide 钉第0帧驱动视频"
              >
                首帧驱动
              </button>
            </div>
            <span className="text-[11px] font-mono text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded">
              {node.durationSec || 4}s
            </span>
          </div>
        </div>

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
            disabled={isBusy || isRenderingVideo || (generationMode === 'addguide' && !hasAnyGuideImage)}
            onClick={() => onRenderVideo(node, normalizedCurrentPrompt || undefined)}
            className="px-3 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold shadow-xs transition disabled:opacity-50 flex items-center justify-center gap-1.5"
            title={
              generationMode === 'addguide' && !hasAnyGuideImage
                ? '首帧驱动模式下请先点击提示词中的 @首帧图 生成引导图'
                : undefined
            }
          >
            <span>🎬</span>
            <span>
              {isRenderingVideo
                ? '生成中...'
                : generationMode === 'addguide' && !hasAnyGuideImage
                ? '请先出首帧'
                : node.videoUrl
                ? '重新生成视频'
                : '生成视频'}
            </span>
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
                {generationMode === 'addguide' ? 'H3 首帧驱动动态提示词' : 'H3 Ref2V 视频动态提示词'}
              </label>
              <div className="flex items-center gap-2">
                {generationMode === 'addguide' && (
                  <button
                    type="button"
                    onClick={() => setShowKeyframeModal(true)}
                    className="text-[11px] font-semibold text-violet-700 bg-violet-50 hover:bg-violet-100 px-2 py-0.5 rounded-md border border-violet-200/80 transition"
                  >
                    🖼️ {node.keyframeUrl ? '编辑首帧图' : '生成首帧图'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    setCustomPrompt(
                      toMentionText((node.videoPrompt || '').replace(/[@＠]{2,}/g, '@'), promptEditorEntities)
                    )
                  }
                  className="text-[11px] text-slate-400 hover:text-slate-600"
                >
                  还原已保存词
                </button>
              </div>
            </div>

            <div className={isExtractingPrompt || isRenderingVideo ? 'pointer-events-none opacity-65 transition-opacity' : ''}>
              <TiptapMentionEditor
                key={`${node.id}-${generationMode}-${JSON.stringify(
                  promptEditorEntities?.guides?.map((g: any) => `${g.name}:${g.imageUrl || ''}`) || []
                )}`}
                value={customPrompt}
                onChange={(val) => setCustomPrompt(val)}
                entities={promptEditorEntities}
                onGuideClick={(guideName) => {
                  const isTail = guideName.startsWith('尾帧图');
                  const kMatch = guideName.match(/(\d+)/);
                  const num = kMatch?.[1] || '1';
                  setActiveGuideKey(isTail ? `tail_${num}` : num);
                  setShowKeyframeModal(true);
                }}
                minRows={9}
                isModified={isPromptModified}
                placeholder="点击上方“推演提示词”自动生成，或输入 @ 快速插入角色/场景/道具/首帧图并编辑视频提示词..."
              />
            </div>

            <div className="p-3 bg-indigo-50/60 rounded-xl border border-indigo-100 text-[11px] text-indigo-900 leading-relaxed">
              支持输入 <span className="font-mono font-semibold">@</span> 引用角色/场景/道具；修改后可先点右上角保存，也可直接点击顶部“生成视频”。
            </div>
          </div>
        )}
      </div>

      {showKeyframeModal &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="fixed inset-0 z-[9999] bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
            onClick={() => setShowKeyframeModal(false)}
          >
          <div
            className="w-full max-w-lg bg-white rounded-3xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[88vh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between bg-slate-50/80">
              <div className="flex items-center gap-2">
                <span>🖼️</span>
                <h4 className="text-sm font-bold text-slate-800">
                  {node.title} · {activeGuideLabel}（AddGuide）
                </h4>
              </div>
              <button
                type="button"
                onClick={() => setShowKeyframeModal(false)}
                className="w-7 h-7 rounded-lg text-slate-400 hover:bg-slate-200/60 hover:text-slate-700 flex items-center justify-center text-sm font-bold"
              >
                ✕
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-3">
              <div className="aspect-video rounded-2xl overflow-hidden bg-slate-100 border border-slate-200 flex items-center justify-center">
                {activeGuideImageUrl ? (
                  <img
                    src={activeGuideImageUrl}
                    alt={`${node.title} ${activeGuideLabel}`}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="text-xs text-slate-400 flex flex-col items-center gap-1">
                    <span className="text-2xl opacity-60">🖼️</span>
                    <span>尚未生成{activeGuideLabel}</span>
                  </div>
                )}
              </div>

              {activeGuideKey === '1' && activeGuideVersions && activeGuideVersions.length > 1 && (
                <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                  {activeGuideVersions.map((v, idx) => {
                    const isActive =
                      node.selectedFirstFrameVersionId === v.versionId ||
                      activeGuideImageUrl?.split('?')[0] === v.imageUrl?.split('?')[0];
                    return (
                      <button
                        key={v.versionId}
                        type="button"
                        onClick={() => handleSelectKeyframeVersion(v.versionId)}
                        className={`px-2 py-1 rounded-lg text-[11px] font-medium border transition shrink-0 ${
                          isActive
                            ? 'bg-violet-600 text-white border-violet-600'
                            : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        首帧 v{idx + 1}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={isBusy || isExtractingFramePrompt || isRenderingKeyframe}
                  onClick={handleExtractFramePrompt}
                  className="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200/80 text-slate-800 text-xs font-semibold border border-slate-200 transition disabled:opacity-50 flex items-center justify-center gap-1.5"
                >
                  <span>✨</span>
                  <span>
                    {isExtractingFramePrompt
                      ? '推演中...'
                      : activeGuideSavedPrompt
                        ? `重推${activeGuideShort}词`
                        : `推演${activeGuideShort}词`}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={isBusy || isRenderingKeyframe}
                  onClick={handleGenerateKeyframe}
                  className="px-3 py-2 rounded-xl bg-violet-600 hover:bg-violet-700 text-white text-xs font-semibold shadow-xs transition disabled:opacity-50 flex items-center justify-center gap-1.5"
                >
                  <span>🖼️</span>
                  <span>
                    {isRenderingKeyframe
                      ? '出图中...'
                      : activeGuideImageUrl
                        ? `重抽${activeGuideLabel}`
                        : `生成${activeGuideLabel}`}
                  </span>
                </button>
              </div>

              {isFirstPromptModified && (
                <div className="flex items-center justify-between px-3 py-1.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900">
                  <span className="text-[11px] font-medium">{activeGuideShort}提示词已修改</span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        setCustomFirstFramePrompt(
                          toMentionText((activeGuideSavedPrompt || '').replace(/[@＠]{2,}/g, '@'), lookdevEntities)
                        )
                      }
                      className="px-2 py-0.5 rounded-md border border-amber-200 bg-white text-[11px] font-medium text-amber-800"
                    >
                      ↺ 还原
                    </button>
                    <button
                      type="button"
                      disabled={isSavingPrompt}
                      onClick={handleSaveFirstPrompt}
                      className="px-2.5 py-0.5 rounded-md bg-amber-600 text-[11px] font-semibold text-white"
                    >
                      {isSavingPrompt ? '保存中...' : '💾 保存'}
                    </button>
                  </div>
                </div>
              )}

              <div className={isExtractingFramePrompt || isRenderingKeyframe ? 'pointer-events-none opacity-65' : ''}>
                <TiptapMentionEditor
                  value={customFirstFramePrompt}
                  onChange={(val) => setCustomFirstFramePrompt(val)}
                  entities={lookdevEntities}
                  minRows={5}
                  isModified={isFirstPromptModified}
                  placeholder="点击“推演首帧词”生成第0帧构图描述，或输入 @ 引用角色与场景定妆图..."
                />
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}
    </aside>
  );
};
