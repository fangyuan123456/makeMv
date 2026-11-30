import fs from 'node:fs';
import path from 'node:path';
import { getProjectDir } from '../project-store/artifact-fs.js';
import { atomicWriteJsonSync, safeReadJsonSync } from '../utils/atomicFile.js';
import { taskStore } from '../task-engine/task-store.js';
import type {
  ConversationMessage,
  PlanEndPhase,
  PlanPhasePreview,
  PlanStepArtifactRef,
  PlanStepRecord,
  RoutedAgentRole,
} from './types.js';

export const PHASE_PREVIEW_CATALOG: PlanPhasePreview[] = [
  {
    phaseId: 'phase_planner',
    phaseTitle: '阶段 1 · 互动全景剧本与拓扑',
    tools: [
      { tool: 'planner.screenplay_writer', label: '全景剧本与拓扑推演' },
    ],
  },
  {
    phaseId: 'phase_lookdev',
    phaseTitle: '阶段 2 · 全剧资产清单、规格与定妆',
    tools: [
      { tool: 'film.asset_manifest', label: '全剧资产清单提取' },
      { tool: 'film.entity_spec', label: '单实体视觉规格推演', dynamic: true },
      { tool: 'film.lookdev', label: '视觉资产定妆', dynamic: true },
    ],
  },
  {
    phaseId: 'phase_storyboard',
    phaseTitle: '阶段 3 · 分幕摄制台本与分镜',
    tools: [
      { tool: 'film.shooting_script', label: '分镜摄制台本', dynamic: true },
      { tool: 'film.shot_video', label: '视频生成', dynamic: true },
    ],
  },
  {
    phaseId: 'phase_game',
    phaseTitle: '阶段 4 · 互动游戏 PRD 与总装',
    tools: [
      { tool: 'game.prd', label: '互动游戏 PRD 规格' },
      { tool: 'game.assembly', label: '互动游戏总装' },
    ],
  },
];

const END_PHASE_ORDER: Record<PlanEndPhase, number> = {
  planner: 0,
  lookdev: 1,
  storyboard: 2,
  game: 3,
};

export function buildPlanPhasesPreview(
  startToolName?: string,
  endPhase?: PlanEndPhase
): PlanPhasePreview[] | undefined {
  if (!endPhase || endPhase === 'planner') return undefined;
  const startPhaseId = startToolName ? buildPlanStepDescriptor(startToolName).phaseId : 'phase_planner';
  const startIdx = Math.max(0, PHASE_PREVIEW_CATALOG.findIndex((p) => p.phaseId === startPhaseId));
  const endIdx = END_PHASE_ORDER[endPhase] ?? 3;
  if (endIdx <= startIdx) return undefined;
  return PHASE_PREVIEW_CATALOG.slice(startIdx, endIdx + 1);
}

/**
 * 关键算力/人工确认闸门配置表（SSOT）。
 * 默认留空：所有工序免手动确认直接进入 Plan-and-Execute 执行；
 * 后续如需在特定关键节点恢复手动确认卡，只需将对应工具名加入此集合即可（例如 'film.lookdev'、'film.shot_video'、'game.assembly'）。
 */
export const APPROVAL_GATE_TOOLS = new Set<string>([
  // 'film.lookdev',
  // 'film.shot_keyframe',
  // 'film.shot_video',
  // 'film.image_upscale',
  // 'game.assembly',
]);

export function requiresManualApproval(intent: any): boolean {
  if (!intent || typeof intent !== 'object') return false;
  if (APPROVAL_GATE_TOOLS.size === 0) return false;
  if (Array.isArray(intent.operations) && intent.operations.length > 0) {
    return intent.operations.some((op: any) => APPROVAL_GATE_TOOLS.has(op?.tool));
  }
  return typeof intent.tool === 'string' && APPROVAL_GATE_TOOLS.has(intent.tool);
}

