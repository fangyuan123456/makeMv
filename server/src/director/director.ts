/**
 * director/director.ts
 * 唯一全能 AI 总导演会话协调器 (DirectorAgent SSOT)。
 *
 * 核心职责：
 * 1. 会话状态与流式调度：先落盘用户发言再驱动流式推演，防止流式中断丢消息；
 * 2. 视口感知与上下文装配：委托 prompt-builder 装配提示词与工具编目，委托 domains 解析视口图文；
 * 3. 人在回路意图裁决：捕获并校验 emit_director_intent，支持单次静默自愈与提案原子批准。
 */

import { Agent } from '@mastra/core/agent';
import type { CoreMessage } from 'ai';
import { LLMProvider } from '../llm/index.js';
import {
  buildMultimodalUserContent,
  resolveVisionImages,
  type ResolvedVisionImage,
  type VisionImageRef,
} from '../llm/vision-perception.js';
import { config } from '../utils/config.js';
import { buildWorkingDialogueTurns, streamAgentWithCompat } from '../llm/compat/streamAgent.js';
import { JsonStreamStringExtractor } from '../utils/JsonStreamStringExtractor.js';
import { AgentSessionStore } from './session-store.js';
import { hydratePlanSteps } from './summary-runner.js';
import {
  approveProposal as approveSavedProposal,
  inspectSessionState,
  mergeStreamedAndToolReply,
  renderViewportContextSection,
  sanitizeAssistantSpeech,
} from './context.js';
import {
  createIntentTools,
  DirectorIntentResolver,
  EMIT_DIRECTOR_INTENT_TOOL_NAME,
  IntentRepairEngine,
} from './intent.js';
import { ProjectStore } from '../project-store/ProjectStore.js';
import { createSkillTools } from '../skills/index.js';
import {
  dispatchApprovedIntent,
  pauseMasterPlan,
  resumeMasterPlan,
} from './plan-orchestrator.js';
import { plannerCapabilities } from './domains/planner.js';
import {
  lookdevCapabilities,
  resolveLookdevFocusDetails,
  resolveLookdevFocusImages,
} from './domains/lookdev.js';
import {
  resolveStoryboardFocusDetails,
  resolveStoryboardFocusImages,
  storyboardCapabilities,
} from './domains/storyboard.js';
import { gameAssemblyCapabilities } from './domains/game-assembly.js';
import {
  assembleDirectorBasePrompt,
  buildDirectorPostTaskPrompt,
  composeFullDirectorPrompt,
} from './prompt-builder.js';
import { registerSummaryDelegate } from './summary-runner.js';
import type {
  ConversationMessage,
  ParsedIntentResult,
  AgentStreamOptions,
  AgentFocusContext,
  RoutedAgentRole,
  StudioActiveTab,
  SubmittableToolSpec,
  SessionActionIntent,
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
  if (toolName.startsWith('planner.')) return 'planner';
  if (toolName === 'film.shooting_script' || toolName.startsWith('film.shot_')) return 'storyboard';
  if (toolName.startsWith('film.')) return 'lookdev';
  if (toolName.startsWith('game.')) return 'game';
  return undefined;
}

function inferDomainRoleFromIntent(intent: any): DirectorDomainRole | undefined {
  if (!intent || typeof intent !== 'object') return undefined;
  const firstOpTool = Array.isArray(intent.operations) && intent.operations.length > 0
    ? intent.operations[0]?.tool
    : undefined;
  return inferDomainRoleFromTool(intent.tool || firstOpTool);
}

interface TurnIntentContext {
  isSystemTrigger: boolean;
  pendingProposalId: string | null;
  pendingProposalSnapshot: string | null;
}

export interface DirectorAgentOptions {
  projectId: string;
  sessionId?: string;
  clipId?: string;
}

/**
 * 内部入口调度模块：负责前端结构化路由标签推导、联合计划启停协调与流式调度分发。
 */
class DirectorDispatcher {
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

export class DirectorAgent<TIntent = SessionActionIntent> {
  public readonly projectId: string;
  public readonly sessionId: string;
  public readonly clipId?: string;
  protected readonly sessionStore: AgentSessionStore<TIntent>;

  constructor(options: DirectorAgentOptions) {
    if (!options.projectId) {
      throw new Error('[DirectorAgent] 缺少有效 projectId');
    }
    this.projectId = options.projectId;
    this.sessionId = options.sessionId || AgentSessionStore.UNIFIED_SESSION_ID;
    this.clipId = options.clipId;
    this.sessionStore = new AgentSessionStore<TIntent>(this.projectId, this.sessionId);
  }

