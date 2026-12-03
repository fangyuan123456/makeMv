/**
 * director/apply-intent.ts
 * 意图效果统一出口：所有触发（用户发言 / 检查点续跑 / 任务复盘）拿到意图后，
 * 差异只由 origin 决定，集中写在这里。stream 层只负责产出意图，不处理效果。
 *
 * 三种 origin 的差异：
 * - user：计划启停 + 派发批准意图
 * - checkpoint：把 propose 转成 approve 直接派发（检查点链已一次性授权，不再出卡）
 * - summary：无额外效果，任务复盘结果由 stream 内部落库
 */

import type { MasterPlanLifecycle, ParsedIntentResult, PlanStepRecord } from '../types.js';
import { isPlanControllable, isPlanPaused } from './plan-state.js';
import {
  dispatchApprovedIntent,
  pauseMasterPlan,
  resumeMasterPlan,
  type IntentDispatchSession,
} from './plan-orchestrator.js';

type IntentOrigin = 'user' | 'checkpoint' | 'summary';

export interface ApplyIntentContext {
  projectId: string;
  sessionId: string;
  director: IntentDispatchSession;
  /** 用户触发专有：焦点所属幕，本轮回写到意图结果上供前端聚焦 */
  activeClipId?: string;
  /** 用户触发专有：当前执行中的联合计划 */
  latestMasterPlan?: {
    id: string;
    taskStatus?: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
    planSteps?: PlanStepRecord[];
    planLifecycle?: MasterPlanLifecycle;
    metadata?: Record<string, any>;
  };
  /** 用户触发专有：本轮是否已被中止 */
  aborted?: boolean;
}

/** 用户发言触发：计划启停 + 派发 */
async function applyUserIntent(
  result: ParsedIntentResult,
  ctx: ApplyIntentContext
): Promise<ParsedIntentResult> {
  const decorated: ParsedIntentResult = {
    ...result,
    ...(ctx.activeClipId ? { clipId: result.clipId || ctx.activeClipId } : {}),
  };
  if (ctx.aborted) return decorated;

  const plan = ctx.latestMasterPlan;
  if (plan && isPlanControllable(plan)) {
    if (result.controlAction === 'pause_plan') {
      pauseMasterPlan(ctx.projectId, ctx.sessionId, plan.id);
    } else if (result.controlAction === 'resume_plan' && isPlanPaused(plan)) {
      await resumeMasterPlan(ctx.projectId, ctx.sessionId, plan.id);
    } else if (
      (result.intent as any)?.action === 'propose' ||
      (result.intent as any)?.action === 'modify'
    ) {
      pauseMasterPlan(ctx.projectId, ctx.sessionId, plan.id);
    }
  }

  await dispatchApprovedIntent(ctx.director, result);
  return decorated;
}

/** 检查点续跑触发：propose 直接转 approve 派发，不再出卡等待确认 */
async function applyCheckpointIntent(
  result: ParsedIntentResult,
  ctx: ApplyIntentContext
): Promise<ParsedIntentResult> {
  if ((result.intent as any)?.action !== 'propose') return result;

  await dispatchApprovedIntent(ctx.director, {
    ...result,
    intent: { ...result.intent, action: 'approve' },
  });
  if (result.messageId) {
    const saved = ctx.director.getMessages().find((m) => m.id === result.messageId);
    ctx.director.updateMessage(result.messageId, {
      proposalResolved: true,
      metadata: { ...saved?.metadata, autoApprovedFollowUp: true },
    });
  }
  return result;
}

/** 统一效果出口：唯一一处按 origin 分派意图产物 */
export async function applyIntent(
  result: ParsedIntentResult,
  origin: IntentOrigin,
  ctx: ApplyIntentContext
): Promise<ParsedIntentResult> {
  switch (origin) {
    case 'user':
      return applyUserIntent(result, ctx);
    case 'checkpoint':
      return applyCheckpointIntent(result, ctx);
    case 'summary':
      return result;
  }
}