export function buildPlanStepDescriptor(
  toolName: string,
  params: Record<string, any> = {}
): {
  phaseId: string;
  phaseTitle: string;
  gate: 'auto' | 'approval';
  artifactRef: PlanStepArtifactRef;
} {
  const gate: 'auto' | 'approval' = APPROVAL_GATE_TOOLS.has(toolName) ? 'approval' : 'auto';

  if (toolName.startsWith('planner.')) {
    return {
      phaseId: 'phase_planner',
      phaseTitle: '阶段 1 · 互动全景剧本',
      gate,
      artifactRef: {
        tab: 'planner',
        label: '查看剧本与拓扑',
        targetKind: 'screenplay',
      },
    };
  }

  if (
    toolName === 'film.asset_manifest' ||
    toolName === 'film.entity_spec' ||
    toolName === 'film.lookdev' ||
    toolName === 'film.image_upscale'
  ) {
    const targetKind =
      params.targetKind === 'character' || params.targetKind === 'location' || params.targetKind === 'item'
        ? params.targetKind
        : undefined;
    const targetId = typeof params.targetId === 'string' ? params.targetId : undefined;
    const label =
      toolName === 'film.asset_manifest'
        ? '查看资产清单'
        : toolName === 'film.entity_spec'
        ? '查看视觉规格'
        : toolName === 'film.image_upscale'
        ? '查看超分结果'
        : '查看定妆图';
    return {
      phaseId: 'phase_lookdev',
      phaseTitle: '阶段 2 · 视觉定妆工坊',
      gate,
      artifactRef: {
        tab: 'visual',
        label,
        ...(targetKind ? { targetKind } : {}),
        ...(targetId ? { targetId } : {}),
      },
    };
  }

  if (toolName === 'film.shooting_script' || toolName.startsWith('film.shot_')) {
    const clipId = typeof params.clipId === 'string' ? params.clipId : undefined;
    const shotId = typeof params.shotId === 'string' ? params.shotId : undefined;
    const label =
      toolName === 'film.shooting_script'
        ? '查看分幕台本'
        : shotId
        ? `定位到 ${shotId}`
        : '查看分镜';
    return {
      phaseId: 'phase_storyboard',
      phaseTitle: '阶段 3 · 分幕摄制与分镜',
      gate,
      artifactRef: {
        tab: 'visual',
        label,
        targetKind: toolName === 'film.shooting_script' ? 'clip' : 'shot',
        ...(clipId ? { clipId } : {}),
        ...(shotId ? { shotId } : {}),
      },
    };
  }

  return {
    phaseId: 'phase_game',
    phaseTitle: '阶段 4 · 互动游戏总装',
    gate,
    artifactRef: {
      tab: 'game',
      label: toolName === 'game.prd' ? '查看游戏 PRD' : '试玩互动成片',
      targetKind: toolName === 'game.prd' ? 'prd' : 'game',
    },
  };
}

export interface RouteMessageFilter {
  routedAgent?: RoutedAgentRole;
  clipId?: string;
  includeRouter?: boolean;
}

export class AgentSessionStore<TIntent = any> {
  public static readonly UNIFIED_SESSION_ID = 'director';

  private readonly projectId: string;
  private readonly filePath: string;

