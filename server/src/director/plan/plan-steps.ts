/**
 * director/plan/plan-steps.ts
 * 计划步骤的纯函数层：工序描述、聚合口径、实时状态水合、停点判定、实体可读标识。
 *
 * 这些函数的调用方主要是 plan-orchestrator 与 domains，故归入 plan/ 而非 session/：
 * session 只负责「存与取」，不负责「这一步算什么阶段、聚合出什么状态」。
 */

import { taskStore } from '../../task-engine/task-store.js';
import type { TaskRecord } from '../../task-engine/types.js';
import { findStageByTool, lastToolOfPhase } from './pipeline-catalog.js';
import type {
  PlanEndPhase,
  PlanStepArtifactRef,
  PlanStepRecord,
  SubmittableToolSpec,
} from '../types.js';

/**
 * 计划的停点工序：显式 endTool 优先；只给阶段（endPhase）时取该阶段最后一道工序，
 * 保证「停在某阶段」与「停在具体工序」走同一套停点判断。
 */
export function resolvePlanStopTool(scope?: { endPhase?: PlanEndPhase; endTool?: string }): string | undefined {
  if (scope?.endTool) return scope.endTool;
  return scope?.endPhase ? lastToolOfPhase(scope.endPhase) : undefined;
}

export function buildPlanStepDescriptor(
  toolName: string,
  params: Record<string, any> = {}
): {
  phaseId: string;
  phaseTitle: string;
  artifactRef: PlanStepArtifactRef;
} {
  const stage = findStageByTool(toolName);

  let artifactRef: PlanStepArtifactRef;
  if (stage.endPhase === 'planner') {
    artifactRef = { tab: 'planner', label: '查看剧本与拓扑', targetKind: 'screenplay' };
  } else if (stage.endPhase === 'lookdev') {
    const targetKind =
      params.targetKind === 'character' || params.targetKind === 'location' || params.targetKind === 'item'
        ? params.targetKind
        : undefined;
    const targetId = typeof params.targetId === 'string' ? params.targetId : undefined;
    const entityLabel =
      typeof params.name === 'string' && params.name.trim()
        ? params.name.trim()
        : typeof params.entityLabel === 'string' && params.entityLabel.trim()
        ? params.entityLabel.trim()
        : undefined;
    const label =
      toolName === 'film.asset_manifest'
        ? '查看资产清单'
        : toolName === 'film.entity_spec'
        ? '查看视觉规格'
        : toolName === 'film.image_upscale'
        ? '查看超分结果'
        : '查看定妆图';
    artifactRef = {
      tab: 'visual',
      label,
      ...(targetKind ? { targetKind } : {}),
      ...(targetId ? { targetId } : {}),
      ...(entityLabel ? { entityLabel } : {}),
    };
  } else if (stage.endPhase === 'storyboard') {
    const clipId = typeof params.clipId === 'string' ? params.clipId : undefined;
    const shotId = typeof params.shotId === 'string' ? params.shotId : undefined;
    const clipLabel =
      typeof params.clipLabel === 'string' && params.clipLabel.trim()
        ? params.clipLabel.trim()
        : undefined;
    const label = toolName === 'film.shooting_script' ? '查看分幕台本' : shotId ? `定位到 ${shotId}` : '查看分镜';
    artifactRef = {
      tab: 'visual',
      label,
      targetKind: toolName === 'film.shooting_script' ? 'clip' : 'shot',
      ...(clipId ? { clipId } : {}),
      ...(clipLabel ? { clipLabel } : {}),
      ...(shotId ? { shotId } : {}),
    };
  } else {
    artifactRef = {
      tab: 'game',
      label: toolName === 'game.prd' ? '查看游戏 PRD' : '试玩互动成片',
      targetKind: toolName === 'game.prd' ? 'prd' : 'game',
    };
  }

  return { phaseId: stage.phaseId, phaseTitle: stage.phaseTitle, artifactRef };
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

export function isPlaceholderTaskId(taskId?: string): boolean {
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

export interface ProposalOperationGroup {
  key: string;
  title: string;
  tool?: string;
  children?: Array<{
    key: string;
    label: string;
    tool: string;
  }>;
}

/**
 * 服务端通用工序分组：按目标实体（targetId / shotId）聚合同一目标的多道工序，
 * 子步骤名直接取自 specs 的 stageName/title，避免前端硬编码任何业务工具名。
 */
export function buildOperationGroups(
  operations: Array<{ tool: string; title?: string; params?: Record<string, any> }>,
  specs: SubmittableToolSpec[]
): ProposalOperationGroup[] | undefined {
  if (!Array.isArray(operations) || operations.length <= 1) return undefined;

  const specByTool = new Map(specs.map((s) => [s.toolName, s]));
  const groups: ProposalOperationGroup[] = [];
  const targetGroupMap = new Map<string, ProposalOperationGroup>();

  const extractTargetLabel = (op: { title?: string; params?: Record<string, any> }): string => {
    const params = op.params || {};
    if (typeof params.name === 'string' && params.name.trim()) return params.name.trim();
    if (typeof params.targetName === 'string' && params.targetName.trim()) return params.targetName.trim();
    const rawTitle = String(op.title || '').trim();
    const parts = rawTitle.split(/[·・:：\-—]/).map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2) return parts[parts.length - 1];
    return formatPipelineEntityLabel(params) || rawTitle || '目标';
  };

  operations.forEach((op, idx) => {
    const params = op.params || {};
    const targetKey =
      typeof params.targetId === 'string' && params.targetId.trim()
        ? `target:${params.targetId.trim()}`
        : typeof params.shotId === 'string' && params.shotId.trim()
        ? `shot:${params.shotId.trim()}`
        : null;

    if (targetKey) {
      let group = targetGroupMap.get(targetKey);
      if (!group) {
        group = {
          key: targetKey,
          title: extractTargetLabel(op),
          children: [],
        };
        targetGroupMap.set(targetKey, group);
        groups.push(group);
      }
      const spec = specByTool.get(op.tool);
      group.children!.push({
        key: `${targetKey}-${op.tool}-${idx}`,
        label: spec?.stageName || spec?.title || op.title || `步骤 ${idx + 1}`,
        tool: op.tool,
      });
      return;
    }

    groups.push({
      key: `op-${idx}`,
      title: op.title || specByTool.get(op.tool)?.stageName || `步骤 ${idx + 1}`,
      tool: op.tool,
    });
  });

  // 仅当存在至少一个包含子步骤的分组时才返回树结构
  return groups.some((g) => g.children && g.children.length > 0) ? groups : undefined;
}
