/**
 * director/plan/plan-expander.ts
 * 联合计划阶段展开器与串行波次派发引擎（纯展开逻辑，无生命周期耦合）。
 */

import { taskDispatcher, taskStore, partitionPlanWaves } from '../../task-engine/index.js';
import type { TaskRecord } from '../../task-engine/types.js';
import { computeProjectStaleMap } from '../../project-store/freshness.js';
import { ProjectStore } from '../../project-store/ProjectStore.js';
import { resolveProjectStorySource } from '../../project-store/story-source.js';
import {
  expandNextEntityStep,
  getPendingLookdevEntities,
  type LookdevEntityRef,
} from '../domains/lookdev.js';
import {
  expandStoryboardPhaseSteps,
  expandNextShotStep,
  getTargetStoryboardClipIds,
  getClipShots,
} from '../domains/storyboard.js';
import { expandGameAssemblyPhaseSteps } from '../domains/game-assembly.js';
import {
  buildTrailingPhasePlaceholders,
  findStageByTool,
  stageIndexOfPhase,
} from './pipeline-catalog.js';
import type { AgentSessionStore } from '../session/session-store.js';
import {
  buildPlanStepDescriptor,
  hydratePlanSteps,
  isPlaceholderTaskId,
  resolvePlanStopTool,
} from './plan-steps.js';
import type {
  ConversationMessage,
  PlanScope,
  PlanStepArtifactRef,
  PlanStepRecord,
  SessionActionIntent,
} from '../types.js';

function entityRefOfStep(step: PlanStepRecord): string | undefined {
  const input = taskStore.getTask(step.taskId)?.input as any;
  return input?.targetId ? `${input.targetKind}:${input.targetId}` : undefined;
}

/** 资产清单已就绪、但还没派发过 spec 步骤的第一个实体；串行展开与停点判定共用 */
function findNextPendingEntity(
  steps: PlanStepRecord[],
  projectId: string,
  onlyStale?: boolean,
  staleMap?: ReturnType<typeof computeProjectStaleMap> | null,
  targetEntities?: string[],
  targetEntityKinds?: PlanScope['targetEntityKinds']
): LookdevEntityRef | undefined {
  const dispatched = new Set(
    steps.filter((s) => s.tool === 'film.entity_spec').map(entityRefOfStep).filter(Boolean)
  );
  return getPendingLookdevEntities({
    projectId,
    onlyStale,
    staleMap,
    targetEntityKinds,
    targetEntities,
  }).find(
    (e) => !dispatched.has(`${e.targetKind}:${e.targetId}`)
  );
}

/**
 * 清单步骤的 artifactRef 挂上实体名单，供前端在实体步骤尚未派发时先渲染全部实体。
 * 与编排器展开共用 targetEntityKinds / targetEntities 过滤：意图指定了哪类或哪些实体就挂哪些，
 * 保证前端渲染范围和实际执行范围一致。
 */
function nextManifestRef(
  step: PlanStepRecord,
  projectId: string,
  targetEntities?: string[],
  targetEntityKinds?: PlanScope['targetEntityKinds']
): PlanStepArtifactRef {
  const base = step.artifactRef || { tab: 'visual' as const, label: '查看资产清单' };
  const manifestEntities = getPendingLookdevEntities({
    projectId,
    targetEntityKinds,
    targetEntities,
  }).map((e) => ({
    targetKind: e.targetKind,
    targetId: e.targetId,
    label: e.label,
  }));
  return {
    ...base,
    ...(manifestEntities.length > 0 ? { entities: manifestEntities } : {}),
  };
}

/** 范围里的幕序号在剧本落盘后才对应得到具体幕，这里做延迟解析；显式幕 id 优先 */
/**
 * 按波次派发一组工序：同波次受控并发，跨波次用 dependsOnTaskIds 严格串行接力。
 * 「批准后派发」与「跨阶段自动推进」共用本函数，避免两份逐行相同的派发循环。
 */