  /**
   * Mastra 注册表静态占位代理；实际对话推演由 stream() 按项目实时态势动态装配工具与指令。
   */
  public static createMastraAgent(): Agent {
    return new Agent({
      id: 'director',
      name: 'MakeMv AI 总导演',
      instructions: '你是 MakeMv AI 互动影游工坊的唯一总导演，统筹剧本、定妆、分镜与互动游戏总装。',
      model: LLMProvider.getModel(),
    });
  }

  public static classifyRoute = DirectorDispatcher.classifyRoute;

  public static dispatchStream = DirectorDispatcher.dispatchStream;

  public getMessages(): ConversationMessage<TIntent>[] {
    return this.sessionStore.getMessages();
  }

  public resolveAgentRole(explicitRole?: RoutedAgentRole): RoutedAgentRole {
    if (explicitRole) return explicitRole;
    if (this.sessionId === 'planner') return 'planner';
    if (this.sessionId === 'lookdev') return 'lookdev';
    if (this.sessionId.startsWith('storyboard')) return 'storyboard';
    if (this.sessionId.startsWith('game')) return 'game';
    return 'generic';
  }

  public resolveClipId(explicitClipId?: string): string | undefined {
    if (explicitClipId) return explicitClipId;
    const ownClipId = (this as any).clipId;
    return typeof ownClipId === 'string' && ownClipId.trim() ? ownClipId.trim() : undefined;
  }

  private getWorkingHistory(role?: RoutedAgentRole, clipId?: string): ConversationMessage<TIntent>[] {
    if (this.sessionId === AgentSessionStore.UNIFIED_SESSION_ID) {
      return this.getMessages();
    }
    return this.sessionStore.getMessagesByRoute({
      routedAgent: this.resolveAgentRole(role),
      clipId: this.resolveClipId(clipId),
      includeRouter: true,
    });
  }

  public appendMessage(
    record: Partial<ConversationMessage<TIntent>> & { role: 'user' | 'assistant' | 'system'; content: string },
    resolveProposals?: boolean
  ): ConversationMessage<TIntent> {
    return this.sessionStore.appendMessage(record, resolveProposals);
  }

  /** 批准按钮绑定具体提案，由服务端原子确认并生成任务消息。 */
  public approveProposal(proposalId: string): ParsedIntentResult<TIntent> {
    return approveSavedProposal(this.sessionStore, proposalId, () =>
      this.resolveDirectorIntent({ action: 'approve' }) as SessionActionIntent
    );
  }

  public updateMessage(messageId: string, patch: Partial<ConversationMessage<TIntent>>): void {
    this.sessionStore.updateMessage(messageId, patch);
  }

