/**
 * director/director-route.ts
 * 入口路由标签推导与流式调度分发：从视口焦点 / 待审卡推导领域标签，协调计划启停。
 * 路由标签仅用于消息徽章与视口上下文，不决定 agent 人设或工具子集（单 agent 架构）。
 */

import { ProjectStore } from '../project-store/ProjectStore.js';
import { AgentSessionStore } from './session-store.js';
import { findStageByTool } from './pipeline-catalog.js';
import {
  dispatchApprovedIntent,
  pauseMasterPlan,
  resumeMasterPlan,
} from './plan-orchestrator.js';
import type {
  AgentFocusContext,
  ParsedIntentResult,
  StudioActiveTab,
} from './types.js';

export type DirectorDomainRole = 'planner' | 'lookdev' | 'storyboard' | 'game';

export interface DirectorDispatchOptions {
  projectId: string;
  sessionId?: string;
  message: string;
  attachments?: Array<{ url: string; name?: string }>;
  activeTab?: StudioActiveTab;
  focus?: AgentFocusContext;
  abortSignal?: AbortSignal;
  onRoute?: (event: {
    routedAgent: DirectorDomainRole;
    clipId?: string;
    reason: string;
    source: 'fast_path' | 'fallback';
  }) => void;
  onTextChunk?: (chunk: string) => void;
}

export function extractClipIdFromFocus(focus?: AgentFocusContext): string | undefined {
  const metaClipId = focus?.meta?.clipId;
  if (typeof metaClipId === 'string' && metaClipId.trim()) return metaClipId.trim();
  if (focus?.target?.kind === 'shot' && focus.target.id) {
    const match = focus.target.id.match(/^([a-zA-Z0-9_]+)-\d+/);
    if (match) return match[1];
  }
  return undefined;
}

function isDomainRole(role: unknown): role is DirectorDomainRole {
  return role === 'planner' || role === 'lookdev' || role === 'storyboard' || role === 'game';
}

function inferDomainRoleFromTool(toolName?: string): DirectorDomainRole | undefined {
  if (!toolName) return undefined;
  return findStageByTool(toolName).endPhase;
}

function inferDomainRoleFromIntent(intent: any): DirectorDomainRole | undefined {
  if (!intent || typeof intent !== 'object') return undefined;
  const firstOpTool = Array.isArray(intent.operations) && intent.operations.length > 0
    ? intent.operations[0]?.tool
    : undefined;
  return inferDomainRoleFromTool(intent.tool || firstOpTool);
}

/**
 * 内部入口调度模块：负责前端结构化路由标签推导、联合计划启停协调与流式调度分发。
 */
export class DirectorDispatcher {
  public static classifyRoute(params: {
    text?: string;
    activeTab?: StudioActiveTab;
    focus?: AgentFocusContext;
    clips?: Array<{ id: string }>;
  }): {
    targetAgent: DirectorDomainRole;
    clipId?: string;
    reason: string;
    source: 'fallback';
  } {
    const focusClipId = extractClipIdFromFocus(params.focus);
    let targetAgent: DirectorDomainRole = 'planner';

    if (params.focus?.target?.kind === 'shot' || focusClipId) {
      targetAgent = 'storyboard';
    } else if (
      params.focus?.target?.kind === 'character' ||
      params.focus?.target?.kind === 'location' ||
      params.focus?.target?.kind === 'item'
    ) {
      targetAgent = 'lookdev';
    } else if (params.activeTab === 'game') {
      targetAgent = 'game';
    } else if (params.activeTab === 'visual') {
      targetAgent = 'lookdev';
    }

    return {
      targetAgent,
      ...(targetAgent === 'storyboard' ? { clipId: focusClipId || params.clips?.[0]?.id } : {}),
      reason: '基于前端结构化焦点与当前视图标签判定',
      source: 'fallback',
    };
  }