export async function dispatchPlanWaves(params: {
  projectId: string;
  sessionId: string;
  parentMessageId: string;
  resultMessageId: string;
  planTaskId: string;
  stepOffset?: number;
  operations: NonNullable<SessionActionIntent['operations']>;
}): Promise<{ steps: PlanStepRecord[]; firstTask?: TaskRecord }> {
  const steps: PlanStepRecord[] = [];
  const stepOffset = params.stepOffset ?? 0;
  let previousTaskId: string | undefined;
  let firstTask: TaskRecord | undefined;

  for (let index = 0; index < params.operations.length; index++) {
    const operation = params.operations[index];
    const globalIndex = stepOffset + index;
    const task = await taskDispatcher.dispatch({
      projectId: params.projectId,
      toolName: operation.tool,
      parentTaskId: params.planTaskId,
      input: {
        ...(operation.params || {}),
        projectId: params.projectId,
        __chatContext: {
          sessionId: params.sessionId,
          messageId: params.parentMessageId,
          planStepIndex: globalIndex,
        },
      },
      idempotencyKey: `chat:${params.sessionId}:${params.resultMessageId}:${globalIndex}`,
      ...(previousTaskId ? { dependsOnTaskIds: [previousTaskId] } : {}),
    });
    const currentTask = taskStore.getTask(task.taskId) || task;
    previousTaskId = currentTask.taskId;
    if (index === 0) firstTask = currentTask;
    const desc = buildPlanStepDescriptor(currentTask.toolName, (operation.params || {}) as Record<string, any>);
    steps.push({
      stepIndex: index,
      taskId: currentTask.taskId,
      tool: currentTask.toolName,
      title: operation.title || currentTask.toolName,
      status: currentTask.status,
      phaseId: desc.phaseId,
      phaseTitle: desc.phaseTitle,
      artifactRef: desc.artifactRef,
      ...(currentTask.progress ? { progress: currentTask.progress } : {}),
      ...(currentTask.durationMs !== undefined ? { durationMs: currentTask.durationMs } : {}),
      ...(currentTask.error ? { error: currentTask.error } : {}),
    });
  }

  return { steps, firstTask };
}

export function resolveTargetClipIds(projectId: string, scope?: PlanScope): string[] | undefined {
  if (scope?.targetClipIds && scope.targetClipIds.length > 0) return scope.targetClipIds;
  if (!scope?.targetActs || scope.targetActs.length === 0) return undefined;
  const allClips: Array<{ id: string }> = resolveProjectStorySource(projectId)?.clips || [];
  const wanted = new Set(scope.targetActs);
  return allClips.filter((_clip, idx) => wanted.has(idx + 1)).map((clip) => clip.id);
}


/** 本阶段要展开到的最后一道工序：计划停在本阶段内部时，停点之后的工序不派发 */
function stageExpansionStopTool(planScope: PlanScope, stagePhaseId: string): string | undefined {
  const stopTool = resolvePlanStopTool(planScope);
  return stopTool && findStageByTool(stopTool).phaseId === stagePhaseId ? stopTool : undefined;
}

export function shouldCancelDownstreamStep(
  failedTask: TaskRecord,
  failedStep: PlanStepRecord,
  candidateStep: PlanStepRecord
): boolean {
  if (candidateStep.stepIndex <= failedStep.stepIndex) return false;
  if (candidateStep.tool === failedStep.tool) return false;
  const candidateTask = taskStore.getTask(candidateStep.taskId);
  if (!candidateTask || candidateTask.status !== 'pending') return false;

  const failedTarget = failedTask.input?.targetId || failedTask.input?.shotId;
  const candidateTarget = candidateTask.input?.targetId || candidateTask.input?.shotId;
  if (failedTarget && candidateTarget) {
    return failedTarget === candidateTarget;
  }
  return true;
}

export function reindexSteps(steps: PlanStepRecord[]): PlanStepRecord[] {
  return steps.map((step, idx) => ({ ...step, stepIndex: idx }));
}

/** 一步计划步骤属于哪一幕：镜头/台本步骤的幕归属只能从派发时的 task.input 里读回来 */
function clipIdOfStep(step: PlanStepRecord): string | undefined {
  return (taskStore.getTask(step.taskId)?.input as any)?.clipId;
}

/**
 * 跨阶段推进的上下文：一次推进内解析出的对象全部共享，唯一副作用出口是 persistSteps
 * （重排索引 → 落盘 → 同步父 Plan Task 聚合）。
 */