  /**
   * 模板方法：流式推演驱动流
   * 1. 首跳先行落盘用户发言（源头治理，绝不在流式中断时丢消息）；
   * 2. 调用子类 assembleSystemPrompt() 组装专业人设与工序看板；
   * 3. 驱动 streamText 输出；
   * 4. 捕获模型触发的真 Tool Call 并结构化转化为 Pending 提案卡片。
   */
  public async stream(options: AgentStreamOptions<TIntent>): Promise<ParsedIntentResult<TIntent>> {
    const { message, attachments, focus, isSystemTrigger, abortSignal, onTextChunk, onDone, onError } = options;
    const effectiveRole = this.resolveAgentRole(options.routedAgent);
    const effectiveClipId = this.resolveClipId(options.clipId);
    const routeTagFields = {
      ...(effectiveRole !== 'generic' ? { routedAgent: effectiveRole } : {}),
      ...(effectiveClipId ? { clipId: effectiveClipId } : {}),
    };

    const allMessagesAtStart = this.getMessages();
    const pendingAtStart = [...allMessagesAtStart].reverse().find((m) => m.proposal && !m.proposalResolved);
    // 每次调用独立持有快照，不能放在实例字段中被并行会话覆盖。
    const turn: TurnIntentContext = {
      isSystemTrigger: Boolean(isSystemTrigger),
      pendingProposalId: pendingAtStart?.id || null,
      pendingProposalSnapshot: pendingAtStart ? JSON.stringify(pendingAtStart.proposal) : null,
    };
    const resolveTurnIntent = (args: any) => this.resolveDirectorIntent(args, turn);

    if (!isSystemTrigger && !options.skipUserMessagePersist) {
      this.appendMessage({
        role: 'user',
        content: message,
        ...routeTagFields,
        ...(attachments?.length ? { attachments } : {}),
      });
    }

    try {
      const { agent, workingMessages, tools } = await this.prepareTurnExecution({
        message,
        attachments,
        focus,
        isSystemTrigger: Boolean(isSystemTrigger),
        effectiveRole,
        effectiveClipId,
        pendingAtStart,
        abortSignal,
      });

      const streamResult = await this.consumeStreamAndResolveIntent({
        agent,
        workingMessages,
        tools,
        isSystemTrigger: Boolean(isSystemTrigger),
        abortSignal,
        onTextChunk,
        resolveTurnIntent,
      });

      const effectiveText = this.finalizeStreamSpeech({
        ...streamResult,
        onTextChunk,
      });

      if (!effectiveText && !streamResult.capturedIntent) {
        const emptyResult: ParsedIntentResult<TIntent> = { cleanText: '', intent: null };
        await onDone?.(emptyResult);
        return emptyResult;
      }

      const rawAction = (streamResult.capturedIntent as any)?.action;
      const isControlAction = rawAction === 'pause_plan' || rawAction === 'resume_plan';
      const visibleIntent = rawAction === 'chat_only' || isControlAction ? null : streamResult.capturedIntent;
      const parsed: ParsedIntentResult<TIntent> = {
        cleanText: effectiveText,
        intent: visibleIntent,
        ...(isControlAction ? { controlAction: rawAction } : {}),
        routedAgent: effectiveRole,
        ...(effectiveClipId ? { clipId: effectiveClipId } : {}),
      };

      this.persistStreamOutcome(parsed, {
        targetMessageId: options.targetMessageId,
        routeTagFields,
        pendingProposalId: turn.pendingProposalId,
      });

      await onDone?.(parsed);
      return parsed;
    } catch (err: any) {
      const baseErr = err instanceof Error ? err : new Error(String(err));
      const finalErr =
        isSystemTrigger &&
        !abortSignal?.aborted &&
        !baseErr.message.includes('任务执行结果未改变')
          ? new Error(`复盘或后续提案生成失败，已记录的任务执行结果未改变：${baseErr.message}`)
          : baseErr;
      if (isSystemTrigger && options.targetMessageId) {
        const target = this.getMessages().find((m) => m.id === options.targetMessageId);
        if (target) {
          this.updateMessage(target.id, {
            metadata: { ...target.metadata, summaryStatus: 'failed', summaryError: finalErr.message },
          });
        }
      }
      console.error(`[DirectorAgent:${this.sessionId}] 流式推演失败:`, finalErr);
      onError?.(finalErr);
      throw finalErr;
    }
  }