  constructor(projectId: string, sessionId: string = AgentSessionStore.UNIFIED_SESSION_ID) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(sessionId)) {
      throw new Error('非法会话 ID');
    }
    this.projectId = projectId;
    const chatDir = path.join(getProjectDir(projectId), 'chat');
    fs.mkdirSync(chatDir, { recursive: true });
    this.filePath = path.join(chatDir, `${sessionId}.json`);
    if (!fs.existsSync(this.filePath)) atomicWriteJsonSync(this.filePath, []);
  }

  public getMessages(): ConversationMessage<TIntent>[] {
    const data = safeReadJsonSync<ConversationMessage<TIntent>[]>(this.filePath);
    if (!Array.isArray(data)) return [];
    return this.hydrateMessagesWithTaskStore(data);
  }

  /**
   * 按路由标签投影过滤上下文：
   * - storyboard 若指定 clipId，则精确匹配同幕对话（以及未绑定 clipId 的全局分镜消息）；
   * - 其他专职 Agent 仅读取自身 routedAgent 标签的消息；
   * - 可选 includeRouter 以带入总控里程碑消息。
   */
  public getMessagesByRoute(filter: RouteMessageFilter): ConversationMessage<TIntent>[] {
    const all = this.getMessages();
    const { routedAgent, clipId, includeRouter = false } = filter;
    if (!routedAgent) return all;

    return all.filter((m) => {
      if (includeRouter && m.routedAgent === 'router') return true;
      if (m.routedAgent !== routedAgent) return false;
      if (routedAgent === 'storyboard' && clipId) {
        return !m.clipId || m.clipId === clipId;
      }
      return true;
    });
  }

  /**
   * 获取最近 N 条全局对话（供总导演上下文注入与历史回溯使用）
   */
  public getRecentGlobalMessages(limit = 4): ConversationMessage<TIntent>[] {
    const all = this.getMessages();
    if (limit <= 0) return [];
    return all.slice(-limit);
  }

  /** 任务状态只从 TaskStore 投影；磁盘消息只保存任务绑定与对话事实。 */
  private hydrateMessagesWithTaskStore(messages: ConversationMessage<TIntent>[]): ConversationMessage<TIntent>[] {
    return messages.map((m) => {
      const isHistoricalSuccess = Boolean(
        m.postSummarySpeech ||
        m.metadata?.summaryStatus === 'completed'
      );

      // 1. 多步 Plan 容器动态投影
      if (Array.isArray(m.planSteps) && m.planSteps.length > 0) {
        const updatedSteps = m.planSteps.map((step) => {
          if (step.taskId.startsWith('pending_phase_')) {
            return {
              ...step,
              status: m.metadata?.masterPlanStopped ? ('cancelled' as const) : (step.status || ('pending' as const)),
            };
          }
          let task = taskStore.getLatestTask(step.taskId);
          if (!task && isHistoricalSuccess) {
            // 历史事实自愈：若该 Plan 已完成收官复盘，说明步骤已成功执行，自愈补齐 TaskRecord
            task = {
              taskId: step.taskId,
              projectId: this.projectId,
              toolName: (step as any).toolName || 'film.plan_step',
              retryCount: 0,
              maxRetries: 2,
              status: 'completed',
              input: {},
              createdAt: Date.now() - 10000,
              completedAt: Date.now(),
              durationMs: 3000,
              progress: { current: 100, total: 100, percent: 100, message: '已完成' },
            };
            try {
              taskStore.saveTask(task);
            } catch {}
          }

          if (!task) {
            return {
              ...step,
              status: 'failed' as const,
              progress: undefined,
              durationMs: undefined,
              error: `任务记录缺失: ${step.taskId}`,
            };
          }

          const descriptor = buildPlanStepDescriptor(
            task.toolName || step.tool,
            ((task.input || {}) as Record<string, any>)
          );
          return {
            ...step,
            taskId: task.taskId,
            status: task.status,
            progress: task.progress,
            durationMs: task.durationMs,
            error: task.error,
            phaseId: step.phaseId || descriptor.phaseId,
            phaseTitle: step.phaseTitle || descriptor.phaseTitle,
            gate: step.gate || descriptor.gate,
            artifactRef: step.artifactRef || descriptor.artifactRef,
          };
        });

        const aggregate = computePlanAggregate(updatedSteps);
        const retried = updatedSteps.some((step, index) => step.taskId !== m.planSteps![index].taskId);
        return {
          ...m,
          ...(retried ? { metadata: { ...m.metadata, summaryStatus: 'pending' } } : {}),
          planSteps: updatedSteps,
          taskStatus: aggregate.taskStatus,
          taskProgress: aggregate.taskProgress,
          taskDurationMs: aggregate.taskDurationMs,
          taskError: aggregate.taskError,
        };
      }

      // 2. 单任务消息动态投影
      if (m.taskId) {
        let task = taskStore.getLatestTask(m.taskId);
        if (!task && isHistoricalSuccess) {
          // 历史事实自愈：若该单任务已有复盘结论或收官标记，说明已物理落盘成功，自愈补齐 TaskRecord
          task = {
            taskId: m.taskId,
            projectId: this.projectId,
            toolName: m.taskTool || 'planner.screenplay_writer',
            retryCount: 0,
            maxRetries: 2,
            status: 'completed',
            input: {},
            createdAt: Date.now() - 10000,
            completedAt: Date.now(),
            durationMs: 5000,
            progress: { current: 100, total: 100, percent: 100, message: '已完成' },
          };
          try {
            taskStore.saveTask(task);
          } catch {}
        }

        return {
          ...m,
          ...(task && task.taskId !== m.taskId
            ? { taskId: task.taskId, metadata: { ...m.metadata, summaryStatus: 'pending' } }
            : {}),
          taskStatus: task?.status || 'failed',
          taskProgress: task?.progress,
          taskDurationMs: task?.durationMs,
          taskError: task?.error || (!task ? `任务记录缺失: ${m.taskId}` : undefined),
        };
      }
      return m;
    });
  }

  public writeMessages(messages: ConversationMessage<TIntent>[]): void {
    atomicWriteJsonSync(this.filePath, stripTaskStateFromMessages(messages));
  }

  public appendMessage(
    record: Partial<ConversationMessage<TIntent>> & { role: 'user' | 'assistant' | 'system'; content: string },
    resolveProposals = false
  ): ConversationMessage<TIntent> {
    const messages = this.getMessages();
    if (resolveProposals) {
      const pending = [...messages].reverse().find((message) => message.proposal && !message.proposalResolved);
      if (pending) pending.proposalResolved = true;
    }
    // 状态机单一事实来源：发起新提案时，前序所有未决提案自动失效关闭，保证会话中最多只有一个活跃待审卡片
    if (record.proposal && !record.proposalResolved) {
      for (const message of messages) {
        if (message.proposal && !message.proposalResolved) {
          message.proposalResolved = true;
        }
      }
    }
    const entry: ConversationMessage<TIntent> = {
      id: record.id || `msg_${record.role}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      role: record.role,
      content: String(record.content || ''),
      ...(record.routedAgent ? { routedAgent: record.routedAgent } : {}),
      ...(record.clipId ? { clipId: record.clipId } : {}),
      ...(record.attachments?.length ? { attachments: record.attachments } : {}),
      createdAt: record.createdAt || new Date().toISOString(),
      ...(record.proposal !== undefined ? { proposal: record.proposal } : {}),
      ...(record.proposalResolved !== undefined ? { proposalResolved: Boolean(record.proposalResolved) } : {}),
      ...(record.status ? { status: record.status } : {}),
      ...(record.taskId ? { taskId: record.taskId } : {}),
      ...(record.taskTool ? { taskTool: record.taskTool } : {}),
      ...(record.taskTitle ? { taskTitle: record.taskTitle } : {}),
      ...(record.taskStatus ? { taskStatus: record.taskStatus } : {}),
      ...(record.taskProgress ? { taskProgress: record.taskProgress } : {}),
      ...(record.taskDurationMs !== undefined ? { taskDurationMs: record.taskDurationMs } : {}),
      ...(record.taskOutputSummary ? { taskOutputSummary: record.taskOutputSummary } : {}),
      ...(record.taskError ? { taskError: record.taskError } : {}),
      ...(record.planSteps ? { planSteps: record.planSteps } : {}),
      ...(record.metadata ? { metadata: record.metadata } : {}),
    };
    messages.push(entry);
    this.writeMessages(messages);
    return entry;
  }

  public markProposalsResolved(): void {
    const messages = this.getMessages();
    let changed = false;
    for (const message of messages) {
      if (message.proposal && !message.proposalResolved) {
        message.proposalResolved = true;
        changed = true;
      }
    }
    if (changed) this.writeMessages(messages);
  }

  public updateMessage(messageId: string, patch: Partial<ConversationMessage<TIntent>>): void {
    const messages = this.getMessages();
    let target = messages.find((message) => message.id === messageId);
    if (!target && messageId.startsWith('msg_task_')) {
      const taskId = messageId.replace(/^msg_task_/, '');
      target = messages.find((message) => message.taskId === taskId);
    }
    if (!target && patch.taskId) target = messages.find((message) => message.taskId === patch.taskId);
    if (!target) return;
    Object.assign(target, patch);
    this.writeMessages(messages);
  }

  public clearMessages(): void {
    this.writeMessages([]);
  }
}

export interface ChatTaskContext {
  sessionId: string;
  messageId: string;
  planStepIndex?: number;
}

export function stripTaskStateFromMessages<T extends Record<string, any>>(messages: T[]): Record<string, any>[] {
  return messages.map((message) => {
    const { taskStatus, taskProgress, taskDurationMs, taskError, ...facts } = message;
    if (!Array.isArray(facts.planSteps)) return facts;
    return {
      ...facts,
      planSteps: facts.planSteps.map((step: Record<string, any>) => {
        const { status, progress, durationMs, error, ...binding } = step;
        return binding;
      }),
    };
  });
}

export function computePlanAggregate(steps: PlanStepRecord[]): {
  taskStatus: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  taskProgress: { current: number; total: number; percent: number; message: string };
  taskDurationMs?: number;
  taskError?: string;
} {
  const total = steps.length;
  const completedCount = steps.filter((s) => s.status === 'completed').length;
  const failedSteps = steps.filter((s) => s.status === 'failed');
  const cancelledCount = steps.filter((s) => s.status === 'cancelled').length;
  const runningStep = steps.find((s) => s.status === 'running');
  const activeCount = steps.filter((s) => s.status === 'pending' || s.status === 'running').length;

  let taskStatus: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  if (activeCount > 0) {
    taskStatus = runningStep || completedCount > 0 ? 'running' : 'pending';
  } else if (failedSteps.length > 0) {
    taskStatus = 'failed';
  } else if (cancelledCount > 0 && completedCount === 0) {
    taskStatus = 'cancelled';
  } else {
    taskStatus = 'completed';
  }

  const percent = total > 0 ? Math.round((completedCount / total) * 100) : 100;
  const message = runningStep
    ? `正在执行 (${completedCount + 1}/${total})：${runningStep.title}`
    : activeCount > 0
    ? `等待执行 (${completedCount}/${total})`
    : failedSteps.length > 0
    ? `完成 ${completedCount}/${total}，失败 ${failedSteps.length} 项`
    : cancelledCount > 0
    ? `已取消（已完成 ${completedCount}/${total}）`
    : `全部 ${total} 项已完成`;

  const totalDurationMs =
    activeCount === 0
      ? steps.reduce((sum, s) => sum + (s.durationMs || 0), 0)
      : undefined;

  return {
    taskStatus,
    taskProgress: { current: completedCount, total, percent, message },
    ...(totalDurationMs !== undefined && totalDurationMs > 0 ? { taskDurationMs: totalDurationMs } : {}),
    ...(failedSteps.length > 0 ? { taskError: failedSteps.map((s) => `${s.title}: ${s.error || '执行失败'}`).join('；') } : {}),
  };
}


/**
 * 格式化实体在中文对话中的统一可读标识
 */
export function formatPipelineEntityLabel(input: Record<string, any>): string {
  const shotId = input.shotId;
  if (shotId) {
    const rawNumber = String(shotId).replace(/^[^-]+-0?/, '').replace(/^shot-0?/, '');
    return `镜${rawNumber.padStart(2, '0')}`;
  }
  if (input.targetId) {
    const name = input.name || input.targetName;
    if (name) return String(name);
    const kindLabel =
      input.targetKind === 'character'
        ? '角色'
        : input.targetKind === 'location'
        ? '场景'
        : input.targetKind === 'item'
        ? '道具'
        : '目标';
    return `${kindLabel} [${input.targetId}]`;
  }
  return '';
}