export interface PlanAdvanceContext {
  projectId: string;
  sessionId: string;
  session: AgentSessionStore;
  message: ConversationMessage;
  parentTaskId: string | undefined;
  steps: PlanStepRecord[];
  planScope: PlanScope;
  staleMap: ReturnType<typeof computeProjectStaleMap> | null;
  persistSteps(nextSteps: PlanStepRecord[]): PlanStepRecord[];
  advanceNext(): Promise<boolean>;
}

/**
 * 停点判定：显式工序或阶段末尾工序的全部实例完成后收官。
 * 镜头级与定妆级停点必须按「范围内所有目标」判断，不能因为单个镜头/单个实体完成就提前收官。
 * 到达停点返回该停点工序，否则返回 undefined。
 */
export function resolveReachedStopTool(ctx: PlanAdvanceContext): string | undefined {
  const stopTool = resolvePlanStopTool(ctx.planScope);
  if (!stopTool) return undefined;

  const stopSteps = ctx.steps.filter((s) => !isPlaceholderTaskId(s.taskId) && s.tool === stopTool);
  let reachedStop = stopSteps.length > 0 && stopSteps.every((s) => s.status === 'completed');

  // 镜头级停点必须按「范围内所有镜头」判断
  if (reachedStop && (stopTool === 'film.shot_motion_prompt' || stopTool === 'film.shot_video')) {
    const targetClips = getTargetStoryboardClipIds({
      projectId: ctx.projectId,
      targetClipIds: resolveTargetClipIds(ctx.projectId, ctx.planScope),
      onlyStale: ctx.planScope.onlyStale,
      staleMap: ctx.staleMap,
    });
    const expectedShotIds = new Set<string>();
    for (const clipId of targetClips) {
      for (const shot of getClipShots(ctx.projectId, clipId)) {
        if (ctx.planScope.onlyStale && shot.videoUrl && !ctx.staleMap?.clips?.[clipId]) continue;
        if (ctx.planScope.targetShotIds?.length && !ctx.planScope.targetShotIds.includes(shot.shotId)) continue;
        if (shot.shotId) expectedShotIds.add(shot.shotId);
      }
    }
    const completedShotIds = new Set(
      stopSteps
        .filter((s) => s.status === 'completed')
        .map((s) => (taskStore.getTask(s.taskId)?.input as any)?.shotId)
        .filter((id): id is string => Boolean(id))
    );
    reachedStop =
      expectedShotIds.size === 0 || [...expectedShotIds].every((id) => completedShotIds.has(id));
  }

  // 定妆级停点：逐个实体展开，只有所有实体都完成、且没有待展开实体时才收官
  if (reachedStop && (stopTool === 'film.entity_spec' || stopTool === 'film.lookdev')) {
    const pending = findNextPendingEntity(
      ctx.steps,
      ctx.projectId,
      ctx.planScope.onlyStale,
      ctx.staleMap,
      ctx.planScope.targetEntities,
      ctx.planScope.targetEntityKinds
    );
    if (pending) reachedStop = false;
  }

  return reachedStop ? stopTool : undefined;
}

/**
 * ① 剧本完成 → 派发资产清单。清单当场完成时接着推进下一级（此时推进锁已占用，重入会直接返回）。
 */
export async function dispatchManifestStage(ctx: PlanAdvanceContext): Promise<boolean> {
  const placeholderIdx = ctx.steps.findIndex((s) => s.taskId === 'pending_phase_lookdev_manifest');
  const plannerDone = ctx.steps.some((s) => s.phaseId === 'phase_planner' && s.status === 'completed');
  if (!plannerDone || placeholderIdx < 0) return false;

  const task = await taskDispatcher.dispatch({
    projectId: ctx.projectId,
    toolName: 'film.asset_manifest',
    parentTaskId: ctx.parentTaskId,
    input: {
      projectId: ctx.projectId,
      __chatContext: { sessionId: ctx.sessionId, messageId: ctx.message.id, planStepIndex: placeholderIdx },
    },
    idempotencyKey: `chat:${ctx.sessionId}:${ctx.message.id}:master:manifest`,
  });
  const live = taskStore.getTask(task.taskId) || task;
  // 清单落盘即把全量实体名单挂到该步骤的 artifactRef，前端据此先把所有实体渲染成待执行，
  // 而不是等每个实体的步骤派发后才逐个出现
  const manifestRefBase = nextManifestRef(
    ctx.steps[placeholderIdx],
    ctx.projectId,
    ctx.planScope.targetEntities,
    ctx.planScope.targetEntityKinds
  );
  const next = [...ctx.steps];
  next[placeholderIdx] = {
    ...next[placeholderIdx],
    taskId: live.taskId,
    status: live.status,
    ...(live.progress ? { progress: live.progress } : {}),
    ...(live.durationMs !== undefined ? { durationMs: live.durationMs } : {}),
    ...(live.error ? { error: live.error } : {}),
    artifactRef: manifestRefBase,
  };
  ctx.persistSteps(next);
  if (live.status !== 'completed') return true;
  return ctx.advanceNext();
}