  private async prepareTurnExecution(params: {
    message: string;
    attachments?: Array<{ url: string; name?: string }>;
    focus?: AgentFocusContext;
    isSystemTrigger: boolean;
    effectiveRole: RoutedAgentRole;
    effectiveClipId?: string;
    pendingAtStart?: ConversationMessage<TIntent>;
    abortSignal?: AbortSignal;
  }): Promise<{
    agent: Agent;
    workingMessages: CoreMessage[];
    tools: Record<string, any> | undefined;
  }> {
    const {
      message,
      attachments,
      focus,
      isSystemTrigger,
      effectiveRole,
      effectiveClipId,
      pendingAtStart,
      abortSignal,
    } = params;

    if (focus?.location) {
      console.log(
        `[AgentRunner:${this.sessionId}] 视口焦点:`,
        JSON.stringify({ location: focus.location, target: focus.target || null })
      );
    }
    const systemPrompt = await this.buildFullSystemPrompt();

    const attachmentImageRefs: VisionImageRef[] = (attachments || []).map((att, idx) => ({
      mediaUrl: att.url,
      label: att.name || `聊天图片 ${idx + 1}`,
      role: '创作者本轮发送图片',
      note: `本地路径: ${att.url}`,
    }));
    const viewportImageRefs: VisionImageRef[] =
      !isSystemTrigger && focus?.location?.trim()
        ? await this.resolveFocusImages(focus, { hasAttachments: attachmentImageRefs.length > 0 })
        : [];
    const focusImages: ResolvedVisionImage[] = !isSystemTrigger
      ? resolveVisionImages(this.projectId, [...attachmentImageRefs, ...viewportImageRefs])
      : [];

    const extraDetails = !isSystemTrigger && focus ? await this.resolveFocusDetails(focus) : [];
    const focusSection = isSystemTrigger
      ? ''
      : await renderViewportContextSection({
          projectId: this.projectId,
          focus,
          userMessage: message,
          attachments,
          images: focusImages,
          extraDetails,
          abortSignal,
        });

    const serverMessages = this.getWorkingHistory(effectiveRole, effectiveClipId);
    const effectiveHistory = serverMessages.map((m) => ({
      role: m.role,
      content: m.postSummarySpeech || m.content || '',
    }));
    const workingMessages: CoreMessage[] = buildWorkingDialogueTurns(effectiveHistory, message, 12);

    if (!isSystemTrigger && workingMessages.length > 0) {
      const lastTurn = workingMessages[workingMessages.length - 1];
      if (lastTurn.role === 'user' && typeof lastTurn.content === 'string') {
        const nextText = focusSection
          ? `<current_viewport_focus>\n${focusSection}\n</current_viewport_focus>\n\n${lastTurn.content}`
          : lastTurn.content;
        lastTurn.content =
          config.llm.supportsVision && focusImages.length > 0
            ? buildMultimodalUserContent(nextText, focusImages)
            : nextText;
      }
    }

    const tools = this.buildDefaultTools(isSystemTrigger, Boolean(pendingAtStart));
    const effectiveSystemPrompt =
      isSystemTrigger && !tools
        ? `${systemPrompt}\n\n【当前为纯文本阶段复盘模式】：本次无需调用任何工具，也无需发起新提案，请直接以自然语言完整输出专业复盘正文。`
        : isSystemTrigger && pendingAtStart
          ? `${systemPrompt}\n\n本轮是自动复盘，已有待审方案。只汇报已记录的任务事实，使用 chat_only；不得替换、修改、批准或作废待审卡片。`
          : systemPrompt;

    const agent = new Agent({
      id: `${this.sessionId}-director`,
      name: `${this.sessionId}-director`,
      instructions: effectiveSystemPrompt,
      model: LLMProvider.getModel(),
      tools: tools || {},
    });

    return { agent, workingMessages, tools };
  }

