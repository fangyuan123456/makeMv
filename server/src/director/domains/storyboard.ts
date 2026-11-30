import { z } from 'zod';
import {
  shootingScriptTool,
  shotMotionPromptTool,
  shotVideoTool,
} from '../../tools/film-production/index.js';
import { taskDispatcher, taskStore } from '../../task-engine/index.js';
import { buildPlanStepDescriptor } from '../session-store.js';
import type { AgentFocusContext, PlanStepRecord, SubmittableToolSpec } from '../types.js';
import type { VisionImageRef } from '../../llm/vision-perception.js';
import type { ProjectStaleMap } from '../../project-store/freshness.js';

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
import { buildBranchContext } from '../../project-store/story-context.js';
import { getTaskHealthSnapshot } from '../context.js';

export function resolveShotContinuity(shots: any[], targetShotId?: string) {
  if (!Array.isArray(shots) || !targetShotId) {
    return { previousShot: undefined, previousShotMotion: undefined };
  }
  const currentIndex = shots.findIndex((s: any) => s.shotId === targetShotId);
  if (currentIndex <= 0) {
    return { previousShot: undefined, previousShotMotion: undefined };
  }
  const prev = shots[currentIndex - 1];
  return {
    previousShot: {
      shotId: prev.shotId,
      title: prev.title,
      sceneSubject: prev.sceneSubject,
      firstFramePrompt: prev.firstFramePrompt || '',
    },
    previousShotMotion: {
      shotId: prev.shotId,
      title: prev.title,
      motionDirective: prev.motionDirective?.promptClause || prev.cameraMovement || '',
      videoPrompt: prev.videoPrompt,
    },
  };
}

export type StoryboardPhase =
  | 'STAGE_0_PENDING' // 视听演绎剧本待生成 (需升级故事剧本为视听演绎剧本)
  | 'STAGE_1_PENDING' // 分镜台本待细化拆解 (已有演绎剧本，待细化拆出镜头)
  | 'STAGE_2_PENDING' // 镜头视听推演与关键帧生图 (已有镜头，待推演或生图)
  | 'STAGE_COMPLETED'; // 全幕制作就绪

export function evaluateStoryboardPhase(params: {
  hasShootingScript: boolean;
  shotsCount: number;
  unrenderedShotsCount: number;
  unrenderedVideosCount: number;
}): { phase: StoryboardPhase; description: string; currentMission: string } {
  const { hasShootingScript, shotsCount, unrenderedShotsCount, unrenderedVideosCount } = params;

  if (!hasShootingScript) {
    return {
      phase: 'STAGE_0_PENDING',
      description: '阶段 0/3: 故事剧本升级为视听演绎剧本 (待推进)',
      currentMission: '当前分幕尚未生成视听演绎剧本。首要任务是提炼场景时空环境锁，将文学剧情升级为场面调度与对白表演流，杜绝直接盲目出粗糙分镜。',
    };
  }

  if (shotsCount === 0) {
    return {
      phase: 'STAGE_1_PENDING',
      description: '阶段 1/3: 工业级分镜台本细化切片 (待拆解)',
      currentMission: '视听演绎剧本已就绪。首要任务是依据演绎剧本的场面与对白，细化切分出单镜头动作明确、对白精准绑定的镜头台本序列 (shots)。',
    };
  }

  if (unrenderedShotsCount > 0 || unrenderedVideosCount > 0) {
    return {
      phase: 'STAGE_2_PENDING',
      description: '阶段 2/3: 镜头视听推演与物理生图/视频渲染 (进行中)',
      currentMission: `当前已排布 ${shotsCount} 个镜头。首要任务是针对具体镜头执行首帧生图词与同相运镜词推演、关键帧生图出图或动态视频渲染。`,
    };
  }

  return {
    phase: 'STAGE_COMPLETED',
    description: '阶段 3/3: 当前分幕全流程视听制作收官',
    currentMission: '本幕所有分镜镜头均已完成视听推演与渲染制作，当前分幕已处于高质量交付状态。',
  };
}

