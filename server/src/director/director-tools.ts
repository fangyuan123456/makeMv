/**
 * director/director-tools.ts
 * 每轮工具装配：按项目实际产出决定 storyboard 能力是否可用，按计划状态裁剪意图动作集合。
 * 数据访问通过注入的 host 完成，便于测试覆写 getIntentToolSpecs。
 */

import { ProjectStore } from '../project-store/ProjectStore.js';
import { createSkillTools } from '../skills/index.js';
import {
  createIntentTools,
} from './intent.js';
import { plannerCapabilities } from './domains/planner.js';
import { lookdevCapabilities } from './domains/lookdev.js';
import { storyboardCapabilities } from './domains/storyboard.js';
import { gameAssemblyCapabilities } from './domains/game-assembly.js';
import type { ConversationMessage, SubmittableToolSpec } from './types.js';

export interface EffectiveClipHost {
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
  const project = ProjectStore.getInstance().getProject(projectId);
  const clips: Array<{ id: string }> = project?.artifacts?.screenplay_json?.clips || [];
  return clips[0]?.id || '';
}

export function getIntentToolSpecs(host: EffectiveClipHost): SubmittableToolSpec[] {
  const clipId = host.resolveEffectiveClipId();
  return [
    ...plannerCapabilities(),
    ...lookdevCapabilities(),
    ...(clipId ? storyboardCapabilities(clipId) : []),
    ...gameAssemblyCapabilities(),
  ];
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