  private async consumeStreamAndResolveIntent(params: {
    agent: Agent;
    workingMessages: CoreMessage[];
    tools: Record<string, any> | undefined;
    isSystemTrigger: boolean;
    abortSignal?: AbortSignal;
    onTextChunk?: (chunk: string) => void;
    resolveTurnIntent: (args: any) => any;
  }): Promise<{
    capturedIntent: TIntent | null;
    fullRawText: string;
    streamedReplyText: string;
    rawToolReply: string;
    streamedOutputSource: 'text' | 'tool' | null;
  }> {
    const { agent, workingMessages, tools, isSystemTrigger, abortSignal, onTextChunk, resolveTurnIntent } = params;
    let hasEmittedIntent = false;
    const result = await streamAgentWithCompat(
      agent,
      workingMessages,
      isSystemTrigger
        ? {
            maxSteps: 1,
            ...(tools ? { toolChoice: 'required' as const } : {}),
            experimentalToolCallStreaming: true,
            abortSignal,
          }
        : {
            maxSteps: 4,
            prepareStep: ({ stepNumber, maxSteps }) => {
              if (hasEmittedIntent) return { toolChoice: 'none' };
              if (stepNumber >= maxSteps - 1) {
                return { toolChoice: { type: 'tool', toolName: EMIT_DIRECTOR_INTENT_TOOL_NAME } };
              }
              if (stepNumber === 0 && tools) return { toolChoice: 'required' };
              return { toolChoice: 'auto' };
            },
            experimentalToolCallStreaming: true,
            abortSignal,
          }
    );

    let fullRawText = '';
    let streamedReplyText = '';
    const streamedOutputSource: { current: 'text' | 'tool' | null } = { current: null };

    const extractor = new JsonStreamStringExtractor({
      targetKeys: ['reply'],
      onChunk: (chunk) => {
        streamedReplyText += chunk;
        if (streamedOutputSource.current === null) streamedOutputSource.current = 'tool';
        if (streamedOutputSource.current === 'tool') onTextChunk?.(chunk);
      },
    });

    for await (const part of result.fullStream) {
      if (part.type === 'text-delta') {
        fullRawText += part.textDelta;
        if (streamedOutputSource.current === null && part.textDelta) streamedOutputSource.current = 'text';
        if (streamedOutputSource.current === 'text') onTextChunk?.(part.textDelta);
      } else if (part.type === 'tool-call-delta') {
        if ((part as any).toolName === EMIT_DIRECTOR_INTENT_TOOL_NAME) hasEmittedIntent = true;
        if ((part as any).argsTextDelta) extractor.feed((part as any).argsTextDelta);
      } else if (part.type === 'tool-call' && (part as any).toolName === EMIT_DIRECTOR_INTENT_TOOL_NAME) {
        hasEmittedIntent = true;
      } else if (part.type === 'error') {
        const streamErr = (part as any).error;
        throw streamErr instanceof Error
          ? streamErr
          : new Error(String(streamErr?.message || streamErr || '大模型流式调用异常'));
      }
    }

    let capturedIntent: TIntent | null = null;
    let rawToolReply = '';

    if (tools) {
      let failedArgs: any = undefined;
      try {
        const toolCalls = await result.toolCalls;
        if (Array.isArray(toolCalls) && toolCalls.length > 0) {
          const activeCall =
            toolCalls.slice().reverse().find((call: any) => call.toolName === EMIT_DIRECTOR_INTENT_TOOL_NAME) ||
            toolCalls[0];
          if (activeCall.toolName === EMIT_DIRECTOR_INTENT_TOOL_NAME) {
            failedArgs = activeCall.args;
            if (typeof activeCall.args?.reply === 'string') rawToolReply = activeCall.args.reply;
            capturedIntent = resolveTurnIntent(activeCall.args);
          }
        }
        if (!capturedIntent) throw new Error('未收到有效的导演意图，未启动任务');
      } catch (toolCallErr: any) {
        const errMsg = toolCallErr?.message || String(toolCallErr);
        console.warn(
          `[DirectorAgent:${this.sessionId}] 解析 toolCalls 异常: ${errMsg}`,
          JSON.stringify({
            action: failedArgs?.action,
            tool: failedArgs?.tool || failedArgs?.targetTool,
            operationsCount: Array.isArray(failedArgs?.operations) ? failedArgs.operations.length : 0,
            argKeys: failedArgs && typeof failedArgs === 'object' ? Object.keys(failedArgs) : [],
          })
        );
        const existingSpeech = (rawToolReply || streamedReplyText || fullRawText || '').trim();
        if (isSystemTrigger) {
          const summaryError = new Error(`复盘或后续提案生成失败，已记录的任务执行结果未改变：${errMsg}`);
          onTextChunk?.(`\n\n更正：${summaryError.message}`);
          throw summaryError;
        }

        if (!capturedIntent && !abortSignal?.aborted) {
          try {
            const repaired = await this.repairInvalidIntentCall({
              agent,
              workingMessages,
              existingSpeech,
              errorMessage: errMsg,
              abortSignal,
              resolveIntent: resolveTurnIntent,
            });
            if (repaired?.intent) {
              const repairedIntent = repaired.intent as unknown as SessionActionIntent;
              const repairedAction = repairedIntent.action;
              const repairedReply = (repairedIntent.reply || repaired.reply || '').trim();
              if (repairedAction === 'chat_only') {
                capturedIntent = {
                  ...repaired.intent,
                  reply: `本轮操作未启动。${repairedReply || '请补充要求后重试。'}`,
                  replyOverride: true,
                } as TIntent;
              } else {
                const fallbackReply =
                  repairedAction === 'approve'
                    ? '方案校验已恢复，已确认待审方案，接下来调度执行。'
                    : '已为您整理好可执行方案，尚未启动，请审阅待确认卡片。';
                capturedIntent = {
                  ...repaired.intent,
                  reply: existingSpeech || repairedReply || fallbackReply,
                } as TIntent;
              }
            }
          } catch (repairErr: any) {
            console.warn(`[DirectorAgent:${this.sessionId}] 静默自愈纠偏失败:`, repairErr?.message || errMsg);
          }
        }
        if (!capturedIntent) {
          capturedIntent = {
            action: 'chat_only',
            replyOverride: true,
            reply: '本轮操作未启动：方案解析或校验失败，自动修复未成功。此前的开跑表述不生效，请重试或调整要求。',
          } as TIntent;
        }
      }
    }

    return {
      capturedIntent,
      fullRawText,
      streamedReplyText,
      rawToolReply,
      streamedOutputSource: streamedOutputSource.current,
    };
  }