export function getStoryboardContext(projectId: string, clipId: string, targetShotId?: string) {
  const store = ProjectStore.getInstance();
  const project = store.getProject(projectId) as any;
  const prd = (store.getArtifact(projectId, 'prd') as any) || project?.prd || {};
  const filmSpec = (store.getArtifact(projectId, 'film_spec') as any) || {};
  const storyboards = (store.getArtifact(projectId, 'storyboards') as any[]) || project?.storyboards || [];
  const storySections = getProjectStorySections(projectId);

  const allClips: any[] = Array.isArray(prd?.clips) ? prd.clips : [];
  const currentClipIndex = allClips.findIndex((clip: any) => clip.id === clipId);
  const currentPrdClip = currentClipIndex >= 0 ? allClips[currentClipIndex] : {};

  const currentSection = clipId ? storySections[clipId] : undefined;
  const currentStoryboardClip = storyboards.find((board: any) => board.clipId === clipId);
  const currentFilmClip = (filmSpec.clips || []).find((c: any) => c.clipId === clipId);

  const shootingScript = currentStoryboardClip?.shootingScript || currentFilmClip?.shootingScript;
  const hasShootingScript = Boolean(shootingScript && Array.isArray(shootingScript.actionBeats) && shootingScript.actionBeats.length > 0);

  const shots: any[] = Array.isArray(currentStoryboardClip?.shots) ? currentStoryboardClip.shots : [];
  const unupscaledFirstShots = shots.filter(
    (shot) => Boolean(shot.firstFrameImageUrl) && !shot.firstFrameUpscale
  );
  const unupscaledLastShots = shots.filter(
    (shot) => Boolean(shot.lastFrameImageUrl) && !shot.lastFrameUpscale
  );
  const unrenderedShotsCount = shots.filter((s) => !s.firstFrameImageUrl).length;
  const unrenderedVideosCount = shots.filter((s) => !s.videoUrl).length;

  const phaseEvaluation = evaluateStoryboardPhase({
    hasShootingScript,
    shotsCount: shots.length,
    unrenderedShotsCount,
    unrenderedVideosCount,
  });

  const storyOverview = prd?.premiseAndPerspective || prd?.gameTitle || '全剧主线推演';
  const { previousClipSummary, nextClipSummary } = buildBranchContext({
    clips: allClips,
    interactions: prd.interactions || [],
    wiring: prd.wiring || [],
    startNodeId: prd.startNodeId,
  }, clipId, storySections);

  const continuity = resolveShotContinuity(shots, targetShotId);
  const taskHealth = getTaskHealthSnapshot(projectId, 'film.');

  // 格式化视听演绎剧本摘要看板
  let shootingScriptSummary = '  (当前幕尚未生成视听演绎剧本)';
  if (hasShootingScript && shootingScript) {
    const env = shootingScript.environmentLock;
    const envLines = [
      `时段: ${env?.timeOfDay || '未指定'}`,
      `天气约束: ${env?.weatherDirective?.label || '无'} (${env?.weatherDirective?.instruction || ''})`,
      `影调光照: ${env?.lightingDirective?.label || '无'} (${env?.lightingDirective?.instruction || ''})`,
      `色彩倾向: ${env?.colorTone?.label || '无'}`,
    ];
    const beatsLines = (shootingScript.actionBeats || []).map((b: any, bIdx: number) => {
      return `    ${bIdx + 1}. [${b.beatTitle}] (${b.estimatedSeconds || 3}s): ${b.actionDescription}`;
    });
    shootingScriptSummary = `  - 场景时空与光影环境锁：\n    ${envLines.join(' | ')}\n  - 场面调度与对白表演流 (${shootingScript.actionBeats.length} 个场面情境):\n${beatsLines.join('\n')}`;
  }

  return {
    storyOverview,
    previousClipSummary,
    nextClipSummary,
    previousShot: continuity.previousShot,
    previousShotMotion: continuity.previousShotMotion,
    taskHealth,
    clipTitle: currentPrdClip.title || currentSection?.title || clipId || '当前分幕',
    narrativeText: currentPrdClip.narrativeText || currentSection?.narrativeText || '暂无剧本正文',
    targetDurationSec: currentStoryboardClip?.targetDurationSec || 0,
    hasShootingScript,
    shootingScript,
    shootingScriptSummary,
    phaseEvaluation,
    shots,
    unupscaledFirstShots,
    unupscaledLastShots,
    shotsSummary: shots.map((shot, index) => {
      const chars = Array.isArray(shot.characters) && shot.characters.length > 0
        ? shot.characters.join(',')
        : '无(空镜)';
      const hasFirst = Boolean(shot.firstFrameImageUrl);
      const hasLast = Boolean(shot.lastFrameImageUrl);
      const firstStatus = hasFirst
        ? shot.firstFrameUpscale
          ? `首帧已生成(已超分${shot.firstFrameUpscale.multiplier}×)`
          : '首帧已生成(未超分)'
        : '首帧未生成';
      const lastStatus = hasLast
        ? shot.lastFrameUpscale
          ? `/末帧已生成(已超分${shot.lastFrameUpscale.multiplier}×)`
          : '/末帧已生成(未超分)'
        : '';
      const mediaStatus = `${firstStatus}${lastStatus}`;
      const firstPrompt = (shot.firstFramePrompt || '').trim();
      const promptSnippet = firstPrompt ? `\n    首帧画面原词: "${firstPrompt}"` : ' (首帧尚未编写提示词)';
      return `  - 镜号 ${index + 1} (${shot.shotId}): [${shot.cameraDirective?.label || shot.shotType || '中景'}] 运镜: ${shot.cameraMovement || '推进'} | 角色: ${chars} | 时长: ${shot.durationSec || 4}s | 状态: ${mediaStatus}${promptSnippet}`;
    }).join('\n'),
  };
}


