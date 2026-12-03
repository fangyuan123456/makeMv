/**
 * director/plan/plan-lifecycle.ts
 * 联合制片计划生命周期控制引擎：方案派发、推进调度、人工暂停/恢复与任务终态事件驱动。
 */

import { taskDispatcher, taskStore } from '../../task-engine/index.js';
import { computeProjectStaleMap } from '../../project-store/freshness.js';
import {
  buildPlanPhasesPreview,
  buildTrailingPhasePlaceholders,
  findStageByTool,
  stageIndexOfPhase,
} from './pipeline-catalog.js';
import { AgentSessionStore } from '../session/session-store.js';
import {
  buildPlanStepDescriptor,
  computePlanAggregate,
  hydratePlanSteps,
  isPlanStepTerminal,
  isPlaceholderTaskId,
} from './plan-steps.js';
import { ensurePlanSummary, ensureSingleTaskSummary } from '../session/summary-runner.js';
import { runCheckpointFollowUp } from './checkpoint-runner.js';
import {
  advanceStoryboardStage,
  dispatchManifestStage,
  dispatchPlanWaves,
  expandGameAssemblyStage,
  expandNextEntityStage,
  reindexSteps,
  resolveReachedStopTool,
  shouldCancelDownstreamStep,
  type PlanAdvanceContext,
} from './plan-expander.js';
import type {
  ConversationMessage,
  ParsedIntentResult,
  PlanScope,
  PlanStepRecord,
  SessionActionIntent,
} from '../types.js';

const masterPlanAdvancing = new Set<string>();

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

/** 计划到达停点后做收尾：若还有 followUps 检查点则移交 checkpoint-runner，否则收官。 */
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

  // 通用多轮检查点：当前停点还有后续目标时，暂存下一轮停点并把本轮计划封口，
  // 由 checkpoint-runner 带最新上下文再进一轮意图识别；没有后续目标才真正收官。
  const currentScope = message.metadata?.planScope as PlanScope | undefined;
  const nextStop = currentScope?.followUps?.[0];
  const nextScope: PlanScope | undefined = nextStop
    ? {
        ...currentScope,
        stopAfter: nextStop,
        endTool: nextStop,
        endPhase: findStageByTool(nextStop).endPhase,
        followUps: currentScope?.followUps?.slice(1) || [],
      }
    : undefined;
  const nextMetadata: Record<string, any> = {
    ...message.metadata,
    ...(planPhases.length > 0 ? { planPhases } : {}),
    ...(nextScope
      ? {
          planScope: nextScope,
          masterPlanStopped: true,
          followUpStatus: 'pending',
          summaryStatus: 'completed',
        }
      : {}),
  };

  session.updateMessage(message.id, {
    planSteps: reindexed,
    ...aggregate,
    metadata: nextMetadata,
  });
  if (message.taskId) taskDispatcher.syncPlanTaskAggregate(message.taskId, aggregate);
  if (nextScope) void runCheckpointFollowUp(projectId, sessionId, message.id, stopTool);
  return true;
}

export interface IntentDispatchSession {
  projectId: string;
  sessionId: string;
  getMessages(): ConversationMessage[];
  updateMessage(messageId: string, patch: Partial<ConversationMessage>): void;
}

/** 批准后派发所需的会话与解析结果：三种派发模式共用，避免各自重复取上下文 */
interface DispatchContext {
  session: IntentDispatchSession;
  result: ParsedIntentResult;
  resultMessageId: string;
  intent: SessionActionIntent;
  operations: NonNullable<SessionActionIntent['operations']>;
  parentMessage: ConversationMessage;
}

type PlanOperation = NonNullable<SessionActionIntent['operations']>[number];

/**
 * 批准后的落地点只有三种：接续/新建联合制片计划、单步原子任务、多步波次计划。
 * 本函数只做分支判定，具体派发各自成段。
 */