  private finalizeStreamSpeech(params: {
    capturedIntent: TIntent | null;
    fullRawText: string;
    streamedReplyText: string;
    rawToolReply: string;
    streamedOutputSource: 'text' | 'tool' | null;
    onTextChunk?: (chunk: string) => void;
  }): string {
    const { capturedIntent, fullRawText, streamedReplyText, rawToolReply, streamedOutputSource, onTextChunk } = params;
    const merged = mergeStreamedAndToolReply({
      streamedOutputSource,
      fullRawText,
      streamedReplyText,
      toolReply: rawToolReply || String((capturedIntent as any)?.reply || ''),
    });
    let effectiveText = merged.finalText;

    if (
      (capturedIntent as any)?.action === 'chat_only' &&
      (capturedIntent as any)?.reply &&
      (capturedIntent as any).reply !== rawToolReply
    ) {
      (capturedIntent as any).replyOverride = true;
    }
    if ((capturedIntent as any)?.replyOverride) {
      effectiveText = String((capturedIntent as any).reply || '').trim();
      onTextChunk?.(`${fullRawText || streamedReplyText ? '\n\n更正：' : ''}${effectiveText}`);
    } else if (merged.appendChunk) {
      onTextChunk?.(merged.appendChunk);
    }

    if ((capturedIntent as any)?.action === 'approve') {
      effectiveText = effectiveText.trim();
    }

    if (!effectiveText && capturedIntent) {
      const intentObj = capturedIntent as any;
      const actTitle = intentObj.title || '制片工序';
      effectiveText =
        intentObj.action === 'approve'
          ? `**授权确认，开跑。**\n\n方案已锁定，我现在授权启动【${actTitle}】工序，正在调度物理引擎落盘。`
          : intentObj.description || `已为您出具【${actTitle}】方案，请创作者审阅。`;
    }

    return sanitizeAssistantSpeech(effectiveText);
  }

  private persistStreamOutcome(
    parsed: ParsedIntentResult<TIntent>,
    opts: {
      targetMessageId?: string;
      routeTagFields: Partial<ConversationMessage<TIntent>>;
      pendingProposalId: string | null;
    }
  ): void {
    const action = (parsed.intent as any)?.action;
    if (opts.targetMessageId) {
      const existingMessages = this.getMessages();
      let target = existingMessages.find((m) => m.id === opts.targetMessageId);
      if (!target && opts.targetMessageId.startsWith('msg_task_')) {
        const tid = opts.targetMessageId.replace(/^msg_task_/, '');
        target = existingMessages.find((m) => m.taskId === tid);
      }
      if (!target) {
        target = existingMessages.find((m) => m.taskId === opts.targetMessageId);
      }
      if (!target) throw new Error(`未找到复盘目标消息: ${opts.targetMessageId}`);
      const isPlanMessage = Array.isArray(target.planSteps) && target.planSteps.length > 0;
      const singleStatus = target.taskStatus === 'failed' || target.taskStatus === 'cancelled'
        ? target.taskStatus
        : 'completed';
      this.updateMessage(target.id, {
        postSummarySpeech: parsed.cleanText,
        ...(target.content ? {} : { content: parsed.cleanText }),
        ...(isPlanMessage
          ? {}
          : {
              taskStatus: singleStatus,
              ...(singleStatus === 'completed' ? { taskProgress: { percent: 100, message: '推演完成' } } : {}),
            }),
        metadata: { ...target.metadata, summaryStatus: 'completed' },
      });
      parsed.messageId = target.id;

      if (action === 'propose') {
        let enrichedProposal = parsed.intent as any;
        if (isPlanMessage && target.metadata?.masterPlan && enrichedProposal) {
          const prevScope = target.metadata.planScope;
          const prevPhases = Array.isArray(target.metadata.planPhases) ? target.metadata.planPhases : [];
          const hydratedSteps = hydratePlanSteps(target.planSteps || [], Boolean(target.metadata?.masterPlanStopped));
          const completedPhaseIds = new Set(
            prevPhases
              .filter((p: any) => {
                const pSteps = hydratedSteps.filter((s) => s.phaseId === p.phaseId);
                return pSteps.length > 0 && pSteps.every((s) => s.status === 'completed');
              })
              .map((p: any) => p.phaseId)
          );
          const remainingPhases = prevPhases.filter((p: any) => !completedPhaseIds.has(p.phaseId));
          const newPhases = Array.isArray(enrichedProposal.planPhases) ? enrichedProposal.planPhases : [];
          const existingIds = new Set(newPhases.map((p: any) => p.phaseId));
          const mergedPhases = [
            ...newPhases,
            ...remainingPhases.filter((p: any) => !existingIds.has(p.phaseId)),
          ];
          enrichedProposal = {
            ...enrichedProposal,
            ...(prevScope
              ? {
                  planScope: {
                    ...prevScope,
                    ...(enrichedProposal.planScope || {}),
                    endPhase: prevScope.endPhase,
                  },
                }
              : {}),
            ...(mergedPhases.length > 0 ? { planPhases: mergedPhases } : {}),
          };
          parsed.intent = enrichedProposal;
        }
        const cleanMetadata: Record<string, any> = { ...(target.metadata || {}), summaryStatus: 'completed' };
        delete cleanMetadata.approvedProposalId;
        this.updateMessage(target.id, {
          proposal: parsed.intent || undefined,
          proposalResolved: false,
          metadata: cleanMetadata,
        });
      }
      return;
    }

    const isApprove = action === 'approve';
    const savedEntry = this.appendMessage({
      role: 'assistant',
      content: parsed.cleanText,
      ...opts.routeTagFields,
      leadInSpeech: isApprove ? parsed.cleanText : undefined,
      proposal: parsed.intent || undefined,
      proposalResolved: isApprove,
      ...(isApprove && opts.pendingProposalId ? { metadata: { approvedProposalId: opts.pendingProposalId } } : {}),
    });
    if (isApprove && opts.pendingProposalId) {
      this.updateMessage(opts.pendingProposalId, { proposalResolved: true });
    }
    parsed.messageId = savedEntry.id;
  }