function matchesTargetClip(clipId: string, actIndexZeroBased: number, targetClipSet: Set<string>): boolean {
  if (targetClipSet.has(clipId)) return true;
  const actNum = actIndexZeroBased + 1;
  return (
    targetClipSet.has(`c${actNum}`) ||
    targetClipSet.has(`clip_${actNum}`) ||
    targetClipSet.has(`act_${actNum}`) ||
    targetClipSet.has(String(actNum))
  );
}

export function getTargetStoryboardClipIds(params: {
  projectId: string;
  targetClipIds?: string[];
  onlyStale?: boolean;
  staleMap?: ProjectStaleMap | null;
}): string[] {
  const { projectId, targetClipIds, onlyStale, staleMap } = params;
  const project = ProjectStore.getInstance().getProject(projectId);
  const allClips: Array<{ id: string; title?: string }> = project?.artifacts?.screenplay_json?.clips || [];
  const storyboards: Array<{ clipId?: string; sourceNodeId?: string; shots?: any[] }> =
    project?.artifacts?.storyboards || [];
  const targetClipSet = targetClipIds?.length ? new Set(targetClipIds) : null;
  return allClips
    .filter((clip, idx) => {
      if (targetClipSet && !matchesTargetClip(clip.id, idx, targetClipSet)) return false;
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
  const project = ProjectStore.getInstance().getProject(projectId);
  const allClips: Array<{ id: string; title?: string }> = project?.artifacts?.screenplay_json?.clips || [];
  const storyboards: Array<{ clipId?: string; sourceNodeId?: string; shots?: any[] }> =
    project?.artifacts?.storyboards || [];
  const targetClipSet = targetClipIds?.length ? new Set(targetClipIds) : null;
  const clips = allClips.filter((clip, idx) => {
    if (targetClipSet && !matchesTargetClip(clip.id, idx, targetClipSet)) return false;
    if (!onlyStale) return true;
    const sb = storyboards.find((item) => item.clipId === clip.id || item.sourceNodeId === clip.id);
    const hasShots = Boolean(sb?.shots && sb.shots.length > 0);
    return !hasShots || Boolean(staleMap?.clips?.[clip.id]);
  });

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
    const sbDesc = buildPlanStepDescriptor('film.shooting_script', { clipId: clip.id });
    sbSteps.push({
      stepIndex: 0,
      taskId: sbLive.taskId,
      tool: 'film.shooting_script',
      title: `第 ${actIdx + 1} 幕摄制台本 · ${clip.title || clip.id}`,
      status: sbLive.status,
      phaseId: sbDesc.phaseId,
      phaseTitle: sbDesc.phaseTitle,
      gate: sbDesc.gate,
      artifactRef: sbDesc.artifactRef,
    });
  }
  return sbSteps;
}

export function getClipShots(projectId: string, clipId: string): Array<{ shotId: string; title?: string; videoUrl?: string }> {
  const project = ProjectStore.getInstance().getProject(projectId);
  const storyboards: Array<{ clipId?: string; sourceNodeId?: string; shots?: any[] }> =
    project?.artifacts?.storyboards || [];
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

  const videoTask = await taskDispatcher.dispatch({
    projectId,
    toolName: 'film.shot_video',
    parentTaskId,
    input: {
      projectId,
      clipId,
      shotId,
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
      gate: motionDesc.gate,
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
      gate: videoDesc.gate,
      artifactRef: videoDesc.artifactRef,
    },
  ];
}

/**
 * 一次性展开某幕所有镜头（已废弃，仅保留以备单独修复场景，正常流程不调用）。
 * @deprecated 请使用 expandNextShotStep 按镜头逐一展开。
 */
export async function expandStoryboardShotSteps(params: {
  projectId: string;
  sessionId: string;
  messageId: string;
  parentTaskId?: string;
  targetClipIds?: string[];
  onlyStale?: boolean;
  staleMap?: ProjectStaleMap | null;
}): Promise<PlanStepRecord[]> {
  const { projectId, sessionId, messageId, parentTaskId, targetClipIds, onlyStale, staleMap } = params;
  const project = ProjectStore.getInstance().getProject(projectId);
  const allClips: Array<{ id: string; title?: string }> = project?.artifacts?.screenplay_json?.clips || [];
  const storyboards: Array<{ clipId?: string; sourceNodeId?: string; shots?: any[] }> =
    project?.artifacts?.storyboards || [];
  const targetClipSet = targetClipIds?.length ? new Set(targetClipIds) : null;

  const orderedClipIds =
    allClips.length > 0
      ? allClips.map((c) => c.id)
      : storyboards.map((sb) => sb.clipId || sb.sourceNodeId).filter((id): id is string => Boolean(id));

  const shotSteps: PlanStepRecord[] = [];
  for (const clipId of orderedClipIds) {
    if (targetClipSet && !targetClipSet.has(clipId)) continue;
    const sb = storyboards.find((item) => item.clipId === clipId || item.sourceNodeId === clipId);
    const shots: any[] = Array.isArray(sb?.shots) ? sb.shots : [];
    for (let i = 0; i < shots.length; i++) {
      const shot = shots[i];
      const shotId = shot?.shotId;
      if (!shotId) continue;
      if (onlyStale && shot.videoUrl && !staleMap?.clips?.[clipId]) continue;
      const steps = await expandNextShotStep({
        projectId, sessionId, messageId, parentTaskId, clipId, shotId,
        shotTitle: shot.title,
      });
      shotSteps.push(...steps);
    }
  }
  return shotSteps;
}


export function renderStoryboardStatusLine(projectId: string, clipId?: string): string {
  const sbCtx = clipId ? getStoryboardContext(projectId, clipId) : null;
  return `- 阶段 3 · 分幕分镜${clipId ? `（当前分幕 ${clipId}）` : ''}：${
    sbCtx ? `台本${sbCtx.hasShootingScript ? '已就绪' : '待生成'}，镜头 ${sbCtx.shots.length} 个` : '待剧本生成后展开'
  }`;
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
