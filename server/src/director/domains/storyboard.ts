import { z } from 'zod';
import {
  shootingScriptTool,
  shotMotionPromptTool,
  shotVideoTool,
} from '../../tools/film-production/index.js';
import { taskDispatcher, taskStore } from '../../task-engine/index.js';
import { buildPlanStepDescriptor } from '../plan/plan-steps.js';
import type { AgentFocusContext, PlanStepRecord, SubmittableToolSpec } from '../types.js';
import type { VisionImageRef } from '../../llm/vision-perception.js';
import { computeProjectStaleMap, type ProjectStaleMap } from '../../project-store/freshness.js';

export function storyboardCapabilities(clipId: string): SubmittableToolSpec[] {
  return [
    {
      toolName: shootingScriptTool.toolName,
      title: `规划分幕[${clipId || '当前'}]工业级分镜摄制台本（全幕分镜切镜、重新提取分镜、时空环境锁与镜头清单）`,
      stageName: '工业级分镜摄制台本',
      description: '全幕分镜提取与摄制台本工具（重新提取分镜/划分镜头清单）。一步到位解构本幕文学剧本为物理场面调度与全量分镜单，锁定场景时空光影，或进行定向重切增删改。',
      schema: shootingScriptTool.inputSchema || z.any(),
      targetKind: 'global',
      unlocksDownstreamOnBatch: true,
    },
    {
      toolName: shotMotionPromptTool.toolName,
      title: '单镜视频时序动态推演（3~5秒动作演进与全员生命体征微动态 Motion-First）',
      stageName: '单镜视频动态推演',
      description: shotMotionPromptTool.description,
      schema: shotMotionPromptTool.inputSchema || z.any(),
      targetKind: 'shot',
    },
    {
      toolName: shotVideoTool.toolName,
      title: '渲染镜头动态视频（物理视频算力）',
      stageName: '镜头动态视频渲染',
      description: shotVideoTool.description,
      schema: shotVideoTool.inputSchema || z.any(),
      targetKind: 'shot',
      validateState: (params, ctx) => {
        const shotId = params?.shotId;
        const targetClipId = params?.clipId || ctx.clipId;
        if (ctx.allowPendingUpstream || !targetClipId) {
          return { ok: true, data: params };
        }
        const { shots } = getStoryboardContext(ctx.projectId, targetClipId);
        if (shots.length > 0 && shotId) {
          const matchedShot = shots.find((s: any) => s.shotId === shotId);
          if (!matchedShot) {
            const validShots = shots.map((s: any) => s.shotId).join('、');
            return {
              ok: false,
              message: `本分幕未找到镜头 [${shotId}]，当前分幕合法镜头编号为：${validShots || '暂无'}`,
            };
          }
        }
        return { ok: true, data: params };
      },
    },
  ];
}

import { ProjectStore } from '../../project-store/ProjectStore.js';
import { getProjectStorySections } from '../../project-store/story-sections.js';
import { resolveProjectStorySource } from '../../project-store/story-source.js';

export function getStoryboardContext(projectId: string, clipId: string) {
  const store = ProjectStore.getInstance();
  const project = store.getProject(projectId) as any;
  const prd = (store.getArtifact(projectId, 'prd') as any) || project?.prd || {};
  const filmSpec = (store.getArtifact(projectId, 'film_spec') as any) || {};
  const storyboards = (store.getArtifact(projectId, 'storyboards') as any[]) || project?.storyboards || [];
  const storySections = getProjectStorySections(projectId);

  const allClips: any[] = Array.isArray(prd?.clips) ? prd.clips : [];
  const currentPrdClip = allClips.find((clip: any) => clip.id === clipId) || {};
  const currentSection = clipId ? storySections[clipId] : undefined;
  const currentStoryboardClip = storyboards.find((board: any) => board.clipId === clipId);
  const currentFilmClip = (filmSpec.clips || []).find((c: any) => c.clipId === clipId);

  const shootingScript = currentStoryboardClip?.shootingScript || currentFilmClip?.shootingScript;
  const hasShootingScript = Boolean(shootingScript && Array.isArray(shootingScript.actionBeats) && shootingScript.actionBeats.length > 0);
  const shots: any[] = Array.isArray(currentStoryboardClip?.shots) ? currentStoryboardClip.shots : [];

  return {
    clipTitle: currentPrdClip.title || currentSection?.title || clipId || '当前分幕',
    narrativeText: currentPrdClip.narrativeText || currentSection?.narrativeText || '暂无剧本正文',
    hasShootingScript,
    shootingScript,
    shots,
  };
}


