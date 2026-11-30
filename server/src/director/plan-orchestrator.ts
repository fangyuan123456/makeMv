/**
 * director/plan-orchestrator.ts
 * 联合制片计划编排与跨阶段推进引擎。
 */

import { taskDispatcher, taskStore, partitionPlanWaves } from '../task-engine/index.js';
import type { TaskRecord } from '../task-engine/types.js';
import { computeProjectStaleMap } from '../project-store/freshness.js';
import { ProjectStore } from '../project-store/ProjectStore.js';
import { expandLookdevPhaseSteps } from './domains/lookdev.js';
import {
  expandStoryboardPhaseSteps,
  expandNextShotStep,
  getTargetStoryboardClipIds,
  getClipShots,
} from './domains/storyboard.js';
import { expandGameAssemblyPhaseSteps } from './domains/game-assembly.js';
import {
  buildTrailingPhasePlaceholders,
  findStageByTool,
  stageIndexOfPhase,
} from './pipeline-catalog.js';
import {
  AgentSessionStore,
  buildPlanPhasesPreview,
  buildPlanStepDescriptor,
  computePlanAggregate,
  resolvePlanStopTool,
} from './session-store.js';
import {
  ensurePlanSummary,
  ensureSingleTaskSummary,
  hydratePlanSteps,
  isPlanStepTerminal,
} from './summary-runner.js';
import type {
  ConversationMessage,
  ParsedIntentResult,
  PlanScope,
  PlanStepRecord,
  SessionActionIntent,
} from './types.js';

const masterPlanAdvancing = new Set<string>();

function isPlaceholderTaskId(taskId?: string): boolean {
  return Boolean(taskId && taskId.startsWith('pending_phase_'));
}

/** 范围里的幕序号在剧本落盘后才对应得到具体幕，这里做延迟解析；显式幕 id 优先 */
export function resolveTargetClipIds(projectId: string, scope?: PlanScope): string[] | undefined {
  if (scope?.targetClipIds && scope.targetClipIds.length > 0) return scope.targetClipIds;
  if (!scope?.targetActs || scope.targetActs.length === 0) return undefined;
  const allClips: Array<{ id: string }> =
    ProjectStore.getInstance().getProject(projectId)?.artifacts?.screenplay_json?.clips || [];
  const wanted = new Set(scope.targetActs);
  return allClips.filter((_clip, idx) => wanted.has(idx + 1)).map((clip) => clip.id);
}

function resolveSessionForMessage(
  projectId: string,
  sessionId: string,
  messageId: string
): { session: AgentSessionStore; message?: ConversationMessage } {
  const store = new AgentSessionStore(projectId, sessionId);
  const message = store.getMessages().find((item) => item.id === messageId);
  return { session: store, message };
}

/** 流水线阶段顺序、占位步骤统一由 pipeline-catalog 提供，这里保留出口供既有调用方与测试使用 */
export { buildTrailingPhasePlaceholders };

/** 本阶段要展开到的最后一道工序：计划停在本阶段内部时，停点之后的工序不派发 */
function stageExpansionStopTool(planScope: PlanScope, stagePhaseId: string): string | undefined {
  const stopTool = resolvePlanStopTool(planScope);
  return stopTool && findStageByTool(stopTool).phaseId === stagePhaseId ? stopTool : undefined;
}

/**
 * 计划到达停点后的收尾：停点之后的占位步骤与阶段骨架不属于本次范围，从计划里摘掉，
 * 让计划以「全部完成」收官（占位步骤的取消状态无法落盘，留着会被重新投影成待执行）。
 */
function finalizePlanAtStop(
  projectId: string,
  sessionId: string,
  messageId: string,
  stopTool: string
): boolean {
  const { session, message } = resolveSessionForMessage(projectId, sessionId, messageId);
  if (!message || !Array.isArray(message.planSteps)) return false;
  const stillActive = message.planSteps.some(
    (s) =>
      s.status === 'running' ||
      s.status === 'failed' ||
      (s.status === 'pending' && !isPlaceholderTaskId(s.taskId))
  );
  if (stillActive) return false;

  const stopStage = findStageByTool(stopTool);
  const stopIdx = stageIndexOfPhase(stopStage.phaseId);
  const stopToolIdx = stopStage.tools.findIndex((tool) => tool.tool === stopTool);
  const next = message.planSteps.filter(
    (step) => !isPlaceholderTaskId(step.taskId) || stageIndexOfPhase(step.phaseId) <= stopIdx
  );
  const planPhases = (Array.isArray(message.metadata?.planPhases) ? message.metadata.planPhases : [])
    .filter((phase: any) => stageIndexOfPhase(phase?.phaseId) <= stopIdx)
    .map((phase: any) =>
      phase?.phaseId === stopStage.phaseId && stopToolIdx >= 0
        ? { ...phase, tools: (phase.tools || []).slice(0, stopToolIdx + 1) }
        : phase
    );
  const reindexed = reindexSteps(next);
  const aggregate = computePlanAggregate(reindexed);
  session.updateMessage(message.id, {
    planSteps: reindexed,
    ...aggregate,
    ...(planPhases.length > 0 ? { metadata: { ...message.metadata, planPhases } } : {}),
  });
  if (message.taskId) taskDispatcher.syncPlanTaskAggregate(message.taskId, aggregate);
  return true;
}

