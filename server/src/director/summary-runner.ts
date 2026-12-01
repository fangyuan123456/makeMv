import { taskStore } from '../task-engine/index.js';
import type { TaskRecord } from '../task-engine/types.js';
import { AgentSessionStore, computePlanAggregate, resolvePlanStopTool } from './session-store.js';
import type {
  AgentFocusContext,
  ConversationMessage,
  PlanStepRecord,
  RoutedAgentRole,
} from './types.js';

export interface SummaryStreamEvent {
  projectId: string;
  sessionId: string;
  messageId: string;
  type: 'start' | 'snapshot' | 'chunk' | 'done' | 'error';
  text?: string;
  offset?: number;
  error?: string;
}

interface ActiveSummary {
  projectId: string;
  sessionId: string;
  messageId: string;
  text: string;
  pending: string;
  timer?: ReturnType<typeof setTimeout>;
}

class SummaryEventHub {
  private readonly active = new Map<string, ActiveSummary>();
  private readonly listeners = new Set<(event: SummaryStreamEvent) => void>();

  private key(projectId: string, sessionId: string, messageId: string): string {
    return `${projectId}\0${sessionId}\0${messageId}`;
  }

  private emit(event: SummaryStreamEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        console.warn('[SummaryEventHub] 复盘事件订阅者写入失败:', err);
      }
    }
  }

  public subscribe(listener: (event: SummaryStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public snapshots(projectId: string): SummaryStreamEvent[] {
    return [...this.active.values()]
      .filter((summary) => summary.projectId === projectId)
      .map(({ sessionId, messageId, text }) => ({
        projectId,
        sessionId,
        messageId,
        type: 'snapshot',
        text,
      }));
  }

  public begin(projectId: string, sessionId: string, messageId: string): void {
    const summary: ActiveSummary = { projectId, sessionId, messageId, text: '', pending: '' };
    this.active.set(this.key(projectId, sessionId, messageId), summary);
    this.emit({ projectId, sessionId, messageId, type: 'start' });
  }

  public append(projectId: string, sessionId: string, messageId: string, chunk: string): void {
    const summary = this.active.get(this.key(projectId, sessionId, messageId));
    if (!summary || !chunk) return;
    summary.text += chunk;
    summary.pending += chunk;
    if (!summary.timer) summary.timer = setTimeout(() => this.flush(summary), 50);
  }

  private flush(summary: ActiveSummary): void {
    if (summary.timer) clearTimeout(summary.timer);
    summary.timer = undefined;
    if (!summary.pending) return;
    const text = summary.pending;
    const offset = summary.text.length - text.length;
    summary.pending = '';
    this.emit({
      projectId: summary.projectId,
      sessionId: summary.sessionId,
      messageId: summary.messageId,
      type: 'chunk',
      text,
      offset,
    });
  }

  public finish(projectId: string, sessionId: string, messageId: string): void {
    const key = this.key(projectId, sessionId, messageId);
    const summary = this.active.get(key);
    if (!summary) return;
    this.flush(summary);
    this.active.delete(key);
    this.emit({ projectId, sessionId, messageId, type: 'done' });
  }

  public fail(projectId: string, sessionId: string, messageId: string, error: string): void {
    const key = this.key(projectId, sessionId, messageId);
    const summary = this.active.get(key);
    if (!summary) return;
    this.flush(summary);
    this.active.delete(key);
    this.emit({ projectId, sessionId, messageId, type: 'error', error });
  }
}

export const summaryEvents = new SummaryEventHub();

export interface PlanSummaryStepInput {
  title: string;
  tool: string;
  status: string;
  durationMs?: number;
  error?: string;
}

export function buildPostPlanPrompt(
  planTitle: string,
  steps: PlanSummaryStepInput[],
  options?: {
    paused?: boolean;
    /** 原计划的停点工序；缺省时退回用阶段名描述 */
    stopAfter?: string;
    endPhase?: string;
    remainingPhaseTitles?: string[];
  }
): string {
  const succeeded = steps.filter((s) => s.status === 'completed');
  const failed = steps.filter((s) => s.status === 'failed');
  const cancelled = steps.filter((s) => s.status === 'cancelled');
  const lines = steps.map((s, i) => {
    const sec = s.durationMs ? ` (${(s.durationMs / 1000).toFixed(1)}s)` : '';
    const statusText =
      s.status === 'completed'
        ? `完成${sec}`
        : s.status === 'failed'
        ? `失败: ${s.error || '未知错误'}`
        : s.status === 'cancelled'
        ? '已取消'
        : s.status;
    return `${i + 1}. ${s.title} [${statusText}]`;
  });

  if (options?.paused) {
    return `【制片计划已手动停止】多步计划【${planTitle}】已被创作者手动停止（已完成 ${succeeded.length}/${steps.length}，已取消 ${cancelled.length}，失败 ${failed.length}）：
${lines.join('\n')}
请核对当前最新项目资产，用简练清晰的中文向创作者做停机复盘：明确说明已完成什么、停在哪个阶段、有哪些问题或未完成项。
【行动约束】：本次为创作者主动停止，必须调用 emit_director_intent(action: "chat_only", ...) 仅做现状汇报，严禁擅自抛出新的待审计划卡，等待创作者下一步指令。`;
  }

  const continuationHint =
    failed.length > 0 && (options?.endPhase || (options?.remainingPhaseTitles && options.remainingPhaseTitles.length > 0))
      ? `\n【续跑范围要求】：原计划停在工序 ${options.stopAfter || options.endPhase || '后续阶段'}（后续阶段：${(options.remainingPhaseTitles || []).join(' → ') || '原计划剩余阶段'}）。本次提出的修复提案必须包含「报错修复步骤 + 上述原计划后续所有阶段」，并在 planScope.stopAfter 填 "${options.stopAfter || options.endPhase || 'game'}"，不要只提单步修复而丢掉后续阶段！`
      : '';

  const actionRule =
    failed.length > 0
      ? `【失败修复提案要求】：存在失败步骤，必须明确指出失败原因，并直接调用 emit_director_intent(action: "propose", ...) 抛出「报错修复 + 原计划后续所有阶段」的新待审计划卡供创作者一键批准（reply 中说明“方案卡片已生成，请审阅授权”）。${continuationHint}`
      : `【通用行动提案（提议即卡片）】：若计划执行后产生了新的下游待处理工序或遗留脏数据，必须直接调用 emit_director_intent(action: "propose", ...) 抛出下一步待审方案卡片供一键批准。面向创作者的发言（reply）必须明确说明“方案卡片已生成，请审阅授权”，严禁用“我建议/是否需要”等商量式反问句推卸卡片事实；若全链路已收敛则出具 chat_only。`;

  return `【制片计划执行完毕】多步计划【${planTitle}】已全部结束（成功 ${succeeded.length}/${steps.length}，失败 ${failed.length}，取消 ${cancelled.length}）：
${lines.join('\n')}
请核对当前最新项目资产，用简练清晰的中文向创作者做整体汇总复盘（说明完成了什么、哪里有问题）。仅报告任务记录支持的状态和产物；本轮未提供生成图片或视频，不得评价实际画面或声称已完成视觉验收。区分成功、失败和取消，不将计划结束等同于全部成功。
${actionRule}`;
}

export function buildPlanSummaryFallback(
  planTitle: string,
  steps: PlanSummaryStepInput[]
): string {
  const succeeded = steps.filter((s) => s.status === 'completed');
  const failed = steps.filter((s) => s.status === 'failed');
  const cancelled = steps.filter((s) => s.status === 'cancelled');

  const lines = steps.map((s, i) => {
    const sec = s.durationMs ? ` (${(s.durationMs / 1000).toFixed(1)}s)` : '';
    const statusText =
      s.status === 'completed'
        ? `✓ 已完成${sec}`
        : s.status === 'failed'
        ? `✕ 失败: ${s.error || '执行异常'}`
        : s.status === 'cancelled'
        ? '⏹ 已取消'
        : s.status;
    return `${i + 1}. **${s.title}** · ${statusText}`;
  });

  let conclusion = `【${planTitle}】执行完毕：成功 ${succeeded.length}/${steps.length} 项`;
  if (failed.length > 0) conclusion += `，失败 ${failed.length} 项`;
  if (cancelled.length > 0) conclusion += `，取消 ${cancelled.length} 项`;
  conclusion += '。';

  if (failed.length > 0) {
    conclusion += '\n\n部分工序执行受阻，请根据上方清单排查原因，可直接点击单步旁边的【重试】或告知我重新编排。';
  } else {
    conclusion += '\n\n全量资产已完成物理落盘并与工程黑板完成同步，可继续推进后续工序。';
  }

  return `${conclusion}\n\n${lines.join('\n')}`;
}

export interface SummaryDelegate {
  runSummaryStream(params: {
    projectId: string;
    sessionId: string;
    clipId?: string;
    message: string;
    targetMessageId: string;
    routedAgent?: RoutedAgentRole;
    focus?: AgentFocusContext;
    onTextChunk: (chunk: string) => void;
  }): Promise<void>;
  getPostTaskPrompt(projectId: string, sessionId: string, clipId: string | undefined, task: TaskRecord, title: string): string;
}

let activeSummaryDelegate: SummaryDelegate | null = null;

export function registerSummaryDelegate(delegate: SummaryDelegate): void {
  activeSummaryDelegate = delegate;
}

async function resolveSummaryDelegate(): Promise<SummaryDelegate | null> {
  if (activeSummaryDelegate) return activeSummaryDelegate;
  await import('./director.js');
  return activeSummaryDelegate;
}

const summariesInFlight = new Set<string>();

function isPlaceholderTaskId(taskId?: string): boolean {
  return Boolean(taskId && taskId.startsWith('pending_phase_'));
}

/**
 * 是否仍在等待服务重启自动重跑。口径必须与 TaskStore.listRestartRecoverableTasks 一致：
 * recoveryAttempts 已达上限的任务不会再被恢复，应按真实状态视为终态，否则复盘会永远卡在 pending。
 */
function isRestartPending(live: TaskRecord): boolean {
  return live.recovery === 'restart' && (live.recoveryAttempts || 0) < 1;
}

export function isPlanStepTerminal(status?: string, taskId?: string): boolean {
  if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') {
    return false;
  }
  if (!taskId) return true;
  const live = taskStore.getLatestTask(taskId) || taskStore.getTask(taskId);
  if (!live) return true;
  if (isRestartPending(live)) return false;
  if (live.taskId !== taskId) {
    return live.status === 'completed' || live.status === 'failed' || live.status === 'cancelled';
  }
  return true;
}