  public static async dispatchStream(options: DirectorDispatchOptions): Promise<
    ParsedIntentResult & {
      routedAgent: DirectorDomainRole;
      clipId?: string;
    }
  > {
    // 动态取 DirectorAgent 打破循环：director.ts 顶层引用本模块的 classifyRoute / dispatchStream。
    const { DirectorAgent } = await import('./director.js');

    const sessionId = options.sessionId || AgentSessionStore.UNIFIED_SESSION_ID;
    const store = new AgentSessionStore(options.projectId, sessionId);

    const latestMasterPlan = [...store.getMessages()]
      .reverse()
      .find((m) => m.metadata?.masterPlan && Array.isArray(m.planSteps) && m.planSteps.length > 0);

    const project = ProjectStore.getInstance().getProject(options.projectId);
    const clips: Array<{ id: string }> = project?.artifacts?.screenplay_json?.clips || [];
    const pendingMsg = [...store.getMessages()]
      .reverse()
      .find((m) => m.proposal && !m.proposalResolved);

    const fallbackRoute = DirectorDispatcher.classifyRoute({
      text: options.message,
      activeTab: options.activeTab,
      focus: options.focus,
      clips,
    });
    const routeDecision =
      pendingMsg && isDomainRole(pendingMsg.routedAgent)
        ? {
            targetAgent: pendingMsg.routedAgent,
            clipId: pendingMsg.clipId || fallbackRoute.clipId,
            reason: '沿用当前待审提案上下文标签',
            source: 'fast_path' as const,
          }
        : fallbackRoute;

    const activeRole = routeDecision.targetAgent;
    const activeClipId = routeDecision.clipId;

    options.onRoute?.({
      routedAgent: activeRole,
      clipId: activeClipId,
      reason: routeDecision.reason,
      source: routeDecision.source,
    });

    const director = new DirectorAgent({
      projectId: options.projectId,
      sessionId,
      clipId: activeClipId,
    });
    let capturedResult: ParsedIntentResult | null = null;
    const directResult = await director.stream({
      message: options.message,
      attachments: options.attachments,
      focus: options.focus,
      activeTab: options.activeTab,
      routedAgent: activeRole,
      clipId: activeClipId,
      abortSignal: options.abortSignal,
      onTextChunk: options.onTextChunk,
      onDone: async (res) => {
        capturedResult = res;
      },
    });
    const finalResult = capturedResult || directResult;

    if (options.abortSignal?.aborted) {
      return {
        ...finalResult,
        routedAgent: activeRole,
        ...(activeClipId ? { clipId: activeClipId } : {}),
      };
    }

    if (latestMasterPlan && !latestMasterPlan.metadata?.masterPlanStopped) {
      if (finalResult.controlAction === 'pause_plan') {
        pauseMasterPlan(options.projectId, sessionId, latestMasterPlan.id);
      } else if (finalResult.controlAction === 'resume_plan' && latestMasterPlan.metadata?.masterPlanPaused) {
        await resumeMasterPlan(options.projectId, sessionId, latestMasterPlan.id);
      } else if (
        (finalResult.intent as any)?.action === 'propose' ||
        (finalResult.intent as any)?.action === 'modify'
      ) {
        pauseMasterPlan(options.projectId, sessionId, latestMasterPlan.id);
      }
    }

    await dispatchApprovedIntent(director, finalResult);

    const inferredRole = inferDomainRoleFromIntent(finalResult.intent);
    const resolvedRole = inferredRole || (finalResult.routedAgent as DirectorDomainRole) || activeRole;
    if (inferredRole && inferredRole !== activeRole && finalResult.messageId) {
      store.updateMessage(finalResult.messageId, { routedAgent: inferredRole });
    }

    return {
      ...finalResult,
      routedAgent: resolvedRole,
      ...(finalResult.clipId || activeClipId
        ? { clipId: finalResult.clipId || activeClipId }
        : {}),
    };
  }
}
