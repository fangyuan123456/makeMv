/**
 * director/turn/stream.ts
 * 流式执行器：驱动 LLM 流、捕获 emit_director_intent、静默自愈与兜底裁决。
 * 通过注入的 resolveTurnIntent / repairInvalidIntentCall 回调访问宿主 Agent，本模块不持有会话状态。
 */

import type { Agent } from '@mastra/core/agent';
import type { CoreMessage } from 'ai';
import { streamAgentWithCompat } from '../../llm/compat/streamAgent.js';
import { JsonStreamStringExtractor } from '../../utils/JsonStreamStringExtractor.js';
import {
  EMIT_DIRECTOR_INTENT_TOOL_NAME,
} from '../intent/intent.js';
import type { SessionActionIntent } from '../types.js';

export interface TurnIntentContext {
  isSystemTrigger: boolean;
  pendingProposalId: string | null;
  pendingProposalSnapshot: string | null;
}

export interface StreamRepairContext {
  agent: Agent;
  workingMessages: CoreMessage[];
  existingSpeech: string;
  errorMessage: string;
  abortSignal?: AbortSignal;
  resolveIntent: (args: any) => any;
}

export interface StreamOutcome<TIntent> {
  capturedIntent: TIntent | null;
  fullRawText: string;
  streamedReplyText: string;
  rawToolReply: string;
  streamedOutputSource: 'text' | 'tool' | null;
}

export interface ConsumeStreamParams<TIntent = any> {
  agent: Agent;
  workingMessages: CoreMessage[];
  tools: Record<string, any> | undefined;
  isSystemTrigger: boolean;
  abortSignal?: AbortSignal;
  onTextChunk?: (chunk: string) => void;
  resolveTurnIntent: (args: any) => any;
  pendingNote?: string;
}

export async function consumeStreamAndResolveIntent<TIntent>(
  params: ConsumeStreamParams<TIntent> & {
    sessionId: string;
    repairInvalidIntentCall: (ctx: StreamRepairContext) => Promise<{ intent: TIntent; reply?: string } | null>;
  }
): Promise<StreamOutcome<TIntent>> {
  const {
    agent,
    workingMessages,
    tools,
    isSystemTrigger,
    sessionId,
    abortSignal,
    onTextChunk,
    resolveTurnIntent,
    repairInvalidIntentCall,
    pendingNote,
  } = params;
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
        `[DirectorAgent:${sessionId}] 解析 toolCalls 异常: ${errMsg}`,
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
          const repaired = await repairInvalidIntentCall({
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
          console.warn(`[DirectorAgent:${sessionId}] 静默自愈纠偏失败:`, repairErr?.message || errMsg);
        }
      }
      if (!capturedIntent) {
        // 兜底话术要说清原因和下一步：旧卡还在时明确告知还能确认，不让创作者面对一句无来由的失败
        capturedIntent = {
          action: 'chat_only',
          replyOverride: true,
          reply: `本轮操作未启动：${errMsg}。${pendingNote || '请换个说法重试，说清要做到哪一步。'}`,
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
