/**
 * director/turn/tools.ts
 * 每轮工具装配：按项目实际产出决定 storyboard 能力是否可用，按计划状态裁剪意图动作集合。
 * 数据访问通过注入的 host 完成，便于测试覆写 getIntentToolSpecs。
 */

import { ProjectStore } from '../../project-store/ProjectStore.js';
import { resolveProjectStorySource } from '../../project-store/story-source.js';
import { createSkillTools } from '../../skills/index.js';
import { findLatestMasterPlanMessage } from '../session/session-store.js';
import { isPlanPaused, isPlanRunning } from '../plan/plan-state.js';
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
  projectId?: string;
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

/**
 * 按项目当前产物进度动态解锁合法可起步的工具枚举（Schema-level Affordance）：
 * - 阶段 1 (planner)：始终可用；
 * - 阶段 2 (lookdev)：剧本已落盘（有 clipId）后解锁；
 * - 阶段 3 (storyboard)：阶段 2 资产清单已提且全部实体已定妆后解锁；
 * - 阶段 4 (game)：阶段 3 已有分镜视频或已有游戏产物后解锁。
 * 注意：planScope.stopAfter / followUps 仍使用全流程 PIPELINE_STOP_TOOLS，不影响一次规划多阶段。
 */
export function getIntentToolSpecs(host: EffectiveClipHost): SubmittableToolSpec[] {
  const clipId = host.resolveEffectiveClipId();
  const projectId = host.projectId;

  let hasManifest = false;
  let hasAnyImage = false;
  let lookdevAllReady = false;
  let storyboardHasVideo = false;
  if (projectId && clipId) {
    const store = ProjectStore.getInstance();
    const entities = store.getArtifact<any>(projectId, 'lookdev_entities');
    const allEntities: any[] = [
      ...(Array.isArray(entities?.characters) ? entities.characters : []),
      ...(Array.isArray(entities?.locations) ? entities.locations : []),
      ...(Array.isArray(entities?.items) ? entities.items : []),
    ];
    hasManifest = allEntities.length > 0;
    hasAnyImage = allEntities.some((e) => Boolean(e?.imageUrl));
    lookdevAllReady = hasManifest && allEntities.every((e) => Boolean(e?.imageUrl));

    const filmSpec = store.getArtifact<any>(projectId, 'film_spec');
    const clips: any[] = Array.isArray(filmSpec?.clips) ? filmSpec.clips : [];
    storyboardHasVideo =
      clips.some((c) => Array.isArray(c?.shots) && c.shots.some((s: any) => Boolean(s?.videoUrl))) ||
      Boolean(store.getArtifact(projectId, 'game_prd') || store.getArtifact(projectId, 'game_assembly'));
  }

  const unlockedLookdev = clipId
    ? lookdevCapabilities().filter((spec) => {
        if (spec.toolName === 'film.asset_manifest') return true;
        if (spec.toolName === 'film.entity_spec' || spec.toolName === 'film.lookdev') return hasManifest;
        if (spec.toolName === 'film.image_upscale') return hasAnyImage;
        return true;
      })
    : [];

  const specs = [
    ...plannerCapabilities(),
    ...unlockedLookdev,
    ...(clipId && lookdevAllReady ? storyboardCapabilities(clipId) : []),
    ...(clipId && lookdevAllReady && storyboardHasVideo ? gameAssemblyCapabilities() : []),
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
  const latestMasterPlan = findLatestMasterPlanMessage(host.getMessages());
  const hasPausedPlan = isPlanPaused(latestMasterPlan);
  const hasRunningPlan = isPlanRunning(latestMasterPlan);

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