  public async buildFullSystemPrompt(): Promise<string> {
    const basePrompt = await this.assembleSystemPrompt();
    return composeFullDirectorPrompt({
      basePrompt,
      sessionStateSection: this.renderSessionStateSection(),
      projectId: this.projectId,
      specs: this.getIntentToolSpecs(),
    });
  }

  /**
   * 通用多模态视觉钩子：根据视口焦点分派收集可见图片清单，
   * 自动按配置走「原生多模态直传」或「通用 VLM 视觉感知」。
   */
  protected resolveFocusImages(
    focus: AgentFocusContext,
    ctx?: { hasAttachments?: boolean }
  ): VisionImageRef[] | Promise<VisionImageRef[]> {
    const kind = focus.target?.kind;
    if (kind === 'shot' || /分镜|镜头|storyboard/i.test(focus.location || '')) {
      return resolveStoryboardFocusImages(this.projectId, this.resolveEffectiveClipId(), focus);
    }
    const activeTab = focus.meta?.activeTab;
    if (
      kind === 'character' ||
      kind === 'location' ||
      kind === 'item' ||
      activeTab === 'characters' ||
      activeTab === 'locations' ||
      activeTab === 'items' ||
      /定妆|lookdev/i.test(focus.location || '')
    ) {
      return resolveLookdevFocusImages(this.projectId, focus, ctx);
    }
    return [];
  }

  protected renderSessionStateSection(): string {
    if (this.getIntentToolSpecs().length === 0) return '';
    return inspectSessionState({
      projectId: this.projectId,
      sessionId: this.sessionId,
      messages: this.getMessages(),
    });
  }

  protected hasPendingProposal(): boolean {
    return this.getMessages().some((m) => Boolean(m.proposal && !m.proposalResolved));
  }

  protected async repairInvalidIntentCall(ctx: {
    agent: Agent;
    workingMessages: CoreMessage[];
    existingSpeech: string;
    errorMessage: string;
    abortSignal?: AbortSignal;
    resolveIntent?: (args: any) => any;
  }): Promise<{ intent: TIntent; reply?: string } | null> {
    return IntentRepairEngine.repair({
      sessionId: this.sessionId,
      agent: ctx.agent,
      workingMessages: ctx.workingMessages,
      existingSpeech: ctx.existingSpeech,
      errorMessage: ctx.errorMessage,
      resolveIntent: ctx.resolveIntent || ((args) => this.resolveDirectorIntent(args)),
      abortSignal: ctx.abortSignal,
    });
  }

