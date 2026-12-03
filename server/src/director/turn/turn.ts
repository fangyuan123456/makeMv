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
import { renderViewportContextSection } from './viewport.js';
import type {
  AgentFocusContext,
  ConversationMessage,
} from '../types.js';

const MAX_HISTORY_MESSAGES = 12;

/**
 * 从 AgentSessionStore 持久化聊天记录投影最近 N 条规范化 CoreMessage，
 * 作为模型上下文记忆的唯一事实源（彻底取代独立的 LibSQL mastra.db 双写记忆）。
 */
export function projectConversationHistory<TIntent = any>(
  messages: ConversationMessage<TIntent>[] | undefined,
  maxMessages = MAX_HISTORY_MESSAGES
): CoreMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const projected: CoreMessage[] = [];
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    let text = '';
    if (m.role === 'user') {
      text = String(m.content || '').trim();
    } else {
      const parts = [m.content, m.postSummarySpeech]
        .map((s) => String(s || '').trim())
        .filter(Boolean);
      const uniqueParts = Array.from(new Set(parts));
      text = uniqueParts.join('\n\n');
    }
    if (!text) continue;
    projected.push({ role: m.role, content: text });
  }
  return projected.slice(-Math.max(1, maxMessages));
}

export interface TurnPrepHost<TIntent> {
  projectId: string;
  sessionId: string;
  buildFullSystemPrompt(): Promise<string>;
  resolveFocusImages(
    focus: AgentFocusContext,
    ctx?: { hasAttachments?: boolean }
  ): VisionImageRef[] | Promise<VisionImageRef[]>;
  resolveFocusDetails(focus: AgentFocusContext): string[];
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
  historyMessages?: ConversationMessage<TIntent>[];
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
    historyMessages,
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

  const cleanCurrent = (message || '').trim() || '请根据当前项目进展继续推进';
  const currentUserContent =
    !isSystemTrigger && focusSection
      ? `<current_viewport_focus>\n${focusSection}\n</current_viewport_focus>\n\n${cleanCurrent}`
      : cleanCurrent;

  const historyCoreMessages = projectConversationHistory(historyMessages);
  const workingMessages: CoreMessage[] = [
    ...historyCoreMessages,
    {
      role: 'user',
      content:
        !isSystemTrigger && config.llm.supportsVision && focusImages.length > 0
          ? buildMultimodalUserContent(currentUserContent, focusImages)
          : currentUserContent,
    },
  ];

  const tools = host.buildDefaultTools(isSystemTrigger, Boolean(pendingAtStart));
  const effectiveSystemPrompt =
    isSystemTrigger && !tools
      ? `${systemPrompt}\n\n【当前为纯文本阶段复盘模式】：本次无需调用任何工具，也无需发起新提案，请直接以自然语言完整输出专业复盘正文。`
      : isSystemTrigger && pendingAtStart
        ? `${systemPrompt}\n\n本轮是自动复盘，已有待审方案。只汇报已记录的任务事实，使用 reply_only；不得替换、修改、批准或作废待审卡片。`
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
