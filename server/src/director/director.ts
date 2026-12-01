/**
 * director/director.ts
 * 唯一全能 AI 总导演会话协调器 (DirectorAgent SSOT)。
 *
 * 本文件只保留协调骨架：会话状态入口 + stream 驱动流 + 可覆写钩子。
 * 六类职责已拆到同目录协作者：
 * - director-route.ts       路由标签推导与入口分发
 * - director-turn.ts        每轮执行编排（提示词/视口/工具/Agent 构建）
 * - director-stream.ts      流式执行与意图捕获/自愈
 * - director-speech.ts      流式文案收口
 * - director-persistence.ts 结果落库
 * - director-intent-gate.ts turn 级意图门禁
 * - director-tools.ts       工具装配
 */

import type { Agent } from '@mastra/core/agent';
import type { CoreMessage } from 'ai';
import type { VisionImageRef } from '../llm/vision-perception.js';
import {
  resolveLookdevFocusDetails,
  resolveLookdevFocusImages,
} from './domains/lookdev.js';
import {
  resolveStoryboardFocusDetails,
  resolveStoryboardFocusImages,
} from './domains/storyboard.js';
import {
  inspectSessionState,
  approveProposal as approveSavedProposal,
} from './context.js';
import {
  IntentRepairEngine,
  renderIntentRepairHints,
} from './intent.js';
import {
  assembleDirectorBasePrompt,
  buildDirectorPostTaskPrompt,
  composeFullDirectorPrompt,
} from './prompt-builder.js';
import { AgentSessionStore } from './session-store.js';
import { registerSummaryDelegate } from './summary-runner.js';
import { registerCheckpointDelegate } from './checkpoint-runner.js';
import { applyIntent } from './apply-intent.js';
import {
  DirectorDispatcher,
} from './director-route.js';
import {
  prepareTurnExecution as runPrepareTurnExecution,
  type TurnPrepHost,
} from './director-turn.js';
import {
  consumeStreamAndResolveIntent as runConsumeStream,
  type StreamRepairContext,
  type StreamOutcome,
  type TurnIntentContext,
} from './director-stream.js';
import { finalizeStreamSpeech as runFinalizeSpeech } from './director-speech.js';
import {
  persistStreamOutcome as runPersistOutcome,
  type PersistenceStore,
} from './director-persistence.js';
import { resolveTurnIntent as gateTurnIntent } from './director-intent-gate.js';
import {
  buildDefaultTools as assembleDefaultTools,
  getIntentToolSpecs as collectIntentToolSpecs,
  hasPendingProposal as detectPendingProposal,
  resolveEffectiveClipId as lookupEffectiveClipId,
  type ToolsHost,
} from './director-tools.js';
import type {
  ConversationMessage,
  ParsedIntentResult,
  AgentStreamOptions,
  AgentFocusContext,
  RoutedAgentRole,
  SubmittableToolSpec,
  SessionActionIntent,
} from './types.js';

export type { DirectorDispatchOptions } from './director-route.js';

export interface DirectorAgentOptions {
  projectId: string;
  sessionId?: string;
  clipId?: string;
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

  public static dispatchStream = DirectorDispatcher.dispatchStream;

  public getMessages(): ConversationMessage<TIntent>[] {
    return this.sessionStore.getMessages();
  }

  /**
   * 单 agent 会话：路由标签只用于消息来源徽章与视口上下文，
   * 不再按 sessionId 分派到不同 agent，也不按标签过滤历史。
   */
  public resolveAgentRole(explicitRole?: RoutedAgentRole): RoutedAgentRole {
    return explicitRole || 'generic';
  }

  public resolveClipId(explicitClipId?: string): string | undefined {
    return explicitClipId || (this.clipId?.trim() || undefined);
  }

  private getWorkingHistory(): ConversationMessage<TIntent>[] {
    return this.getMessages();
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
   * 流式推演驱动流：落盘用户发言 → 编排本轮执行 → 消费流并裁决意图 → 文案收口 → 落库。
   * 各步骤的具体实现委托给同目录协作者，本方法只负责顺序与状态传递。
   */
  public async stream(options: AgentStreamOptions<TIntent>): Promise<ParsedIntentResult<TIntent>> {
    const { message, attachments, focus, isSystemTrigger, abortSignal, onTextChunk, onError } = options;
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
        pendingNote: turn.pendingProposalId
          ? '原方案卡片仍在待审：可以换个说法重试，或直接点确认按原方案执行。'
          : undefined,
      });

      const effectiveText = this.finalizeStreamSpeech({
        ...streamResult,
        onTextChunk,
      });

      if (!effectiveText && !streamResult.capturedIntent) {
        return { cleanText: '', intent: null };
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
    const host: TurnPrepHost<TIntent> = {
      projectId: this.projectId,
      sessionId: this.sessionId,
      buildFullSystemPrompt: () => this.buildFullSystemPrompt(),
      resolveFocusImages: (focus, ctx) => this.resolveFocusImages(focus, ctx),
      resolveFocusDetails: (focus) => this.resolveFocusDetails(focus),
      getWorkingHistory: () => this.getWorkingHistory(),
      buildDefaultTools: (isSystemTrigger, hasPending) => this.buildDefaultTools(isSystemTrigger, hasPending),
    };
    return runPrepareTurnExecution({ ...params, host });
  }

