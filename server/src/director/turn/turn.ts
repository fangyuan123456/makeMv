/**
 * director/turn/turn.ts
 * 每轮执行编排：装配系统提示词、多模态视口、对话历史与工具，构建本轮临时 Agent。
 * 视口解析 / 提示词装配 / 工具装配均通过注入的 host 回调完成，本模块负责组装顺序。
 */

import { Agent } from '@mastra/core/agent';
import type { CoreMessage } from 'ai';
import { LLMProvider } from '../../llm/index.js';
import {
  buildMultimodalUserContent,
  resolveVisionImages,
  type ResolvedVisionImage,
  type VisionImageRef,
} from '../../llm/vision-perception.js';
import { config } from '../../utils/config.js';
import { buildWorkingDialogueTurns } from '../../llm/compat/streamAgent.js';
import { renderViewportContextSection } from './viewport.js';
import type {
  AgentFocusContext,
  ConversationMessage,
} from '../types.js';

export interface TurnPrepHost<TIntent> {
  projectId: string;
  sessionId: string;
  buildFullSystemPrompt(): Promise<string>;
  resolveFocusImages(
    focus: AgentFocusContext,
    ctx?: { hasAttachments?: boolean }
  ): VisionImageRef[] | Promise<VisionImageRef[]>;
  resolveFocusDetails(focus: AgentFocusContext): string[];
  getWorkingHistory(): ConversationMessage<TIntent>[];
  buildDefaultTools(
    isSystemTrigger: boolean,
    hasPendingProposal: boolean
  ): Record<string, any> | undefined;
}

export interface PrepareTurnParams<TIntent = any> {
  message: string;
  attachments?: Array<{ url: string; name?: string }>;
  focus?: AgentFocusContext;
  isSystemTrigger: boolean;
  effectiveClipId?: string;
  pendingAtStart?: ConversationMessage<TIntent>;
  abortSignal?: AbortSignal;
}

export interface PrepareTurnResult {
  agent: Agent;
  workingMessages: CoreMessage[];
  tools: Record<string, any> | undefined;
}

export async function prepareTurnExecution<TIntent>(
  params: PrepareTurnParams<TIntent> & { host: TurnPrepHost<TIntent> }
): Promise<PrepareTurnResult> {
  const {
    message,
    attachments,
    focus,
    isSystemTrigger,
    pendingAtStart,
    abortSignal,
    host,
  } = params;

  if (focus?.location) {
    console.log(
      `[AgentRunner:${host.sessionId}] 视口焦点:`,
      JSON.stringify({ location: focus.location, target: focus.target || null })
    );
  }
  const systemPrompt = await host.buildFullSystemPrompt();

  const attachmentImageRefs: VisionImageRef[] = (attachments || []).map((att, idx) => ({
    mediaUrl: att.url,
    label: att.name || `聊天图片 ${idx + 1}`,
    role: '创作者本轮发送图片',
    note: `本地路径: ${att.url}`,
  }));
  const viewportImageRefs: VisionImageRef[] =
    !isSystemTrigger && focus?.location?.trim()
      ? await host.resolveFocusImages(focus, { hasAttachments: attachmentImageRefs.length > 0 })
      : [];
  const focusImages: ResolvedVisionImage[] = !isSystemTrigger
    ? resolveVisionImages(host.projectId, [...attachmentImageRefs, ...viewportImageRefs])
    : [];

  const extraDetails = !isSystemTrigger && focus ? host.resolveFocusDetails(focus) : [];
  const focusSection = isSystemTrigger
    ? ''
    : await renderViewportContextSection({
        projectId: host.projectId,
        focus,
        userMessage: message,
        attachments,
        images: focusImages,
        extraDetails,
        abortSignal,
      });

  const serverMessages = host.getWorkingHistory();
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

  const tools = host.buildDefaultTools(isSystemTrigger, Boolean(pendingAtStart));
  const effectiveSystemPrompt =
    isSystemTrigger && !tools
      ? `${systemPrompt}\n\n【当前为纯文本阶段复盘模式】：本次无需调用任何工具，也无需发起新提案，请直接以自然语言完整输出专业复盘正文。`
      : isSystemTrigger && pendingAtStart
        ? `${systemPrompt}\n\n本轮是自动复盘，已有待审方案。只汇报已记录的任务事实，使用 chat_only；不得替换、修改、批准或作废待审卡片。`
        : systemPrompt;

  const agent = new Agent({
    id: `${host.sessionId}-director`,
    name: `${host.sessionId}-director`,
    instructions: effectiveSystemPrompt,
    model: LLMProvider.getModel(),
    tools: tools || {},
  });

  return { agent, workingMessages, tools };
}