  /**
   * 将大模型触发的 emit_director_intent 意图识别调用解析为规范的 SessionActionIntent
   * 委托给独立的 DirectorIntentResolver 处理客观门禁与类型校验 (SSOT)
   */
  protected resolveDirectorIntent(args: any, turn?: TurnIntentContext): any {
    const messages = this.getMessages();
    const lastPendingMsg = [...messages].reverse().find((m) => m.proposal && !m.proposalResolved);
    const pendingProposal = lastPendingMsg?.proposal as any;
    const blocked = (reply: string) => ({ action: 'chat_only', title: '', params: {}, reply, replyOverride: true });
    if (turn?.isSystemTrigger) {
      if (args?.action === 'approve' || args?.action === 'modify' || args?.invalidatePendingProposal === true) {
        return blocked('自动复盘不改变待审方案，也不授权执行。已有任务结果保持不变。');
      }
      if (args?.action === 'propose' && (turn.pendingProposalId || lastPendingMsg)) {
        return blocked('已有待审方案，本次复盘不另建或替换卡片。已有任务结果保持不变。');
      }
    } else if (turn && (args?.action !== 'chat_only' || args?.invalidatePendingProposal === true)) {
      if ((lastPendingMsg?.id || null) !== turn.pendingProposalId ||
        (lastPendingMsg ? JSON.stringify(lastPendingMsg.proposal) : null) !== turn.pendingProposalSnapshot) {
        return blocked('待审方案已变化，本轮未批准或修改任何方案。请查看最新卡片后重新确认。');
      }
    }
    try {
      return DirectorIntentResolver.resolve({
        args,
        projectId: this.projectId,
        specs: this.getIntentToolSpecs(),
        pendingProposal,
        clipId: (this as any).clipId,
        sessionId: this.sessionId,
      });
    } finally {
      // 已识别替换诉求时，即使新方案校验失败，旧方案也不能继续获批。
      // 按消息 ID 关闭本次读取的提案，避免误关并发写入的新卡片。
      if (!turn?.isSystemTrigger && lastPendingMsg && (args?.action === 'propose' || args?.action === 'modify' ||
        (args?.action === 'chat_only' && args.invalidatePendingProposal === true))) {
        this.updateMessage(lastPendingMsg.id, { proposalResolved: true });
        if (turn) {
          turn.pendingProposalId = null;
          turn.pendingProposalSnapshot = null;
        }
      }
    }
  }

  private resolveEffectiveClipId(): string {
    if (this.clipId) return this.clipId;
    const project = ProjectStore.getInstance().getProject(this.projectId);
    const clips: Array<{ id: string }> = project?.artifacts?.screenplay_json?.clips || [];
    return clips[0]?.id || '';
  }

  protected getIntentToolSpecs(): SubmittableToolSpec[] {
    const clipId = this.resolveEffectiveClipId();
    return [
      ...plannerCapabilities(),
      ...lookdevCapabilities(),
      ...(clipId ? storyboardCapabilities(clipId) : []),
      ...gameAssemblyCapabilities(),
    ];
  }

  protected buildDefaultTools(
    isSystemTrigger = false,
    hasPendingProposal = this.hasPendingProposal()
  ): Record<string, any> | undefined {
    const latestMasterPlan = [...this.getMessages()]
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
      this.getIntentToolSpecs(),
      isSystemTrigger,
      { hasPendingProposal, hasRunningPlan, hasPausedPlan }
    );
    const skillTools = isSystemTrigger ? undefined : createSkillTools();
    if (!intentTools && !skillTools) return undefined;
    return {
      ...(intentTools || {}),
      ...(skillTools || {}),
    };
  }

  protected assembleSystemPrompt(): string {
    return assembleDirectorBasePrompt(this.projectId, this.resolveEffectiveClipId());
  }

  protected resolveFocusDetails(focus: AgentFocusContext): string[] {
    if (!focus.target?.id) return [];
    if (
      focus.target.kind === 'character' ||
      focus.target.kind === 'location' ||
      focus.target.kind === 'item'
    ) {
      return resolveLookdevFocusDetails(this.projectId, focus.target.id);
    }
    if (focus.target.kind === 'shot') {
      return resolveStoryboardFocusDetails(
        this.projectId,
        this.resolveEffectiveClipId(),
        focus.target.id
      );
    }
    return [];
  }

  public getPostTaskPrompt(task: any, taskTitle: string): string {
    return buildDirectorPostTaskPrompt(this.getIntentToolSpecs(), task, taskTitle);
  }
}

registerSummaryDelegate({
  async runSummaryStream(params) {
    const agent = new DirectorAgent({
      projectId: params.projectId,
      sessionId: params.sessionId,
      clipId: params.clipId,
    });
    await agent.stream({
      message: params.message,
      isSystemTrigger: true,
      targetMessageId: params.targetMessageId,
      routedAgent: params.routedAgent,
      clipId: params.clipId,
      focus: params.focus,
      onTextChunk: params.onTextChunk,
    });
  },
  getPostTaskPrompt(projectId, sessionId, clipId, task, title) {
    return new DirectorAgent({ projectId, sessionId, clipId }).getPostTaskPrompt(task, title);
  },
});