export function getTargetStoryboardClipIds(params: {
  projectId: string;
  targetClipIds?: string[];
  onlyStale?: boolean;
  staleMap?: ProjectStaleMap | null;
}): string[] {
  const { projectId, targetClipIds, onlyStale, staleMap } = params;
  const allClips: Array<{ id: string; title?: string }> = resolveProjectStorySource(projectId)?.clips || [];
  const storyboards: Array<{ clipId?: string; sourceNodeId?: string; shots?: any[] }> =
    ProjectStore.getInstance().getArtifact<any[]>(projectId, 'storyboards') || [];
  const targetClipSet = targetClipIds?.length ? new Set(targetClipIds) : null;
  return allClips
    .filter((clip) => {
      if (targetClipSet && !targetClipSet.has(clip.id)) return false;
      if (!onlyStale) return true;
      const sb = storyboards.find((item) => item.clipId === clip.id || item.sourceNodeId === clip.id);
      const hasShots = Boolean(sb?.shots && sb.shots.length > 0);
      return !hasShots || Boolean(staleMap?.clips?.[clip.id]);
    })
    .map((c) => c.id);
}

export async function expandStoryboardPhaseSteps(params: {
  projectId: string;
  sessionId: string;
  messageId: string;
  parentTaskId?: string;
  targetClipIds?: string[];
  onlyStale?: boolean;
  staleMap?: ProjectStaleMap | null;
}): Promise<PlanStepRecord[]> {
  const { projectId, sessionId, messageId, parentTaskId, targetClipIds, onlyStale, staleMap } = params;
  const allClips: Array<{ id: string; title?: string }> = resolveProjectStorySource(projectId)?.clips || [];
  const selectedClipIds = new Set(getTargetStoryboardClipIds({ projectId, targetClipIds, onlyStale, staleMap }));
  const clips = allClips.filter((clip) => selectedClipIds.has(clip.id));

  const sbSteps: PlanStepRecord[] = [];
  let prevScriptTaskId: string | undefined;
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    const actIdx = Math.max(0, allClips.findIndex((c) => c.id === clip.id));
    const sbTask = await taskDispatcher.dispatch({
      projectId,
      toolName: 'film.shooting_script',
      parentTaskId,
      input: {
        projectId,
        clipId: clip.id,
        __chatContext: { sessionId, messageId },
      },
      idempotencyKey: `chat:${sessionId}:${messageId}:master:sb:${clip.id}`,
      ...(prevScriptTaskId ? { dependsOnTaskIds: [prevScriptTaskId] } : {}),
    });
    const sbLive = taskStore.getTask(sbTask.taskId) || sbTask;
    prevScriptTaskId = sbLive.taskId;
    const clipLabel = `第 ${actIdx + 1} 幕 · ${clip.title || clip.id}`;
    const sbDesc = buildPlanStepDescriptor('film.shooting_script', { clipId: clip.id, clipLabel });
    sbSteps.push({
      stepIndex: 0,
      taskId: sbLive.taskId,
      tool: 'film.shooting_script',
      title: `第 ${actIdx + 1} 幕摄制台本 · ${clip.title || clip.id}`,
      status: sbLive.status,
      phaseId: sbDesc.phaseId,
      phaseTitle: sbDesc.phaseTitle,
      artifactRef: sbDesc.artifactRef,
    });
  }
  return sbSteps;
}

export function getClipShots(projectId: string, clipId: string): Array<{ shotId: string; title?: string; videoUrl?: string }> {
  // 必须走 getArtifact：它会从 storyboards.json 水合，重启后的新进程内存里没有 artifacts
  const storyboards: Array<{ clipId?: string; sourceNodeId?: string; shots?: any[] }> =
    ProjectStore.getInstance().getArtifact<any[]>(projectId, 'storyboards') || [];
  const sb = storyboards.find((item) => item.clipId === clipId || item.sourceNodeId === clipId);
  return Array.isArray(sb?.shots) ? sb.shots : [];
}

