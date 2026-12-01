/**
 * director/turn/route.ts
 * 流式调度分发：提取焦点 clipId、协调计划启停。
 * 单 agent 架构下不再有「转交给某组导演」的领域标签，只解析焦点所属幕。
 */

import { AgentSessionStore } from '../session/session-store.js';
import { applyIntent } from '../plan/apply-intent.js';
import type { AgentFocusContext, ParsedIntentResult } from '../types.js';

export interface DirectorDispatchOptions {
  projectId: string;
  sessionId?: string;
  message: string;
  attachments?: Array<{ url: string; name?: string }>;
  focus?: AgentFocusContext;
  abortSignal?: AbortSignal;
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

/**
 * 内部入口调度模块：负责 extractClipIdFromFocus 与用户触发的流式调度分发。
 * 意图效果统一由 apply-intent.ts 处理，本模块不再持有启停 / 派发逻辑。
 */
export class DirectorDispatcher {
  public static async dispatchStream(
    options: DirectorDispatchOptions
  ): Promise<ParsedIntentResult> {
    // 动态取 DirectorAgent 打破循环：director.ts 顶层引用本模块的 dispatchStream。
    const { DirectorAgent } = await import('../director.js');

    const sessionId = options.sessionId || AgentSessionStore.UNIFIED_SESSION_ID;
    const store = new AgentSessionStore(options.projectId, sessionId);
    const latestMasterPlan = [...store.getMessages()]
      .reverse()
      .find((m) => m.metadata?.masterPlan && Array.isArray(m.planSteps) && m.planSteps.length > 0);

    // 唯一有执行语义的路由信息：焦点所属幕，决定 DirectorAgent 的 clipId 上下文。
    const activeClipId = extractClipIdFromFocus(options.focus);
    const director = new DirectorAgent({
      projectId: options.projectId,
      sessionId,
      clipId: activeClipId,
    });
    const result = await director.stream({
      message: options.message,
      attachments: options.attachments,
      focus: options.focus,
      clipId: activeClipId,
      abortSignal: options.abortSignal,
      onTextChunk: options.onTextChunk,
    });

    return applyIntent(result, 'user', {
      projectId: options.projectId,
      sessionId,
      director,
      activeClipId,
      latestMasterPlan,
      aborted: options.abortSignal?.aborted,
    });
  }
}
