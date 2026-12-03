/**
 * director/director.ts
 * 唯一全能 AI 总导演会话协调器 (DirectorAgent SSOT)。
 *
 * 本文件只保留协调骨架：会话状态入口 + stream 驱动流 + 可覆写钩子。
 * 一轮对话按 turn → intent → plan → session 四段推进，同名子目录即阅读地图：
 * - turn/    本轮怎么执行：装配(turn)、流式消费(stream)、文案收口(speech)、
 *            落库(persistence)、入口分发(route)、工具集(tools)、视口上下文(viewport)
 * - intent/  模型想做什么：意图解析与自愈(intent)、计划编译(plan-compile)、turn 级门禁(gate)
 * - plan/    要做成什么：工序目录(pipeline-catalog)、计划编排(plan-orchestrator)、检查点(checkpoint-runner)、
 *            计划步骤纯函数(plan-steps)、意图落地(apply-intent)
 * - session/ 记忆从哪来：会话存储(session-store)、态势与提案批准(context)、
 *            任务健康快照(task-health)、任务复盘(summary-runner)
 * - domains/ 场景特定的可视焦点与工具集（角色定妆/场景/分镜/游戏装配）
 *
 * 上层入口只有 stream()：读它一个方法就能看清整条链路，细节再按上表下钻。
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
} from './session/context.js';
import {
  IntentRepairEngine,
  renderIntentRepairHints,
} from './intent/intent.js';
import {
  assembleDirectorBasePrompt,
  buildDirectorPostTaskPrompt,
  composeFullDirectorPrompt,
} from './prompt-builder.js';
import { AgentSessionStore } from './session/session-store.js';
import { captureTurnSnapshot } from './session/snapshot.js';
import { registerSummaryDelegate } from './session/summary-runner.js';
import { registerCheckpointDelegate } from './plan/checkpoint-runner.js';
import { applyIntent } from './plan/apply-intent.js';
import {
  DirectorDispatcher,
} from './turn/route.js';
import {
  prepareTurnExecution as runPrepareTurnExecution,
  type PrepareTurnParams,
  type PrepareTurnResult,
  type TurnPrepHost,
} from './turn/turn.js';
import {
  consumeStreamAndResolveIntent as runConsumeStream,
  type ConsumeStreamParams,
  type StreamOutcome,
  type StreamRepairContext,
  type TurnIntentContext,
} from './turn/stream.js';
import { finalizeStreamSpeech as runFinalizeSpeech, type FinalizeSpeechParams } from './turn/speech.js';
import {
  persistStreamOutcome as runPersistOutcome,
  type PersistOutcomeOptions,
  type PersistenceStore,
} from './turn/persistence.js';
import { resolveTurnIntent as gateTurnIntent } from './intent/gate.js';
import {
  buildDefaultTools as assembleDefaultTools,
  getIntentToolSpecs as collectIntentToolSpecs,
  hasPendingProposal as detectPendingProposal,
  resolveEffectiveClipId as lookupEffectiveClipId,
  type ToolsHost,
} from './turn/tools.js';
import type {
  ConversationMessage,
  ParsedIntentResult,
  AgentStreamOptions,
  AgentFocusContext,
  SubmittableToolSpec,
  SessionActionIntent,
} from './types.js';

export type { DirectorDispatchOptions } from './turn/route.js';

interface DirectorAgentOptions {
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

  public resolveClipId(explicitClipId?: string): string | undefined {
    return explicitClipId || (this.clipId?.trim() || undefined);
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
    const effectiveClipId = this.resolveClipId(options.clipId);
    const focusTagFields = {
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
    const resolveTurnIntent = (args: any) => this.resolveDirectorIntent(args, turn, effectiveClipId);

    if (!isSystemTrigger && !options.skipUserMessagePersist) {
      const userMessageId = `msg_user_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      captureTurnSnapshot(this.projectId, userMessageId);
      this.appendMessage({
        id: userMessageId,
        role: 'user',
        content: message,
        ...focusTagFields,
        ...(attachments?.length ? { attachments } : {}),
      });
    }

    try {
      const { agent, workingMessages, tools } = await this.prepareTurnExecution({
        message,
        attachments,
        focus,
        isSystemTrigger: Boolean(isSystemTrigger),
        effectiveClipId,
        pendingAtStart,
        historyMessages: allMessagesAtStart,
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
        ...(effectiveClipId ? { clipId: effectiveClipId } : {}),
      };

      if (!abortSignal?.aborted && !options.skipOutcomePersist) {
        this.persistStreamOutcome(parsed, {
          targetMessageId: options.targetMessageId,
          focusTagFields,
          pendingProposalId: turn.pendingProposalId,
        });
      }

      return parsed;
    } catch (err: any) {
      const baseErr = err instanceof Error ? err : new Error(String(err));
      const isAborted = Boolean(abortSignal?.aborted) || baseErr.name === 'AbortError';
      if (isAborted) {
        const abortErr = baseErr.name === 'AbortError'
          ? baseErr
          : Object.assign(new Error(baseErr.message || '流式推演已中止'), { name: 'AbortError' });
        throw abortErr;
      }
      const finalErr =
        isSystemTrigger &&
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

  private async prepareTurnExecution(params: PrepareTurnParams<TIntent>): Promise<PrepareTurnResult> {
    const clipOverride = params.effectiveClipId;
    const host: TurnPrepHost<TIntent> = {
      projectId: this.projectId,
      sessionId: this.sessionId,
      buildFullSystemPrompt: () => this.buildFullSystemPrompt(clipOverride),
      resolveFocusImages: (focus, ctx) => this.resolveFocusImages(focus, ctx, clipOverride),
      resolveFocusDetails: (focus) => this.resolveFocusDetails(focus, clipOverride),
      buildDefaultTools: (isSystemTrigger, hasPending) => this.buildDefaultTools(isSystemTrigger, hasPending, clipOverride),
    };
    return runPrepareTurnExecution({ ...params, host });
  }

  private async consumeStreamAndResolveIntent(
    params: ConsumeStreamParams<TIntent>
  ): Promise<StreamOutcome<TIntent>> {
    const repairInvalidIntentCall = (ctx: StreamRepairContext) => this.repairInvalidIntentCall(ctx);
    return runConsumeStream<TIntent>({
      ...params,
      projectId: this.projectId,
      sessionId: this.sessionId,
      repairInvalidIntentCall,
    });
  }

  private finalizeStreamSpeech(params: FinalizeSpeechParams<TIntent>): string {
    return runFinalizeSpeech(params);
  }

  private persistStreamOutcome(
    parsed: ParsedIntentResult<TIntent>,
    opts: PersistOutcomeOptions<TIntent>
  ): void {
    const store: PersistenceStore<TIntent> = {
      getMessages: () => this.getMessages(),
      updateMessage: (id, patch) => this.updateMessage(id, patch),
      appendMessage: (record) => this.appendMessage(record),
    };
    runPersistOutcome(parsed, opts, store);
  }

  public async buildFullSystemPrompt(explicitClipId?: string): Promise<string> {
    const basePrompt = await this.assembleSystemPrompt(explicitClipId);
    return composeFullDirectorPrompt({
      basePrompt,
      sessionStateSection: this.renderSessionStateSection(),
      projectId: this.projectId,
      specs: this.getIntentToolSpecs(explicitClipId),
    });
  }

  /**
   * 通用多模态视觉钩子：根据视口焦点分派收集可见图片清单，
   * 自动按配置走「原生多模态直传」或「通用 VLM 视觉感知」。
   */
  protected resolveFocusImages(
    focus: AgentFocusContext,
    ctx?: { hasAttachments?: boolean },
    explicitClipId?: string
  ): VisionImageRef[] | Promise<VisionImageRef[]> {
    const kind = focus.target?.kind;
    if (kind === 'shot' || /分镜|镜头|storyboard/i.test(focus.location || '')) {
      return resolveStoryboardFocusImages(this.projectId, this.resolveEffectiveClipId(explicitClipId), focus);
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
   * turn 级门禁委托 intent/gate，客观校验委托 DirectorIntentResolver。
   */
  protected resolveDirectorIntent(args: any, turn?: TurnIntentContext, explicitClipId?: string): any {
    const effectiveClip = explicitClipId || this.clipId;
    return gateTurnIntent<TIntent>(args, turn, {
      projectId: this.projectId,
      sessionId: this.sessionId,
      clipId: effectiveClip,
      getMessages: () => this.getMessages(),
      getIntentToolSpecs: () => this.getIntentToolSpecs(effectiveClip),
      updateMessage: (id, patch) => this.updateMessage(id, patch),
    });
  }

  private resolveEffectiveClipId(explicitClipId?: string): string {
    return lookupEffectiveClipId(this.projectId, explicitClipId || this.clipId);
  }

  protected getIntentToolSpecs(explicitClipId?: string): SubmittableToolSpec[] {
    return collectIntentToolSpecs({
      projectId: this.projectId,
      resolveEffectiveClipId: () => this.resolveEffectiveClipId(explicitClipId),
    });
  }

  protected buildDefaultTools(
    isSystemTrigger = false,
    hasPendingProposal = this.hasPendingProposal(),
    explicitClipId?: string
  ): Record<string, any> | undefined {
    const effectiveClip = explicitClipId || this.clipId;
    const host: ToolsHost<TIntent> = {
      projectId: this.projectId,
      clipId: effectiveClip,
      getMessages: () => this.getMessages(),
      resolveEffectiveClipId: () => this.resolveEffectiveClipId(effectiveClip),
      getIntentToolSpecs: () => this.getIntentToolSpecs(effectiveClip),
    };
    return assembleDefaultTools(host, isSystemTrigger, hasPendingProposal);
  }

  protected assembleSystemPrompt(explicitClipId?: string): string {
    return assembleDirectorBasePrompt(this.projectId, this.resolveEffectiveClipId(explicitClipId));
  }

  protected resolveFocusDetails(focus: AgentFocusContext, explicitClipId?: string): string[] {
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
        this.resolveEffectiveClipId(explicitClipId),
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
      skipOutcomePersist: true,
    });
    // 检查点二次意图识别作为原卡片的隐藏步骤，直接续写原卡片而不新建气泡
    result.messageId = params.messageId;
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