export async function dispatchApprovedIntent(
  session: IntentDispatchSession,
  result: ParsedIntentResult,
): Promise<void> {
  const intent = result.intent as SessionActionIntent | null;
  if (intent?.action !== 'approve' || !result.messageId) return;

  try {
    const operations: PlanOperation[] = intent.operations?.length
      ? intent.operations
      : intent.tool
      ? [{ tool: intent.tool, title: intent.title, params: intent.params }]
      : [];
    if (!operations.length) throw new Error('批准意图缺少目标工具');

    const parentMessage = session.getMessages().find((m) => m.id === result.messageId);
    if (!parentMessage) throw new Error(`未找到批准目标消息: ${result.messageId}`);

    const hasMultiPhaseScope = Boolean(
      intent.planScope?.endPhase && intent.planScope.endPhase !== 'planner'
    );
    const hasExplicitPlanScope = Boolean(
      hasMultiPhaseScope ||
      intent.planScope?.onlyStale ||
      (intent.planScope?.targetClipIds && intent.planScope.targetClipIds.length > 0)
    );

    const ctx: DispatchContext = {
      session,
      result,
      resultMessageId: result.messageId,
      intent,
      operations,
      parentMessage,
    };

    if (hasExplicitPlanScope) {
      await dispatchMasterPlan(ctx);
      return;
    }
    // 单步原子任务：保持轻量单卡结构
    if (operations.length === 1) {
      await dispatchSingleTask(ctx, operations[0]);
      return;
    }
    // 多步 Plan 容器：按 Wave 波次切分派发
    await dispatchWavePlan(ctx);
  } catch (err: any) {
    result.dispatchError = err?.message || String(err);
    result.cleanText = `${result.cleanText}\n\n任务启动失败：${result.dispatchError}`;
    session.updateMessage(result.messageId, { content: result.cleanText, taskError: result.dispatchError });
  }
}

/**
 * 联合制片计划：新建 Plan Task 并派出首批工序，同时把上一轮仍有效的已完成步骤继承过来，
 * 按有效 scope 补末尾阶段占位，最后把整份计划挂回触发它的那条消息。
 */
async function dispatchMasterPlan(ctx: DispatchContext): Promise<void> {
  const { session, intent, operations, parentMessage, resultMessageId } = ctx;

  // 检查点续写原卡片时复用原 parentMessage.taskId，确保「取消全部」能级联取消所有续跑子任务。
  const isContinuingSameCard = Boolean(
    Array.isArray(parentMessage.planSteps) && parentMessage.planSteps.length > 0
  );
  const planTaskId =
    isContinuingSameCard && parentMessage.taskId
      ? parentMessage.taskId
      : taskDispatcher.createPlanTask({
          projectId: session.projectId,
          title: intent.title || '联合制片执行计划',
          totalSteps: operations.length,
          input: {
            projectId: session.projectId,
            __chatContext: { sessionId: session.sessionId, messageId: parentMessage.id },
          },
          idempotencyKey: `chat:${session.sessionId}:${resultMessageId}:master_plan`,
        }).taskId;

  const existingCardSteps = isContinuingSameCard
    ? hydratePlanSteps(parentMessage.planSteps!).filter((s) => !s.taskId.startsWith('pending_phase_'))
    : [];

  const { steps: newSteps, firstTask } = await dispatchPlanWaves({
    projectId: session.projectId,
    sessionId: session.sessionId,
    parentMessageId: parentMessage.id,
    resultMessageId,
    planTaskId,
    stepOffset: existingCardSteps.length,
    operations,
  });
  if (firstTask) ctx.result.task = firstTask;

  const effectiveScope: PlanScope | undefined = intent.planScope;
  const targetPhaseId = newSteps[newSteps.length - 1]?.phaseId || 'phase_planner';
  const trailingPlaceholders = effectiveScope?.endPhase
    ? buildTrailingPhasePlaceholders(targetPhaseId, effectiveScope.endPhase)
    : [];
  const combinedSteps = reindexSteps([...existingCardSteps, ...newSteps, ...trailingPlaceholders]);
  const aggregate = computePlanAggregate(combinedSteps);

  const planPhases =
    (isContinuingSameCard ? (parentMessage.metadata?.planPhases as any) : undefined) ||
    intent.planPhases ||
    buildPlanPhasesPreview(newSteps[0]?.tool, effectiveScope?.endPhase);

  session.updateMessage(parentMessage.id, {
    taskId: planTaskId,
    taskTool: 'plan',
    taskTitle: (isContinuingSameCard && parentMessage.taskTitle) || intent.title || '联合制片执行计划',
    taskStatus: aggregate.taskStatus,
    taskProgress: aggregate.taskProgress,
    planSteps: combinedSteps,
    metadata: {
      ...parentMessage.metadata,
      masterPlan: true,
      masterPlanStopped: false,
      masterPlanPaused: false,
      ...(effectiveScope ? { planScope: effectiveScope } : {}),
      ...(planPhases ? { planPhases } : {}),
      summaryStatus: 'pending',
    },
  });
  taskDispatcher.syncPlanTaskAggregate(planTaskId, aggregate);
  if (newSteps.every((s) => s.status === 'completed')) {
    void advanceMasterPlanIfNeeded(session.projectId, session.sessionId, parentMessage.id);
  }
}