export function hydratePlanSteps(
  planSteps: PlanStepRecord[],
  masterPlanStopped: boolean = false
): PlanStepRecord[] {
  return planSteps.map((step) => {
    if (isPlaceholderTaskId(step.taskId)) {
      return {
        ...step,
        status: masterPlanStopped ? ('cancelled' as const) : (step.status || ('pending' as const)),
      };
    }
    const live = taskStore.getLatestTask(step.taskId) || taskStore.getTask(step.taskId);
    if (!live) return step;
    const effectiveStatus = isRestartPending(live) ? 'pending' : live.status;
    return {
      ...step,
      taskId: live.taskId,
      status: effectiveStatus,
      progress: live.progress ?? step.progress,
      durationMs: live.durationMs ?? step.durationMs,
      error: live.error ?? step.error,
    };
  });
}

function getMessageInStore(
  projectId: string,
  sessionId: string,
  messageId: string
): { store: AgentSessionStore; message?: ConversationMessage } {
  const store = new AgentSessionStore(projectId, sessionId);
  const message = store.getMessages().find((item) => item.id === messageId);
  return { store, message };
}

export async function ensureSingleTaskSummary(task: TaskRecord): Promise<void> {
  const context = (task.input as any)?.__chatContext;
  const isTerminal = task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled';
  if (!isTerminal || !context?.sessionId || !context?.messageId) return;
  const delegate = await resolveSummaryDelegate();
  if (!delegate) return;

  const inflightKey = `${task.projectId}:${context.sessionId}:${context.messageId}`;
  if (summariesInFlight.has(inflightKey)) return;

  const { store, message } = getMessageInStore(task.projectId, context.sessionId, context.messageId);
  if (
    !message ||
    message.taskId !== task.taskId ||
    message.metadata?.summaryStatus === 'completed' ||
    !message.metadata?.summaryStatus
  ) {
    return;
  }
  if (message.postSummarySpeech) {
    store.updateMessage(message.id, { metadata: { ...message.metadata, summaryStatus: 'completed' } });
    return;
  }

  summariesInFlight.add(inflightKey);
  store.updateMessage(message.id, {
    metadata: { ...message.metadata, summaryStatus: 'running' },
  });
  summaryEvents.begin(task.projectId, context.sessionId, message.id);

  try {
    const taskInput = (task.input as any) || {};
    const targetShotId = taskInput.shotId;
    const targetEntityId = taskInput.targetId;
    const focusTarget = targetShotId
      ? { kind: 'shot', id: targetShotId, label: `镜头 ${targetShotId}` }
      : targetEntityId
      ? { kind: taskInput.targetKind || 'entity', id: targetEntityId, label: taskInput.name || String(targetEntityId) }
      : undefined;

    await delegate.runSummaryStream({
      projectId: task.projectId,
      sessionId: context.sessionId,
      clipId: message.clipId,
      message: delegate.getPostTaskPrompt(
        task.projectId,
        context.sessionId,
        message.clipId,
        task,
        message.taskTitle || task.toolName
      ),
      targetMessageId: message.id,
      routedAgent: message.routedAgent,
      focus: focusTarget ? { location: context.sessionId, target: focusTarget } : undefined,
      onTextChunk: (chunk) => summaryEvents.append(task.projectId, context.sessionId, message.id, chunk),
    });

    const current = store.getMessages().find((item) => item.id === message.id);
    if (current?.postSummarySpeech) {
      store.updateMessage(message.id, {
        metadata: { ...current.metadata, summaryStatus: 'completed' },
      });
      summaryEvents.finish(task.projectId, context.sessionId, message.id);
    } else {
      const fallbackSummary = `工序【${message.taskTitle || task.toolName}】已物理落盘并水合至项目资产黑板。`;
      store.updateMessage(message.id, {
        postSummarySpeech: fallbackSummary,
        metadata: { ...current?.metadata, summaryStatus: 'completed' },
      });
      summaryEvents.append(task.projectId, context.sessionId, message.id, fallbackSummary);
      summaryEvents.finish(task.projectId, context.sessionId, message.id);
    }
  } catch (err: any) {
    const current = store.getMessages().find((item) => item.id === message.id);
    store.updateMessage(message.id, {
      metadata: { ...current?.metadata, summaryStatus: 'failed', summaryError: err?.message || String(err) },
    });
    summaryEvents.fail(task.projectId, context.sessionId, message.id, err?.message || String(err));
    console.error(`[ChatWorkflow] 任务 ${task.taskId} 复盘失败:`, err);
  } finally {
    summariesInFlight.delete(inflightKey);
  }
}