/**
 * 展开单个镜头的 motion_prompt + video 两个步骤。
 * 仅在 advanceMasterPlanIfNeeded 中按镜头逐一调用，确保同一时刻只有一个镜头进入任务队列。
 */
export async function expandNextShotStep(params: {
  projectId: string;
  sessionId: string;
  messageId: string;
  parentTaskId?: string;
  clipId: string;
  shotId: string;
  shotTitle?: string;
}): Promise<PlanStepRecord[]> {
  const { projectId, sessionId, messageId, parentTaskId, clipId, shotId, shotTitle } = params;

  const motionTask = await taskDispatcher.dispatch({
    projectId,
    toolName: 'film.shot_motion_prompt',
    parentTaskId,
    input: {
      projectId,
      clipId,
      shotId,
      __chatContext: { sessionId, messageId },
    },
    idempotencyKey: `chat:${sessionId}:${messageId}:master:motion:${clipId}:${shotId}`,
  });
  const motionLive = taskStore.getTask(motionTask.taskId) || motionTask;
  const motionDesc = buildPlanStepDescriptor('film.shot_motion_prompt', { clipId, shotId });

  // 逐镜展开必然先重推演提示词，若不带 force，已有 videoUrl 会让新提示词被跳过、拿旧画面重放。
  // 这是编排器逐镜展开的固有语义（展开=重做这条镜头），不是对模型输出的适配。
  const videoTask = await taskDispatcher.dispatch({
    projectId,
    toolName: 'film.shot_video',
    parentTaskId,
    input: {
      projectId,
      clipId,
      shotId,
      force: true,
      __chatContext: { sessionId, messageId },
    },
    idempotencyKey: `chat:${sessionId}:${messageId}:master:video:${clipId}:${shotId}`,
    dependsOnTaskIds: [motionLive.taskId],
  });
  const videoLive = taskStore.getTask(videoTask.taskId) || videoTask;
  const videoDesc = buildPlanStepDescriptor('film.shot_video', { clipId, shotId });

  const label = shotTitle ? `· ${shotTitle}` : `· ${clipId} ${shotId}`;
  return [
    {
      stepIndex: 0,
      taskId: motionLive.taskId,
      tool: 'film.shot_motion_prompt',
      title: `动态推演 ${label}`,
      status: motionLive.status,
      phaseId: motionDesc.phaseId,
      phaseTitle: motionDesc.phaseTitle,
      artifactRef: motionDesc.artifactRef,
    },
    {
      stepIndex: 0,
      taskId: videoLive.taskId,
      tool: 'film.shot_video',
      title: `视频渲染 ${label}`,
      status: videoLive.status,
      phaseId: videoDesc.phaseId,
      phaseTitle: videoDesc.phaseTitle,
      artifactRef: videoDesc.artifactRef,
    },
  ];
}

export function renderStoryboardStatusLine(projectId: string, clipId?: string): string {
  const sbCtx = clipId ? getStoryboardContext(projectId, clipId) : null;
  if (!sbCtx) {
    const storyboards = (ProjectStore.getInstance().getArtifact<any[]>(projectId, 'storyboards') || []);
    if (!storyboards.length) {
      return `- 阶段 3 · 分幕分镜${clipId ? `（当前分幕 ${clipId}）` : ''}：待剧本生成后展开`;
    }
    const summary = storyboards
      .map((b: any) => {
        const shots: any[] = Array.isArray(b.shots) ? b.shots : [];
        const done = shots.filter((s) => Boolean(s?.videoUrl)).length;
        return `${b.clipId}(${done}/${shots.length}已成片)`;
      })
      .join('、');
    return `- 阶段 3 · 分幕分镜：${summary}`;
  }
  const staleMap = computeProjectStaleMap(projectId);
  const doneCount = sbCtx.shots.filter((s: any) => Boolean(s?.videoUrl) && !staleMap.shotVideos[s.shotId]).length;
  const shotMap = sbCtx.shots
    .map((s: any, idx: number) => {
      const tag = !s?.videoUrl ? '待成片' : staleMap.shotVideos[s.shotId] ? '已成片·已过期' : '已成片';
      return `片段${idx + 1}=${s.shotId}[${tag}]`;
    })
    .join('、');
  const shotDetail =
    sbCtx.shots.length > 0
      ? `，已成片 ${doneCount}/${sbCtx.shots.length}（画布中单镜卡片显示为「片段 1」~「片段 ${sbCtx.shots.length}」：${shotMap}；以本行实盘状态为准，严禁沿用旧对话里过时的剩余镜数；创作者说「片段N / 镜头N」指单个镜头 shotId，应填入 targetShotIds，而非整幕 ${clipId}）`
      : '';
  return `- 阶段 3 · 分幕分镜（当前分幕 ${clipId}「${sbCtx.clipTitle}」）：台本${
    sbCtx.hasShootingScript ? '已就绪' : '待生成'
  }，镜头 ${sbCtx.shots.length} 个${shotDetail}`;
}