/** 单步原子任务：不建 Plan 容器，直接把结果挂到触发消息上 */
async function dispatchSingleTask(ctx: DispatchContext, operation: PlanOperation): Promise<void> {
  const { session, parentMessage, resultMessageId } = ctx;

  const task = await taskDispatcher.dispatch({
    projectId: session.projectId,
    toolName: operation.tool,
    input: {
      ...(operation.params || {}),
      projectId: session.projectId,
      __chatContext: { sessionId: session.sessionId, messageId: parentMessage.id },
    },
    idempotencyKey: `chat:${session.sessionId}:${resultMessageId}`,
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
  ctx.result.task = currentTask;
  if (currentTask.status === 'completed') void ensureSingleTaskSummary(currentTask);
}

/**
 * 多步波次计划：所有原子子 Task 通过 parentTaskId 挂到同一父级 Plan Task，
 * 并收敛到触发消息的 planSteps[]。派发循环期间若已有前置步骤迅速失败，立刻对下游止损。
 */
async function dispatchWavePlan(ctx: DispatchContext): Promise<void> {
  const { session, intent, operations, parentMessage, resultMessageId } = ctx;

  const planTask = taskDispatcher.createPlanTask({
    projectId: session.projectId,
    title: intent.title || `执行计划（共 ${operations.length} 步）`,
    totalSteps: operations.length,
    input: {
      projectId: session.projectId,
      __chatContext: { sessionId: session.sessionId, messageId: parentMessage.id },
    },
    idempotencyKey: `chat:${session.sessionId}:${resultMessageId}:master_plan`,
  });
  const { steps: planSteps, firstTask } = await dispatchPlanWaves({
    projectId: session.projectId,
    sessionId: session.sessionId,
    parentMessageId: parentMessage.id,
    resultMessageId,
    planTaskId: planTask.taskId,
    operations,
  });
  if (firstTask) ctx.result.task = firstTask;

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
}


/**
 * 联合制片计划跨阶段推进：由任务事件驱动，每次只把计划往前推一级就返回。
 * 返回 true 表示「有推进或需等待收敛，本轮到此为止」，false 表示「没有可推进的，计划已走到尽头」。
 *
 * 内部是一阶梯子，严格按流水线阶段顺序逐级尝试，前一级不适用才落到下一级：
 *   停点判定 → ① 资产清单 → ② 逐实体定妆 → ③ 逐幕分镜 → ④ 游戏装配
 */
export async function advanceMasterPlanIfNeeded(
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
    if (steps.some((s) => s.status === 'failed' || s.status === 'cancelled')) return false;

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
    const ctx: PlanAdvanceContext = {
      projectId,
      sessionId,
      session,
      message,
      parentTaskId,
      steps,
      planScope,
      staleMap: planScope.onlyStale ? computeProjectStaleMap(projectId) : null,
      persistSteps,
      advanceNext: () => advanceMasterPlanIfNeeded(projectId, sessionId, messageId),
    };

    // 停点：显式工序或阶段末尾工序的全部实例完成后，计划在此收官，不再向后推进
    const reachedStopTool = resolveReachedStopTool(ctx);
    if (reachedStopTool) {
      return finalizePlanAtStop(projectId, sessionId, messageId, reachedStopTool) ? false : true;
    }

    if (await dispatchManifestStage(ctx)) return true;
    if (await expandNextEntityStage(ctx)) return true;
    if (await advanceStoryboardStage(ctx)) return true;
    if (await expandGameAssemblyStage(ctx)) return true;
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

  // 已全部终态（completed/failed/cancelled）的历史计划无需暂停，更不能重置 summaryStatus 重跑停机复盘
  const currentSteps = hydratePlanSteps(message.planSteps);
  const hasActiveStep = currentSteps.some(
    (s) => s.status === 'running' || (s.status === 'pending' && !isPlaceholderTaskId(s.taskId))
  );
  if (!hasActiveStep) return false;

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
    step.status === 'running' || step.status === 'pending'
      ? { ...step, status: 'cancelled' as const }
      : step
  );

  const aggregate = computePlanAggregate(pausedSteps);
  session.updateMessage(message.id, {
    planSteps: pausedSteps,
    ...aggregate,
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
      const updatedSteps = hydratePlanSteps(message.planSteps, true);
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