/** ② 资产清单完成 → 按实体逐一串行展开（实体N 视觉规格 → 实体N 定妆 → 下一实体） */
export async function expandNextEntityStage(ctx: PlanAdvanceContext): Promise<boolean> {
  const manifestStepIdx = ctx.steps.findIndex(
    (s) => s.tool === 'film.asset_manifest' && s.status === 'completed'
  );
  if (manifestStepIdx < 0) return false;

  const entitySteps = ctx.steps.filter(
    (s) => s.tool === 'film.entity_spec' || s.tool === 'film.lookdev'
  );
  // 该实体仍有任务在 running/pending，等待收敛后再展开下一个
  const entityHasActive = entitySteps.some(
    (s) => s.status === 'running' || (s.status === 'pending' && !isPlaceholderTaskId(s.taskId))
  );
  if (entityHasActive) return false;

  const nextEntity = findNextPendingEntity(
    ctx.steps,
    ctx.projectId,
    ctx.planScope.onlyStale,
    ctx.staleMap,
    ctx.planScope.targetEntities,
    ctx.planScope.targetEntityKinds
  );
  if (!nextEntity) return false;

  const expandedSteps = await expandNextEntityStep({
    projectId: ctx.projectId,
    sessionId: ctx.sessionId,
    messageId: ctx.message.id,
    parentTaskId: ctx.parentTaskId,
    entity: nextEntity,
    stopAfter: stageExpansionStopTool(ctx.planScope, 'phase_lookdev'),
  });
  if (expandedSteps.length === 0) return false;

  const next = [
    ...ctx.steps.slice(0, manifestStepIdx + 1),
    ...entitySteps,
    ...expandedSteps,
    ...ctx.steps
      .slice(manifestStepIdx + 1)
      .filter((s) => s.tool !== 'film.entity_spec' && s.tool !== 'film.lookdev'),
  ];
  ctx.persistSteps(next);
  return true;
}

/**
 * ③ 定妆完成 → 按幕逐一串行推进（第 N 幕台本 → 第 N 幕全部分镜视频 → 再进第 N+1 幕）。
 * 新计划可能直接从分镜阶段起步（定妆在上一张计划里已完成），此时用台本步骤/占位步骤判定上游已就绪。
 */
