/**
 * director/plan/plan-state.ts
 * 联合计划单一生命周期状态投影器 (MasterPlanLifecycle SSOT)。
 * 将分散的 taskStatus / planSteps / masterPlanPaused / masterPlanStopped / followUpStatus / summaryStatus
 * 收敛为单一互斥枚举，彻底消灭多标记双写导致的非法状态组合。
 */

import type { ConversationMessage, MasterPlanLifecycle } from '../types.js';

type PlanLikeMessage = Pick<
  ConversationMessage,
  'taskStatus' | 'planSteps' | 'postSummarySpeech' | 'metadata' | 'planLifecycle'
>;

export function derivePlanLifecycle(
  message?: PlanLikeMessage | null
): MasterPlanLifecycle | undefined {
  if (!message) return undefined;
  const hasPlan = Boolean(
    message.metadata?.masterPlan || (Array.isArray(message.planSteps) && message.planSteps.length > 0)
  );
  if (!hasPlan) return undefined;

  const meta = message.metadata || {};
  const stopped = Boolean(meta.masterPlanStopped);
  const paused = Boolean(meta.masterPlanPaused);
  const followUpStatus = meta.followUpStatus;
  const summaryStatus = meta.summaryStatus;

  if (paused && !stopped) {
    return 'paused';
  }

  if (followUpStatus === 'pending' || followUpStatus === 'running') {
    return 'awaiting_checkpoint';
  }

  const steps = Array.isArray(message.planSteps) ? message.planSteps : [];
  const hasRunningStep = steps.some((step) => {
    if (stopped && step.taskId.startsWith('pending_phase_')) return false;
    return step.status === 'running' || step.status === 'pending';
  });
  if (
    !stopped &&
    (hasRunningStep || message.taskStatus === 'running' || message.taskStatus === 'pending')
  ) {
    return 'running';
  }

  const hasUnsettledFollowUps =
    !stopped &&
    Array.isArray(meta.planScope?.followUps) &&
    meta.planScope.followUps.length > 0 &&
    followUpStatus !== 'completed' &&
    followUpStatus !== 'failed';
  if (hasUnsettledFollowUps) {
    return 'awaiting_checkpoint';
  }

  if (summaryStatus === 'pending' || summaryStatus === 'running') {
    return 'summarizing';
  }

  return 'settled';
}

export function getPlanLifecycle(message?: PlanLikeMessage | null): MasterPlanLifecycle | undefined {
  return message?.planLifecycle ?? derivePlanLifecycle(message);
}

export function isPlanRunning(message?: PlanLikeMessage | null): boolean {
  const state = getPlanLifecycle(message);
  return state === 'running' || state === 'awaiting_checkpoint';
}

export function isPlanPaused(message?: PlanLikeMessage | null): boolean {
  return getPlanLifecycle(message) === 'paused';
}

export function isPlanControllable(message?: PlanLikeMessage | null): boolean {
  const state = getPlanLifecycle(message);
  return state === 'running' || state === 'awaiting_checkpoint' || state === 'paused';
}

export function isPlanSettled(message?: PlanLikeMessage | null): boolean {
  return getPlanLifecycle(message) === 'settled';
}