export function resolveStoryboardFocusDetails(projectId: string, clipId: string, shotId: string): string[] {
  if (!clipId) return [];
  const { shots } = getStoryboardContext(projectId, clipId);
  const shot = shots.find((s: any) => s.shotId === shotId);
  if (!shot) return [];
  const hasKf = Boolean(shot.firstFrameImageUrl || shot.lastFrameImageUrl);
  return [
    `镜头 ${shot.shotId}：${shot.title || ''}（关键帧${hasKf ? '已生成' : '待生成'}，视频${
      shot.videoUrl ? '已生成' : '待生成'
    }）`,
  ];
}

export function resolveStoryboardFocusImages(
  projectId: string,
  clipId: string,
  focus: AgentFocusContext
): VisionImageRef[] {
  if (!clipId || !focus.target?.id) return [];
  const { shots } = getStoryboardContext(projectId, clipId);
  const matchedShot = shots.find((s: any) => s.shotId === focus.target?.id);
  if (!matchedShot) return [];

  const images: VisionImageRef[] = [];
  const shotLabel = focus.target?.label || matchedShot.shotId || '当前镜头';
  const firstUrl = matchedShot.firstFrameImageUrl;
  const lastUrl = matchedShot.lastFrameImageUrl;
  const isLastFocused = focus.meta?.step === 'last';

  // 当前聚焦帧排第一，另一帧排第二（支持首末帧衔接观察）
  const frameEntries = isLastFocused
    ? [
        ...(lastUrl ? [{ mediaUrl: lastUrl, label: `${shotLabel} · 末帧`, role: '当前聚焦末帧', note: matchedShot.lastFramePrompt }] : []),
        ...(firstUrl ? [{ mediaUrl: firstUrl, label: `${shotLabel} · 首帧`, role: '同镜首帧', note: matchedShot.firstFramePrompt }] : []),
      ]
    : [
        ...(firstUrl ? [{ mediaUrl: firstUrl, label: `${shotLabel} · 首帧`, role: '当前聚焦首帧', note: matchedShot.firstFramePrompt }] : []),
        ...(lastUrl ? [{ mediaUrl: lastUrl, label: `${shotLabel} · 末帧`, role: '同镜末帧', note: matchedShot.lastFramePrompt }] : []),
      ];
  images.push(...frameEntries);

  // 附带本镜出场角色的定妆基准图（最多 2 张，方便跨图看一致性）
  const shotChars: string[] = Array.isArray(matchedShot.characters) ? matchedShot.characters : [];
  if (shotChars.length > 0) {
    const entities = ProjectStore.getInstance().getArtifact<any>(projectId, 'lookdev_entities');
    const characters: any[] = Array.isArray(entities?.characters) ? entities.characters : [];
    let addedRefs = 0;
    for (const token of shotChars) {
      if (addedRefs >= 2) break;
      const norm = String(token || '').trim().toLowerCase();
      if (!norm) continue;
      const matchedChar = characters.find(
        (c) =>
          String(c?.characterId || '').toLowerCase() === norm ||
          String(c?.name || '').trim().toLowerCase() === norm
      );
      if (matchedChar?.imageUrl) {
        images.push({
          mediaUrl: matchedChar.imageUrl,
          label: matchedChar.name || matchedChar.characterId,
          role: '出场角色定妆基准',
        });
        addedRefs++;
      }
    }
  }

  return images;
}