export async function advanceStoryboardStage(ctx: PlanAdvanceContext): Promise<boolean> {
  const endPhase = ctx.planScope?.endPhase;
  if (endPhase && stageIndexOfPhase(`phase_${endPhase}`) < stageIndexOfPhase('phase_storyboard')) {
    return false;
  }
  // 无任何流水线推进作用域（独立局部微调）时严禁跨镜/跨幕自动展开
  const hasPipelineScope = Boolean(
    ctx.planScope?.endPhase ||
      ctx.planScope?.endTool ||
      ctx.planScope?.stopAfter ||
      ctx.planScope?.onlyStale ||
      ctx.planScope?.targetClipIds?.length ||
      ctx.planScope?.targetActs?.length
  );
  if (!hasPipelineScope) return false;
  const steps = ctx.steps;
  const lookdevSteps = steps.filter((s) => s.phaseId === 'phase_lookdev');
  const storyboardPlaceholderIdx = steps.findIndex((s) => s.taskId === 'pending_phase_storyboard_script');
  const hasCompletedScript = steps.some(
    (s) => s.tool === 'film.shooting_script' && s.status === 'completed'
  );
  const hasCompletedShot = steps.some(
    (s) =>
      (s.tool === 'film.shot_motion_prompt' || s.tool === 'film.shot_video') &&
      s.status === 'completed'
  );
  const lookdevAllDone =
    (lookdevSteps.length > 0 && lookdevSteps.every((s) => s.status === 'completed')) ||
    hasCompletedScript ||
    hasCompletedShot ||
    storyboardPlaceholderIdx >= 0;
  if (!lookdevAllDone) return false;

  const targetClips = getTargetStoryboardClipIds({
    projectId: ctx.projectId,
    targetClipIds: resolveTargetClipIds(ctx.projectId, ctx.planScope),
    onlyStale: ctx.planScope.onlyStale,
    staleMap: ctx.staleMap,
  });

  if (targetClips.length === 0) {
    if (storyboardPlaceholderIdx < 0) return false;
    // 无分幕时直接标记跳过进入阶段 4
    const next = [...steps];
    next[storyboardPlaceholderIdx] = { ...next[storyboardPlaceholderIdx], status: 'completed', durationMs: 1 };
    ctx.persistSteps(next);
    return true;
  }

  // 计划停在「分幕台本」：各目标幕的台本出齐即停，不展开镜头视频
  const stopAtShootingScript =
    stageExpansionStopTool(ctx.planScope, 'phase_storyboard') === 'film.shooting_script';

  if (await expandNextShotOfClips(ctx, stopAtShootingScript)) return true;
  return dispatchNextClipScript(ctx, targetClips);
}

/**
 * 3a. 对已完成台本的幕按镜头逐一展开：
 * 该幕已有镜头任务在 running/pending 就等；全终态则展开下一个未展开镜头。
 */
async function expandNextShotOfClips(
  ctx: PlanAdvanceContext,
  stopAtShootingScript: boolean
): Promise<boolean> {
  const steps = ctx.steps;

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (stopAtShootingScript) break;
    const isScriptAnchor = s.tool === 'film.shooting_script' && s.status === 'completed';
    const isShotAnchor =
      (s.tool === 'film.shot_motion_prompt' || s.tool === 'film.shot_video') &&
      s.status === 'completed';
    if (!isScriptAnchor && !isShotAnchor) continue;
    const clipId = clipIdOfStep(s);
    if (!clipId) continue;

    // 收集该幕已展开的所有 shot 步骤
    const clipShotSteps = steps.filter(
      (other) =>
        (other.tool === 'film.shot_motion_prompt' || other.tool === 'film.shot_video') &&
        clipIdOfStep(other) === clipId
    );

    // 该幕有任务仍在 running/pending，等待收敛
    const clipHasActive = clipShotSteps.some(
      (cs) => cs.status === 'running' || (cs.status === 'pending' && !isPlaceholderTaskId(cs.taskId))
    );
    if (clipHasActive) return true;

    // 已展开的 shotId 集合（优先读 step.artifactRef.shotId，兜底查 TaskStore，避免重载后重复展开）
    const dispatchedShotIds = new Set<string>(
      clipShotSteps
        .filter((cs) => cs.tool === 'film.shot_video')
        .map(
          (cs) =>
            (cs.artifactRef as any)?.shotId ||
            ((taskStore.getTask(cs.taskId)?.input as any)?.shotId as string | undefined)
        )
        .filter((id): id is string => Boolean(id))
    );

    // 找第一个未展开、且未跳过（onlyStale 条件）的镜头
    const nextShot = getClipShots(ctx.projectId, clipId).find((shot) => {
      const shotId = shot?.shotId;
      if (!shotId || dispatchedShotIds.has(shotId)) return false;
      if (ctx.planScope.targetShotIds?.length && !ctx.planScope.targetShotIds.includes(shotId)) return false;
      if (ctx.planScope.onlyStale && shot.videoUrl && !ctx.staleMap?.clips?.[clipId]) return false;
      return true;
    });
    if (!nextShot) continue;

    const shotSteps = await expandNextShotStep({
      projectId: ctx.projectId,
      sessionId: ctx.sessionId,
      messageId: ctx.message.id,
      parentTaskId: ctx.parentTaskId,
      clipId,
      shotId: nextShot.shotId,
      shotTitle: nextShot.title,
    });
    if (shotSteps.length === 0) continue;

    // 锚点本身可能是镜头步骤：前面已保留的不再重复插入，避免 motion/video 出现两份
    const keptBefore = new Set(steps.slice(0, i + 1).map((step) => step.taskId));
    const next = [
      ...steps.slice(0, i + 1),
      ...clipShotSteps.filter((cs) => !keptBefore.has(cs.taskId)), // 已展开的同幕镜头
      ...shotSteps, // 追加新展开的一个镜头
      ...steps.slice(i + 1).filter(
        (other) =>
          !(
            (other.tool === 'film.shot_motion_prompt' || other.tool === 'film.shot_video') &&
            clipIdOfStep(other) === clipId
          )
      ),
    ];
    ctx.persistSteps(next);
    return true;
  }

  return false;
}