export async function ensurePlanSummary(
  projectId: string,
  sessionId: string,
  messageId: string
): Promise<void> {
  const delegate = await resolveSummaryDelegate();
  if (!delegate) return;
  const inflightKey = `${projectId}:${sessionId}:${messageId}`;
  if (summariesInFlight.has(inflightKey)) return;

  const { store, message } = getMessageInStore(projectId, sessionId, messageId);
  if (!message || !Array.isArray(message.planSteps) || message.planSteps.length === 0) return;
  if (
    message.metadata?.summaryStatus === 'completed' ||
    message.metadata?.summaryStatus === 'skipped' ||
    !message.metadata?.summaryStatus
  ) {
    return;
  }

  const hydratedSteps = hydratePlanSteps(message.planSteps, Boolean(message.metadata?.masterPlanStopped));
  if (!hydratedSteps.every((step) => isPlanStepTerminal(step.status, step.taskId))) {
    return;
  }

  const remainingPhaseTitles = Array.isArray(message.metadata?.planPhases)
    ? message.metadata.planPhases
        .filter((phase: any) =>
          hydratedSteps.some((s) => s.phaseId === phase.phaseId && s.status !== 'completed')
        )
        .map((phase: any) => phase.phaseTitle || phase.phaseId)
    : undefined;

  summariesInFlight.add(inflightKey);
  store.updateMessage(message.id, {
    planSteps: hydratedSteps,
    ...computePlanAggregate(hydratedSteps),
    metadata: { ...message.metadata, summaryStatus: 'running' },
  });
  summaryEvents.begin(projectId, sessionId, message.id);

  try {
    await delegate.runSummaryStream({
      projectId,
      sessionId,
      clipId: message.clipId,
      message: buildPostPlanPrompt(
        message.taskTitle || '制片执行计划',
        hydratedSteps,
        {
          paused: Boolean(message.metadata?.masterPlanPaused),
          stopAfter: resolvePlanStopTool(message.metadata?.planScope),
          endPhase: message.metadata?.planScope?.endPhase,
          remainingPhaseTitles,
        }
      ),
      targetMessageId: message.id,
      routedAgent: message.routedAgent,
      onTextChunk: (chunk) => summaryEvents.append(projectId, sessionId, message.id, chunk),
    });

    const current = store.getMessages().find((item) => item.id === message.id);
    if (current?.postSummarySpeech) {
      store.updateMessage(message.id, {
        metadata: { ...current.metadata, summaryStatus: 'completed' },
      });
      summaryEvents.finish(projectId, sessionId, message.id);
    } else {
      const fallbackSummary = buildPlanSummaryFallback(
        message.taskTitle || '制片执行计划',
        hydratedSteps
      );
      store.updateMessage(message.id, {
        postSummarySpeech: fallbackSummary,
        metadata: { ...current?.metadata, summaryStatus: 'completed' },
      });
      summaryEvents.append(projectId, sessionId, message.id, fallbackSummary);
      summaryEvents.finish(projectId, sessionId, message.id);
    }
  } catch (err: any) {
    const current = store.getMessages().find((item) => item.id === message.id);
    store.updateMessage(message.id, {
      metadata: { ...current?.metadata, summaryStatus: 'failed', summaryError: err?.message || String(err) },
    });
    summaryEvents.fail(projectId, sessionId, message.id, err?.message || String(err));
    console.error(`[ChatWorkflow] Plan 消息 ${messageId} 汇总复盘失败:`, err);
  } finally {
    summariesInFlight.delete(inflightKey);
  }
}

export function recoverPendingSummaries(projectId: string, sessionId: string): void {
  const store = new AgentSessionStore(projectId, sessionId);
  for (const message of store.getMessages()) {
    const status = message.metadata?.summaryStatus;
    if (status !== 'pending' && status !== 'running') continue;
    if (Array.isArray(message.planSteps) && message.planSteps.length > 0) {
      const hydrated = hydratePlanSteps(message.planSteps, Boolean(message.metadata?.masterPlanStopped));
      if (hydrated.every((step) => isPlanStepTerminal(step.status, step.taskId))) {
        void ensurePlanSummary(projectId, sessionId, message.id);
      }
      continue;
    }
    if (message.taskId) {
      const task = taskStore.getLatestTask(message.taskId) || taskStore.getTask(message.taskId);
      if (task && (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled')) {
        void ensureSingleTaskSummary(task);
      }
    }
  }
}