export interface IntentDispatchSession {
  projectId: string;
  sessionId: string;
  getMessages(): ConversationMessage[];
  updateMessage(messageId: string, patch: Partial<ConversationMessage>): void;
}

export async function dispatchApprovedIntent(
  session: IntentDispatchSession,
  result: ParsedIntentResult,
): Promise<void> {
  const intent = result.intent as SessionActionIntent | null;
  if (intent?.action !== 'approve' || !result.messageId) return;

  try {
    const operations = intent.operations?.length
      ? intent.operations
      : intent.tool ? [{ tool: intent.tool, title: intent.title, params: intent.params }] : [];
    if (!operations.length) throw new Error('批准意图缺少目标工具');

    const parentMessage = session.getMessages().find((m) => m.id === result.messageId);
    if (!parentMessage) throw new Error(`未找到批准目标消息: ${result.messageId}`);

    // 联合制片计划书：planner.screenplay_writer 或从已暂停的联合计划中继续局部修改后接续剩余阶段
    const prevPausedMaster = [...session.getMessages()]
      .reverse()
      .find(
        (m) =>
          m.id !== parentMessage.id &&
          m.metadata?.masterPlan &&
          (m.metadata?.masterPlanPaused || m.metadata?.masterPlanStopped)
      );

    const hasMultiPhaseScope = Boolean(
      intent.planScope?.endPhase && intent.planScope.endPhase !== 'planner'
    );
    const hasExplicitPlanScope = Boolean(
      hasMultiPhaseScope ||
      intent.planScope?.onlyStale ||
      (intent.planScope?.targetClipIds && intent.planScope.targetClipIds.length > 0)
    );

    if (prevPausedMaster || hasExplicitPlanScope) {
      const planTask = taskDispatcher.createPlanTask({
        projectId: session.projectId,
        title: intent.title || '联合制片执行计划',
        totalSteps: operations.length,
        input: {
          projectId: session.projectId,
          __chatContext: { sessionId: session.sessionId, messageId: parentMessage.id },
        },
        idempotencyKey: `chat:${session.sessionId}:${result.messageId}:master_plan`,
      });
      const waves = partitionPlanWaves(session.projectId, operations);
      const newSteps: PlanStepRecord[] = [];
      let previousWaveTaskIds: string[] = [];

      for (const wave of waves) {
        const currentWaveTaskIds: string[] = [];
        for (const { index, operation } of wave) {
          const task = await taskDispatcher.dispatch({
            projectId: session.projectId,
            toolName: operation.tool,
            parentTaskId: planTask.taskId,
            input: {
              ...(operation.params || {}),
              projectId: session.projectId,
              __chatContext: {
                sessionId: session.sessionId,
                messageId: parentMessage.id,
                planStepIndex: index,
              },
            },
            idempotencyKey: `chat:${session.sessionId}:${result.messageId}:${index}`,
            ...(previousWaveTaskIds.length > 0 ? { dependsOnTaskIds: [...previousWaveTaskIds] } : {}),
          });
          const currentTask = taskStore.getTask(task.taskId) || task;
          currentWaveTaskIds.push(currentTask.taskId);
          if (index === 0) result.task = currentTask;
          const desc = buildPlanStepDescriptor(currentTask.toolName, (operation.params || {}) as Record<string, any>);
          newSteps.push({
            stepIndex: index,
            taskId: currentTask.taskId,
            tool: currentTask.toolName,
            title: operation.title || currentTask.toolName,
            status: currentTask.status,
            phaseId: desc.phaseId,
            phaseTitle: desc.phaseTitle,
            gate: desc.gate,
            artifactRef: desc.artifactRef,
            ...(currentTask.progress ? { progress: currentTask.progress } : {}),
            ...(currentTask.durationMs !== undefined ? { durationMs: currentTask.durationMs } : {}),
            ...(currentTask.error ? { error: currentTask.error } : {}),
          });
        }
        previousWaveTaskIds = currentWaveTaskIds;
      }

      const effectiveScope: PlanScope | undefined =
        intent.planScope || (prevPausedMaster?.metadata?.planScope as PlanScope | undefined);
      const targetPhaseId = newSteps[newSteps.length - 1]?.phaseId || 'phase_planner';
      const targetPhaseIdx = stageIndexOfPhase(targetPhaseId);
      const preservedSteps = prevPausedMaster?.planSteps
        ? hydratePlanSteps(prevPausedMaster.planSteps).filter((s) => {
            const idx = stageIndexOfPhase(s.phaseId);
            return idx >= 0 && idx < targetPhaseIdx && s.status === 'completed';
          })
        : [];
      const trailingPlaceholders = effectiveScope?.endPhase
        ? buildTrailingPhasePlaceholders(targetPhaseId, effectiveScope.endPhase)
        : [];
      const combinedSteps = reindexSteps([...preservedSteps, ...newSteps, ...trailingPlaceholders]);
      const aggregate = computePlanAggregate(combinedSteps);

      const planPhases =
        intent.planPhases ||
        (prevPausedMaster?.metadata?.planPhases as any) ||
        buildPlanPhasesPreview(newSteps[0]?.tool, effectiveScope?.endPhase);

      session.updateMessage(parentMessage.id, {
        taskId: planTask.taskId,
        taskTool: 'plan',
        taskTitle: intent.title || '联合制片执行计划',
        taskStatus: aggregate.taskStatus,
        taskProgress: aggregate.taskProgress,
        planSteps: combinedSteps,
        metadata: {
          ...parentMessage.metadata,
          masterPlan: true,
          ...(effectiveScope ? { planScope: effectiveScope } : {}),
          ...(planPhases ? { planPhases } : {}),
          summaryStatus: 'pending',
        },
      });
      taskDispatcher.syncPlanTaskAggregate(planTask.taskId, aggregate);
      if (newSteps.every((s) => s.status === 'completed')) {
        void advanceMasterPlanIfNeeded(session.projectId, session.sessionId, parentMessage.id);
      }
      return;
    }

    // 单步原子任务：保持轻量单卡结构
    if (operations.length === 1) {
      const operation = operations[0];
      const task = await taskDispatcher.dispatch({
        projectId: session.projectId,
        toolName: operation.tool,
        input: {
          ...(operation.params || {}),
          projectId: session.projectId,
          __chatContext: { sessionId: session.sessionId, messageId: parentMessage.id },
        },
        idempotencyKey: `chat:${session.sessionId}:${result.messageId}`,
      });
      const currentTask = taskStore.getTask(task.taskId) || task;
      if (parentMessage.taskId !== task.taskId) {
        session.updateMessage(parentMessage.id, {
          taskId: task.taskId,
          taskTool: task.toolName,
          taskTitle: operation.title || task.toolName,
          taskStatus: currentTask.status,
          taskProgress: currentTask.progress,
          metadata: {
            ...parentMessage.metadata,
            summaryStatus: currentTask.status === 'failed' || currentTask.status === 'cancelled' ? 'skipped' : 'pending',
          },
        });
      }
      result.task = currentTask;
      if (currentTask.status === 'completed') void ensureSingleTaskSummary(currentTask);
      return;
    }

    // 多步 Plan 容器：按 Wave 波次切分派发（同波次独立实体受控并发，跨波次通过 dependsOnTaskIds 严格串行接力）
    // 所有原子子 Task 通过 parentTaskId 挂载到同一父级 Plan Task，并收敛至同一条消息的 planSteps[]
    const planTask = taskDispatcher.createPlanTask({
      projectId: session.projectId,
      title: intent.title || `执行计划（共 ${operations.length} 步）`,
      totalSteps: operations.length,
      input: {
        projectId: session.projectId,
        __chatContext: { sessionId: session.sessionId, messageId: parentMessage.id },
      },
      idempotencyKey: `chat:${session.sessionId}:${result.messageId}:master_plan`,
    });
    const waves = partitionPlanWaves(session.projectId, operations);
    const planSteps: PlanStepRecord[] = [];
    let previousWaveTaskIds: string[] = [];

    for (const wave of waves) {
      const currentWaveTaskIds: string[] = [];
      for (const { index, operation } of wave) {
        const task = await taskDispatcher.dispatch({
          projectId: session.projectId,
          toolName: operation.tool,
          parentTaskId: planTask.taskId,
          input: {
            ...(operation.params || {}),
            projectId: session.projectId,
            __chatContext: {
              sessionId: session.sessionId,
              messageId: parentMessage.id,
              planStepIndex: index,
            },
          },
          idempotencyKey: `chat:${session.sessionId}:${result.messageId}:${index}`,
          ...(previousWaveTaskIds.length > 0 ? { dependsOnTaskIds: [...previousWaveTaskIds] } : {}),
        });
        const currentTask = taskStore.getTask(task.taskId) || task;
        currentWaveTaskIds.push(currentTask.taskId);
        if (index === 0) result.task = currentTask;
        const descriptor = buildPlanStepDescriptor(currentTask.toolName, (operation.params || {}) as Record<string, any>);
        planSteps.push({
          stepIndex: index,
          taskId: currentTask.taskId,
          tool: currentTask.toolName,
          title: operation.title || currentTask.toolName,
          status: currentTask.status,
          phaseId: descriptor.phaseId,
          phaseTitle: descriptor.phaseTitle,
          gate: descriptor.gate,
          artifactRef: descriptor.artifactRef,
          ...(currentTask.progress ? { progress: currentTask.progress } : {}),
          ...(currentTask.durationMs !== undefined ? { durationMs: currentTask.durationMs } : {}),
          ...(currentTask.error ? { error: currentTask.error } : {}),
        });
      }
      previousWaveTaskIds = currentWaveTaskIds;
    }

    const hydratedPlanSteps = hydratePlanSteps(planSteps);
    const aggregate = computePlanAggregate(hydratedPlanSteps);
    session.updateMessage(parentMessage.id, {
      taskId: planTask.taskId,
      taskTool: 'plan',
      taskTitle: intent.title || `执行计划（共 ${hydratedPlanSteps.length} 步）`,
      taskStatus: aggregate.taskStatus,
      taskProgress: aggregate.taskProgress,
      ...(aggregate.taskDurationMs !== undefined ? { taskDurationMs: aggregate.taskDurationMs } : {}),
      ...(aggregate.taskError ? { taskError: aggregate.taskError } : {}),
      planSteps: hydratedPlanSteps,
      metadata: {
        ...parentMessage.metadata,
        summaryStatus: 'pending',
      },
    });
    taskDispatcher.syncPlanTaskAggregate(planTask.taskId, aggregate);

    // 若派发循环期间已有前置步骤迅速失败，立刻执行下游依赖止损
    for (const step of hydratedPlanSteps) {
      if (step.status === 'failed') {
        const failedTask = taskStore.getTask(step.taskId);
        if (failedTask) {
          for (const candidate of hydratedPlanSteps) {
            if (shouldCancelDownstreamStep(failedTask, step, candidate)) {
              taskDispatcher.cancel(candidate.taskId);
            }
          }
        }
      }
    }

    const finalPlanSteps = hydratePlanSteps(hydratedPlanSteps);
    if (finalPlanSteps.every((step) => isPlanStepTerminal(step.status, step.taskId))) {
      void ensurePlanSummary(session.projectId, session.sessionId, parentMessage.id);
    }
  } catch (err: any) {
    result.dispatchError = err?.message || String(err);
    result.cleanText = `${result.cleanText}\n\n任务启动失败：${result.dispatchError}`;
    session.updateMessage(result.messageId, { content: result.cleanText, taskError: result.dispatchError });
  }
}