/** 3b. 已派发的幕全部收工后，派发下一幕的摄制台本 */
async function dispatchNextClipScript(
  ctx: PlanAdvanceContext,
  targetClips: string[]
): Promise<boolean> {
  const steps = ctx.steps;
  const dispatchedClipIds = new Set(
    steps
      .filter(
        (s) =>
          s.tool === 'film.shooting_script' ||
          s.tool === 'film.shot_motion_prompt' ||
          s.tool === 'film.shot_video'
      )
      .map((s) => clipIdOfStep(s))
      .filter((id): id is string => Boolean(id))
  );
  // 已派发幕中只要还有 shot_video 在跑，就不急着开下一幕
  const anyClipShotActive = steps.some(
    (s) =>
      s.tool === 'film.shot_video' &&
      (s.status === 'running' || (s.status === 'pending' && !isPlaceholderTaskId(s.taskId)))
  );
  if (anyClipShotActive) return true;

  const nextClipId = targetClips.find((cid) => !dispatchedClipIds.has(cid));
  if (!nextClipId) return false;

  const nextSbSteps = await expandStoryboardPhaseSteps({
    projectId: ctx.projectId,
    sessionId: ctx.sessionId,
    messageId: ctx.message.id,
    parentTaskId: ctx.parentTaskId,
    targetClipIds: [nextClipId],
    onlyStale: ctx.planScope.onlyStale,
    staleMap: ctx.staleMap,
  });
  if (nextSbSteps.length === 0) return false;

  const storyboardPlaceholderIdx = steps.findIndex(
    (s) => s.taskId === 'pending_phase_storyboard_script'
  );
  if (storyboardPlaceholderIdx >= 0) {
    ctx.persistSteps([
      ...steps.slice(0, storyboardPlaceholderIdx),
      ...nextSbSteps,
      ...steps.slice(storyboardPlaceholderIdx + 1),
    ]);
    return true;
  }

  let insertIdx = steps.length;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].phaseId === 'phase_storyboard') {
      insertIdx = i + 1;
      break;
    }
  }
  ctx.persistSteps([
    ...steps.slice(0, insertIdx),
    ...nextSbSteps,
    ...steps.slice(insertIdx),
  ]);
  return true;
}

/** ④ 分镜（台本 + 镜头视频）全部完成 → 派发游戏 PRD 与游戏总装 */
export async function expandGameAssemblyStage(ctx: PlanAdvanceContext): Promise<boolean> {
  // 前面的阶段可能刚 persistSteps 过，这里按落盘后的最新计划判定
  const latestSteps = hydratePlanSteps(
    ctx.session.getMessages().find((m) => m.id === ctx.message.id)?.planSteps || ctx.steps
  );
  const sbSteps = latestSteps.filter((s) => s.phaseId === 'phase_storyboard');
  const sbAllDone = sbSteps.length > 0 && sbSteps.every((s) => s.status === 'completed');
  const gamePlaceholderIdx = latestSteps.findIndex((s) => s.taskId === 'pending_phase_game_assembly');
  if (!sbAllDone || gamePlaceholderIdx < 0) return false;

  const gameSteps = await expandGameAssemblyPhaseSteps({
    projectId: ctx.projectId,
    sessionId: ctx.sessionId,
    messageId: ctx.message.id,
    parentTaskId: ctx.parentTaskId,
    stopAfter: stageExpansionStopTool(ctx.planScope, 'phase_game'),
  });
  ctx.persistSteps([
    ...latestSteps.slice(0, gamePlaceholderIdx),
    ...gameSteps,
    ...latestSteps.slice(gamePlaceholderIdx + 1),
  ]);
  return true;
}
