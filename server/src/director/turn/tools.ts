/**
 * director/turn/tools.ts
 * 每轮工具装配：按项目实际产出决定 storyboard 能力是否可用，按计划状态裁剪意图动作集合。
 * 数据访问通过注入的 host 完成，便于测试覆写 getIntentToolSpecs。
 */

import { resolveProjectStorySource } from '../../project-store/story-source.js';
import { createSkillTools } from '../../skills/index.js';
import {
  createIntentTools,
} from '../intent/intent.js';
import { plannerCapabilities } from '../domains/planner.js';
import { lookdevCapabilities } from '../domains/lookdev.js';
import { storyboardCapabilities } from '../domains/storyboard.js';
import { gameAssemblyCapabilities } from '../domains/game-assembly.js';
import {
  isKnownStopTool,
  registeredStageOf,
} from '../plan/pipeline-catalog.js';
import type { ConversationMessage, SubmittableToolSpec } from '../types.js';

interface EffectiveClipHost {
  resolveEffectiveClipId(): string;
}

export interface ToolsHost<TIntent> extends EffectiveClipHost {
  projectId: string;
  clipId?: string;
  getMessages(): ConversationMessage<TIntent>[];
  getIntentToolSpecs(): SubmittableToolSpec[];
}

export function resolveEffectiveClipId(projectId: string, explicitClipId?: string): string {
  if (explicitClipId) return explicitClipId;
  // 剧本可能只落盘在 screenplay.json、尚未水合进 project.artifacts（如复盘轮次无前端聚焦幕），
  // 统一走 story-source 同时覆盖内存与磁盘两种来源，避免漏挂分镜工具导致意图校验失败。
  const clips: Array<{ id: string }> = resolveProjectStorySource(projectId)?.clips || [];
  return clips[0]?.id || '';
}

export function getIntentToolSpecs(host: EffectiveClipHost): SubmittableToolSpec[] {
  const clipId = host.resolveEffectiveClipId();
  const specs = [
    ...plannerCapabilities(),
    ...lookdevCapabilities(),
    ...(clipId ? storyboardCapabilities(clipId) : []),
    ...gameAssemblyCapabilities(),
  ];
  auditCapabilityRegistration(specs);
  return specs;
}

/**
 * 装配期自检：挂载给模型的每道工序，都必须在 pipeline-catalog 里登记过阶段归属、并且是合法停点。
 * 这是「工序归属唯一事实来源」的守门员——域里挂了工具却忘了登记，模型能用它干活、
 * 却永远无法用它表达「做到这里为止」，只能走一遍自愈纠偏（历史上 game.compile_story 就这么漂的）。
 */
export function collectCapabilityRegistrationIssues(specs: SubmittableToolSpec[]): string[] {
  const issues: string[] = [];
  for (const spec of specs) {
    const name = spec.toolName;
    if (!registeredStageOf(name)) {
      issues.push(`工序 ${name} 未在 pipeline-catalog 登记阶段归属，只能按末阶段兜底`);
      continue;
    }
    if (!isKnownStopTool(name)) {
      issues.push(`工序 ${name} 可挂载，但不是合法停点，模型无法用它表达「做到这里为止」`);
    }
  }
  return issues;
}

function auditCapabilityRegistration(specs: SubmittableToolSpec[]): void {
  for (const issue of collectCapabilityRegistrationIssues(specs)) {
    console.warn(`[director] ${issue}`);
  }
}

export function hasPendingProposal<TIntent>(host: ToolsHost<TIntent>): boolean {
  return host.getMessages().some((m) => Boolean(m.proposal && !m.proposalResolved));
}

export function buildDefaultTools<TIntent>(
  host: ToolsHost<TIntent>,
  isSystemTrigger = false,
  hasPending = hasPendingProposal(host)
): Record<string, any> | undefined {
  const latestMasterPlan = [...host.getMessages()]
    .reverse()
    .find((m) => m.metadata?.masterPlan && Array.isArray(m.planSteps) && m.planSteps.length > 0);
  const hasPausedPlan = Boolean(latestMasterPlan?.metadata?.masterPlanPaused && !latestMasterPlan?.metadata?.masterPlanStopped);
  const hasRunningPlan = Boolean(
    latestMasterPlan &&
    !latestMasterPlan.metadata?.masterPlanPaused &&
    !latestMasterPlan.metadata?.masterPlanStopped &&
    latestMasterPlan.taskStatus !== 'completed' &&
    latestMasterPlan.taskStatus !== 'failed' &&
    latestMasterPlan.taskStatus !== 'cancelled'
  );

  const intentTools = createIntentTools(
    host.getIntentToolSpecs(),
    isSystemTrigger,
    { hasPendingProposal: hasPending, hasRunningPlan, hasPausedPlan }
  );
  const skillTools = isSystemTrigger ? undefined : createSkillTools();
  if (!intentTools && !skillTools) return undefined;
  return {
    ...(intentTools || {}),
    ...(skillTools || {}),
  };
}