function shouldCancelDownstreamStep(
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

function reindexSteps(steps: PlanStepRecord[]): PlanStepRecord[] {
  return steps.map((step, idx) => ({ ...step, stepIndex: idx }));
}

async function advanceMasterPlanIfNeeded(
  projectId: string,
  sessionId: string,
  messageId: string
): Promise<boolean> {
  const lockKey = `${projectId}:${sessionId}:${messageId}`;
  if (masterPlanAdvancing.has(lockKey)) return true;
  masterPlanAdvancing.add(lockKey);

  try {
    const { session, message } = resolveSessionForMessage(projectId, sessionId, messageId);
    if (!message?.metadata?.masterPlan || message.metadata?.masterPlanStopped) return false;
    if (!Array.isArray(message.planSteps) || message.planSteps.length === 0) return false;

    const steps = hydratePlanSteps(message.planSteps);
    if (steps.some((s) => s.status === 'running' || (s.status === 'pending' && !isPlaceholderTaskId(s.taskId)))) {
      // 当前仍有活跃真实任务在跑，等待同波次收敛
      return true;
    }
    if (steps.some((s) => s.status === 'failed' || s.status === 'cancelled')) {
      return false;
    }

    const parentTaskId = message.taskId;
    const persistSteps = (nextSteps: PlanStepRecord[]) => {
      const reindexed = reindexSteps(nextSteps);
      const aggregate = computePlanAggregate(reindexed);
      session.updateMessage(message.id, {
        planSteps: reindexed,
        ...aggregate,
      });
      if (parentTaskId) {
        taskDispatcher.syncPlanTaskAggregate(parentTaskId, aggregate);
      }
      return reindexed;
    };

    const planScope = (message.metadata?.planScope || {}) as PlanScope;
    const staleMap = planScope.onlyStale ? computeProjectStaleMap(projectId) : null;

    // 停点：显式工序或阶段末尾工序的全部实例完成后，计划在此收官，不再向后推进
    const stopTool = resolvePlanStopTool(planScope);
    if (stopTool) {
      const stopSteps = steps.filter((s) => !isPlaceholderTaskId(s.taskId) && s.tool === stopTool);
      if (stopSteps.length > 0 && stopSteps.every((s) => s.status === 'completed')) {
        return finalizePlanAtStop(projectId, sessionId, messageId, stopTool) ? false : true;
      }
    }

    // 1. 阶段 1 剧本完成 -> 派发阶段 2a 资产清单提炼
    const manifestPlaceholderIdx = steps.findIndex((s) => s.taskId === 'pending_phase_lookdev_manifest');
    const plannerDone = steps.some((s) => s.phaseId === 'phase_planner' && s.status === 'completed');
    if (plannerDone && manifestPlaceholderIdx >= 0) {
      const task = await taskDispatcher.dispatch({
        projectId,
        toolName: 'film.asset_manifest',
        parentTaskId,
        input: {
          projectId,
          __chatContext: { sessionId, messageId: message.id, planStepIndex: manifestPlaceholderIdx },
        },
        idempotencyKey: `chat:${sessionId}:${message.id}:master:manifest`,
      });
      const live = taskStore.getTask(task.taskId) || task;
      const next = [...steps];
      next[manifestPlaceholderIdx] = {
        ...next[manifestPlaceholderIdx],
        taskId: live.taskId,
        status: live.status,
        ...(live.progress ? { progress: live.progress } : {}),
        ...(live.durationMs !== undefined ? { durationMs: live.durationMs } : {}),
        ...(live.error ? { error: live.error } : {}),
      };
      persistSteps(next);
      if (live.status !== 'completed') return true;
      return advanceMasterPlanIfNeeded(projectId, sessionId, messageId);
    }

    // 2. 资产清单完成 -> 动态展开所有实体规格 (Wave 1) + 定妆出图 (Wave 2)
    const manifestStepIdx = steps.findIndex((s) => s.tool === 'film.asset_manifest' && s.status === 'completed');
    const hasLookdevEntities = steps.some((s) => s.tool === 'film.entity_spec' || s.tool === 'film.lookdev');
    if (manifestStepIdx >= 0 && !hasLookdevEntities) {
      const expandedSteps = await expandLookdevPhaseSteps({
        projectId,
        sessionId,
        messageId: message.id,
        parentTaskId,
        onlyStale: planScope.onlyStale,
        staleMap,
        stopAfter: stageExpansionStopTool(planScope, 'phase_lookdev'),
      });
      if (expandedSteps.length > 0) {
        const next = [
          ...steps.slice(0, manifestStepIdx + 1),
          ...expandedSteps,
          ...steps.slice(manifestStepIdx + 1),
        ];
        persistSteps(next);
        return true;
      }
    }

    // 3. 阶段 2 定妆完成 -> 按幕逐一串行推进（第 N 幕台本 -> 第 N 幕全部分镜视频 -> 再进第 N+1 幕）
    const lookdevSteps = steps.filter((s) => s.phaseId === 'phase_lookdev');
    const lookdevAllDone = lookdevSteps.length > 0 && lookdevSteps.every((s) => s.status === 'completed');
    const storyboardPlaceholderIdx = steps.findIndex((s) => s.taskId === 'pending_phase_storyboard_script');
    if (lookdevAllDone) {
      const targetClips = getTargetStoryboardClipIds({
        projectId,
        targetClipIds: resolveTargetClipIds(projectId, planScope),
        onlyStale: planScope.onlyStale,
        staleMap,
      });
      // 计划停在「分幕台本」：各目标幕的台本出齐即停，不展开镜头视频
      const stopAtShootingScript = stageExpansionStopTool(planScope, 'phase_storyboard') === 'film.shooting_script';

      if (storyboardPlaceholderIdx >= 0 && targetClips.length === 0) {
        // 无分幕时直接标记跳过进入阶段 4
        const next = [...steps];
        next[storyboardPlaceholderIdx] = { ...next[storyboardPlaceholderIdx], status: 'completed', durationMs: 1 };
        persistSteps(next);
      } else if (targetClips.length > 0) {
        const getStepClipId = (s: PlanStepRecord): string | undefined =>
          (taskStore.getTask(s.taskId)?.input as any)?.clipId;

        // 3a. 对已完成台本的幕，按镜头逐一展开：
        //     - 若该幕已有 motion_prompt 或 video 任务正在 running/pending，等待收敛（不再展开）
        //     - 若该幕所有已展开镜头均已终态（completed/failed/cancelled），找到下一个未展开的镜头展开它
        for (let i = 0; i < steps.length; i++) {
          const s = steps[i];
          if (stopAtShootingScript) break;
          if (s.tool !== 'film.shooting_script' || s.status !== 'completed') continue;
          const clipId = getStepClipId(s);
          if (!clipId) continue;

          // 收集该幕已展开的所有 shot 步骤
          const clipShotSteps = steps.filter(
            (other) =>
              (other.tool === 'film.shot_motion_prompt' || other.tool === 'film.shot_video') &&
              getStepClipId(other) === clipId
          );

          // 该幕有任务仍在 running/pending，等待收敛
          const clipHasActive = clipShotSteps.some(
            (cs) => cs.status === 'running' || (cs.status === 'pending' && !isPlaceholderTaskId(cs.taskId))
          );
          if (clipHasActive) return true;

          // 读取该幕实际镜头列表，找到下一个未展开的镜头
          const allShots = getClipShots(projectId, clipId);

          // 已展开的 shotId 集合（以 video 步骤的 taskId 对应的 input.shotId 为准）
          const dispatchedShotIds = new Set<string>(
            clipShotSteps
              .filter((cs) => cs.tool === 'film.shot_video')
              .map((cs) => {
                const t = taskStore.getTask(cs.taskId);
                return (t?.input as any)?.shotId as string | undefined;
              })
              .filter((id): id is string => Boolean(id))
          );

          // 找第一个未展开、且未跳过（onlyStale 条件）的镜头
          const nextShot = allShots.find((shot) => {
            const shotId = shot?.shotId;
            if (!shotId || dispatchedShotIds.has(shotId)) return false;
            if (planScope.onlyStale && shot.videoUrl && !staleMap?.clips?.[clipId]) return false;
            return true;
          });

          if (nextShot) {
            const shotSteps = await expandNextShotStep({
              projectId,
              sessionId,
              messageId: message.id,
              parentTaskId,
              clipId,
              shotId: nextShot.shotId,
              shotTitle: nextShot.title,
            });
            if (shotSteps.length > 0) {
              const next = [
                ...steps.slice(0, i + 1),
                ...clipShotSteps, // 保留已存在的镜头步骤（已展开部分）
                ...shotSteps,     // 追加新展开的一个镜头
                ...steps.slice(i + 1).filter(
                  (other) =>
                    !(
                      (other.tool === 'film.shot_motion_prompt' || other.tool === 'film.shot_video') &&
                      getStepClipId(other) === clipId
                    )
                ),
              ];
              persistSteps(next);
              return true;
            }
          }
          // 该幕所有镜头已展开完毕，继续检查下一幕
        }

        // 3b. 若前面已派发的分幕的所有镜头视频均已完成，派发下一幕的摄制台本
        const dispatchedClipIds = new Set(
          steps
            .filter((s) => s.tool === 'film.shooting_script')
            .map((s) => getStepClipId(s))
            .filter((id): id is string => Boolean(id))
        );
        // 检查已派发幕中是否还有未完成的 shot_video（running/pending 或 completed 以外的活跃状态）
        const anyClipShotActive = steps.some(
          (s) =>
            s.tool === 'film.shot_video' &&
            (s.status === 'running' || (s.status === 'pending' && !isPlaceholderTaskId(s.taskId)))
        );
        if (anyClipShotActive) return true;

        const nextClipId = targetClips.find((cid) => !dispatchedClipIds.has(cid));
        if (nextClipId) {
          const nextSbSteps = await expandStoryboardPhaseSteps({
            projectId,
            sessionId,
            messageId: message.id,
            parentTaskId,
            targetClipIds: [nextClipId],
            onlyStale: planScope.onlyStale,
            staleMap,
          });
          if (nextSbSteps.length > 0) {
            if (storyboardPlaceholderIdx >= 0) {
              const next = [
                ...steps.slice(0, storyboardPlaceholderIdx),
                ...nextSbSteps,
                ...steps.slice(storyboardPlaceholderIdx + 1),
              ];
              persistSteps(next);
            } else {
              let insertIdx = steps.length;
              for (let i = steps.length - 1; i >= 0; i--) {
                if (steps[i].phaseId === 'phase_storyboard') {
                  insertIdx = i + 1;
                  break;
                }
              }
              const next = [
                ...steps.slice(0, insertIdx),
                ...nextSbSteps,
                ...steps.slice(insertIdx),
              ];
              persistSteps(next);
            }
            return true;
          }
        }
      }
    }

    // 4. 阶段 3 全部分镜（台本 + 镜头视频）完成 -> 派发阶段 4 游戏 PRD -> 游戏总装
    const latestSteps = hydratePlanSteps(
      resolveSessionForMessage(projectId, sessionId, messageId).message?.planSteps || steps
    );
    const sbSteps = latestSteps.filter((s) => s.phaseId === 'phase_storyboard');
    const sbAllDone = sbSteps.length > 0 && sbSteps.every((s) => s.status === 'completed');
    const gamePlaceholderIdx = latestSteps.findIndex((s) => s.taskId === 'pending_phase_game_assembly');
    if (sbAllDone && gamePlaceholderIdx >= 0) {
      const gameSteps = await expandGameAssemblyPhaseSteps({
        projectId,
        sessionId,
        messageId: message.id,
        parentTaskId,
        stopAfter: stageExpansionStopTool(planScope, 'phase_game'),
      });
      const next = [
        ...latestSteps.slice(0, gamePlaceholderIdx),
        ...gameSteps,
        ...latestSteps.slice(gamePlaceholderIdx + 1),
      ];
      persistSteps(next);
      return true;
    }

    return false;
  } finally {
    masterPlanAdvancing.delete(lockKey);
  }
}

export function pauseMasterPlan(
  projectId: string,
  sessionId: string,
  messageId: string
): boolean {
  const { session, message } = resolveSessionForMessage(projectId, sessionId, messageId);
  if (!message?.metadata?.masterPlan || !Array.isArray(message.planSteps)) return false;

  // 先落盘暂停与停止标记，保留 summaryStatus: 'pending' 以便后续自动执行停机复盘
  session.updateMessage(message.id, {
    metadata: {
      ...message.metadata,
      masterPlanStopped: true,
      masterPlanPaused: true,
      summaryStatus: 'pending',
    },
  });

  for (const step of message.planSteps) {
    if (!isPlaceholderTaskId(step.taskId)) {
      const live = taskStore.getLatestTask(step.taskId) || taskStore.getTask(step.taskId);
      if (live && (live.status === 'running' || live.status === 'pending')) {
        taskDispatcher.cancel(live.taskId);
      }
    }
  }

  const pausedSteps = hydratePlanSteps(message.planSteps, true).map((step) =>
    isPlaceholderTaskId(step.taskId)
      ? { ...step, status: 'cancelled' as const }
      : step.status === 'running' || step.status === 'pending'
      ? { ...step, status: 'cancelled' as const }
      : step
  );

  const aggregate = computePlanAggregate(pausedSteps);
  session.updateMessage(message.id, {
    planSteps: pausedSteps,
    ...aggregate,
    metadata: {
      ...message.metadata,
      masterPlanStopped: true,
      masterPlanPaused: true,
      summaryStatus: 'pending',
    },
  });
  if (message.taskId) {
    taskDispatcher.syncPlanTaskAggregate(message.taskId, aggregate);
  }
  void ensurePlanSummary(projectId, sessionId, message.id);
  return true;
}

/**
 * 外部手动写操作或单任务派发时，若当前项目存在仍在运行/排队的 masterPlan，先将其暂停并取消未完成任务，
 * 避免后台自动推进继续覆盖手动修改或基于旧版本生成下游资产。
 */
export function pauseActiveMasterPlanForProject(
  projectId: string,
  sessionId: string = AgentSessionStore.UNIFIED_SESSION_ID
): boolean {
  if (!projectId) return false;
  const store = new AgentSessionStore(projectId, sessionId);
  const latestMasterPlan = [...store.getMessages()]
    .reverse()
    .find(
      (m) =>
        m.metadata?.masterPlan &&
        !m.metadata?.masterPlanStopped &&
        Array.isArray(m.planSteps) &&
        m.planSteps.length > 0
    );
  if (!latestMasterPlan?.planSteps) return false;

  const steps = hydratePlanSteps(latestMasterPlan.planSteps);
  const hasActiveStep = steps.some((s) => s.status === 'running' || s.status === 'pending');
  if (!hasActiveStep) return false;

  return pauseMasterPlan(projectId, sessionId, latestMasterPlan.id);
}

export async function resumeMasterPlan(
  projectId: string,
  sessionId: string,
  messageId: string
): Promise<boolean> {
  const { session, message } = resolveSessionForMessage(projectId, sessionId, messageId);
  if (!message?.metadata?.masterPlan || !Array.isArray(message.planSteps)) return false;

  const currentSteps = hydratePlanSteps(message.planSteps);
  const resumedSteps: PlanStepRecord[] = [];
  const tag = Date.now();

  for (const step of currentSteps) {
    if (isPlaceholderTaskId(step.taskId)) {
      resumedSteps.push({ ...step, status: 'pending' });
      continue;
    }
    if (step.status === 'cancelled' || step.status === 'failed') {
      const oldTask = taskStore.getLatestTask(step.taskId) || taskStore.getTask(step.taskId);
      const cleanInput = { ...((oldTask?.input || {}) as Record<string, any>) };
      delete cleanInput.__idempotencyKey;
      const newTask = await taskDispatcher.dispatch({
        projectId,
        toolName: step.tool,
        parentTaskId: message.taskId,
        input: {
          ...cleanInput,
          projectId,
          __chatContext: { sessionId, messageId: message.id, planStepIndex: step.stepIndex },
        },
        idempotencyKey: `chat:${sessionId}:${message.id}:resume:${step.stepIndex}:${tag}`,
      });
      const live = taskStore.getTask(newTask.taskId) || newTask;
      resumedSteps.push({
        ...step,
        taskId: live.taskId,
        status: live.status,
        error: undefined,
      });
      continue;
    }
    resumedSteps.push(step);
  }

  const aggregate = computePlanAggregate(resumedSteps);
  session.updateMessage(message.id, {
    planSteps: resumedSteps,
    ...aggregate,
    metadata: {
      ...message.metadata,
      masterPlanStopped: false,
      masterPlanPaused: false,
    },
  });
  if (message.taskId) {
    taskDispatcher.syncPlanTaskAggregate(message.taskId, aggregate);
  }

  await advanceMasterPlanIfNeeded(projectId, sessionId, message.id);
  return true;
}

taskStore.onTaskEvent((event) => {
  if (event.toolName === 'director.master_plan') return;
  if (!isPlanStepTerminal(event.status, event.taskId)) return;
  const task = taskStore.getTask(event.taskId);
  if (!task) return;
  const context = (task.input as any)?.__chatContext;
  if (!context?.sessionId || !context?.messageId) return;

  const session = new AgentSessionStore(task.projectId, context.sessionId);
  const message = session.getMessages().find((item) => item.id === context.messageId);
  if (!message) return;

  // 多步 Plan 容器：跨工具依赖步骤前序失败时自动止损取消下游排队步，等全部子步骤终态后统一触发 1 次汇总复盘
  if (Array.isArray(message.planSteps) && message.planSteps.length > 0) {
    if (message.metadata?.masterPlan && (event.status === 'cancelled' || event.status === 'failed')) {
      const updatedSteps = hydratePlanSteps(message.planSteps, true).map((step) =>
        isPlaceholderTaskId(step.taskId) ? { ...step, status: 'cancelled' as const } : step
      );
      const aggregate = computePlanAggregate(updatedSteps);
      session.updateMessage(message.id, {
        planSteps: updatedSteps,
        ...aggregate,
        metadata: { ...message.metadata, masterPlanStopped: true },
      });
      if (message.taskId) {
        taskDispatcher.syncPlanTaskAggregate(message.taskId, aggregate);
      }
    } else if (message.taskId) {
      const hydrated = hydratePlanSteps(message.planSteps, Boolean(message.metadata?.masterPlanStopped));
      taskDispatcher.syncPlanTaskAggregate(message.taskId, computePlanAggregate(hydrated));
    }
    if (event.status === 'failed') {
      const live = taskStore.getLatestTask(task.taskId) || task;
      if (live.recovery !== 'restart' && live.status === 'failed') {
        const failedStep = message.planSteps.find((step) => step.taskId === task.taskId);
        if (failedStep) {
          for (const candidate of message.planSteps) {
            if (!isPlaceholderTaskId(candidate.taskId) && shouldCancelDownstreamStep(task, failedStep, candidate)) {
              taskDispatcher.cancel(candidate.taskId);
            }
          }
        }
      }
    }
    if (event.status === 'completed' && message.metadata?.masterPlan && !message.metadata?.masterPlanStopped) {
      void advanceMasterPlanIfNeeded(task.projectId, context.sessionId, message.id).then((advanced) => {
        if (!advanced) {
          void ensurePlanSummary(task.projectId, context.sessionId, message.id);
        }
      });
      return;
    }
    void ensurePlanSummary(task.projectId, context.sessionId, message.id);
    return;
  }

  // 单步任务：成功、失败、取消均触发复盘总结
  void ensureSingleTaskSummary(task);
});