  private async consumeStreamAndResolveIntent(params: {
    agent: Agent;
    workingMessages: CoreMessage[];
    tools: Record<string, any> | undefined;
    isSystemTrigger: boolean;
    abortSignal?: AbortSignal;
    onTextChunk?: (chunk: string) => void;
    resolveTurnIntent: (args: any) => any;
    pendingNote?: string;
  }): Promise<StreamOutcome<TIntent>> {
    const repairInvalidIntentCall = (ctx: StreamRepairContext) => this.repairInvalidIntentCall(ctx);
    return runConsumeStream<TIntent>({ ...params, sessionId: this.sessionId, repairInvalidIntentCall });
  }

  private finalizeStreamSpeech(params: {
    capturedIntent: TIntent | null;
    fullRawText: string;
    streamedReplyText: string;
    rawToolReply: string;
    streamedOutputSource: 'text' | 'tool' | null;
    onTextChunk?: (chunk: string) => void;
  }): string {
    return runFinalizeSpeech(params);
  }

  private persistStreamOutcome(
    parsed: ParsedIntentResult<TIntent>,
    opts: {
      targetMessageId?: string;
      routeTagFields: Partial<ConversationMessage<TIntent>>;
      pendingProposalId: string | null;
    }
  ): void {
    const store: PersistenceStore<TIntent> = {
      getMessages: () => this.getMessages(),
      updateMessage: (id, patch) => this.updateMessage(id, patch),
      appendMessage: (record) => this.appendMessage(record),
    };
    runPersistOutcome(parsed, opts, store);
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
    const host: ToolsHost<TIntent> = {
      projectId: this.projectId,
      clipId: this.clipId,
      getMessages: () => this.getMessages(),
      resolveEffectiveClipId: () => this.resolveEffectiveClipId(),
      getIntentToolSpecs: () => this.getIntentToolSpecs(),
    };
    return detectPendingProposal(host);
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
      legalHints: renderIntentRepairHints(this.getIntentToolSpecs()),
    });
  }

  /**
   * 将大模型触发的 emit_director_intent 意图识别调用解析为规范的 SessionActionIntent。
   * turn 级门禁委托 director-intent-gate，客观校验委托 DirectorIntentResolver。
   */
  protected resolveDirectorIntent(args: any, turn?: TurnIntentContext): any {
    return gateTurnIntent<TIntent>(args, turn, {
      projectId: this.projectId,
      sessionId: this.sessionId,
      clipId: this.clipId,
      getMessages: () => this.getMessages(),
      getIntentToolSpecs: () => this.getIntentToolSpecs(),
      updateMessage: (id, patch) => this.updateMessage(id, patch),
    });
  }

  private resolveEffectiveClipId(): string {
    return lookupEffectiveClipId(this.projectId, this.clipId);
  }

  protected getIntentToolSpecs(): SubmittableToolSpec[] {
    return collectIntentToolSpecs({ resolveEffectiveClipId: () => this.resolveEffectiveClipId() });
  }

  protected buildDefaultTools(
    isSystemTrigger = false,
    hasPendingProposal = this.hasPendingProposal()
  ): Record<string, any> | undefined {
    const host: ToolsHost<TIntent> = {
      projectId: this.projectId,
      clipId: this.clipId,
      getMessages: () => this.getMessages(),
      resolveEffectiveClipId: () => this.resolveEffectiveClipId(),
      getIntentToolSpecs: () => this.getIntentToolSpecs(),
    };
    return assembleDefaultTools(host, isSystemTrigger, hasPendingProposal);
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

registerCheckpointDelegate({
  async runCheckpointStream(params) {
    const agent = new DirectorAgent({
      projectId: params.projectId,
      sessionId: params.sessionId,
    });
    const result = await agent.stream({
      message: params.message,
      isSystemTrigger: true,
    });
    return applyIntent(result, 'checkpoint', {
      projectId: params.projectId,
      sessionId: params.sessionId,
      director: agent,
    });
  },
});

registerSummaryDelegate({
  async runSummaryStream(params) {
    const agent = new DirectorAgent({
      projectId: params.projectId,
      sessionId: params.sessionId,
      clipId: params.clipId,
    });
    const result = await agent.stream({
      message: params.message,
      isSystemTrigger: true,
      targetMessageId: params.targetMessageId,
      routedAgent: params.routedAgent,
      clipId: params.clipId,
      focus: params.focus,
      onTextChunk: params.onTextChunk,
    });
    await applyIntent(result, 'summary', {
      projectId: params.projectId,
      sessionId: params.sessionId,
      director: agent,
    });
  },
  getPostTaskPrompt(projectId, sessionId, clipId, task, title) {
    return new DirectorAgent({ projectId, sessionId, clipId }).getPostTaskPrompt(task, title);
  },
});
