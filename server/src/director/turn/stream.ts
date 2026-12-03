/**
 * director/turn/stream.ts
 * 流式执行器：驱动 LLM 流、捕获 emit_director_intent、静默自愈与兜底裁决。
 * 通过注入的 resolveTurnIntent / repairInvalidIntentCall 回调访问宿主 Agent，本模块不持有会话状态。
 */

import type { Agent } from '@mastra/core/agent';
import { hasToolCall, stepCountIs, type CoreMessage } from 'ai';
import { JsonStreamStringExtractor } from '../../utils/JsonStreamStringExtractor.js';
import {
  DIRECTOR_INTENT_TOOL_NAMES,
  isDirectorIntentToolName,
  normalizeIntentToolCallArgs,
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
    projectId: string;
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
  const maxSteps = isSystemTrigger ? 1 : 4;
  const activeIntentTools = tools ? Object.keys(tools).filter(isDirectorIntentToolName) : [];
  const result = await agent.stream(
    workingMessages as any,
    isSystemTrigger
      ? ({
          maxSteps: 1,
          ...(tools
            ? {
                ...(activeIntentTools.length > 0 ? { activeTools: activeIntentTools } : {}),
                toolChoice: 'required' as const,
              }
            : {}),
          abortSignal,
        } as any)
      : ({
          maxSteps,
          stopWhen: [
            ...DIRECTOR_INTENT_TOOL_NAMES.map((name) => hasToolCall(name)),
            stepCountIs(maxSteps),
          ],
          prepareStep: ({ stepNumber }: { stepNumber: number }) => {
            if (hasEmittedIntent) return { toolChoice: 'none' };
            if (stepNumber >= maxSteps - 1) {
              return {
                ...(activeIntentTools.length > 0 ? { activeTools: activeIntentTools } : {}),
                toolChoice: 'required',
              };
            }
            if (stepNumber === 0 && tools) return { toolChoice: 'required' };
            return { toolChoice: 'auto' };
          },
          abortSignal,
        } as any)
  );

  let fullRawText = '';
  let streamedReplyText = '';
  let streamedIntentCall: { toolName: string; args: any } | null = null;
  const allowRawTextStream = !tools;

  const extractor = new JsonStreamStringExtractor({
    targetKeys: ['reply'],
    onChunk: (chunk) => {
      streamedReplyText += chunk;
      onTextChunk?.(chunk);
    },
  });

  for await (const rawPart of result.fullStream as AsyncIterable<any>) {
    const partType = rawPart?.type;
    const payload = rawPart?.payload ?? rawPart;
    if (partType === 'text-delta') {
      const textDelta = String(payload?.text ?? payload?.textDelta ?? '');
      fullRawText += textDelta;
      if (allowRawTextStream && textDelta) onTextChunk?.(textDelta);
    } else if (partType === 'tool-call-delta' || partType === 'tool-input-delta') {
      const toolName = payload?.toolName;
      if (isDirectorIntentToolName(toolName)) {
        hasEmittedIntent = true;
        const delta = payload?.argsTextDelta ?? payload?.delta;
        if (delta) extractor.feed(delta);
      }
    } else if (partType === 'tool-call' && isDirectorIntentToolName(payload?.toolName)) {
      hasEmittedIntent = true;
      streamedIntentCall = {
        toolName: payload.toolName,
        args: payload?.args ?? payload?.input,
      };
    } else if (partType === 'abort') {
      const abortErr = new Error('流式推演已中止');
      abortErr.name = 'AbortError';
      throw abortErr;
    } else if (partType === 'error') {
      const streamErr = payload?.error ?? rawPart?.error;
      throw streamErr instanceof Error
        ? streamErr
        : new Error(String(streamErr?.message || streamErr || '大模型流式调用异常'));
    }
  }

  // 若本轮流式调用被客户端断开或用户点击「停止」中止，Mastra fullStream 可能静默结束而不抛错；
  // 此时必须直接抛出 AbortError，严禁继续进入意图校验并落库一条“未收到有效导演意图”的伪造报错气泡。
  if (abortSignal?.aborted) {
    const abortErr = new Error('流式推演已中止');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  let capturedIntent: TIntent | null = null;
  let rawToolReply = '';

  if (tools) {
    let failedArgs: any = undefined;
    try {
      let activeCall = streamedIntentCall;
      if (!activeCall) {
        const toolCalls = (await result.toolCalls) as any[];
        if (Array.isArray(toolCalls) && toolCalls.length > 0) {
          const normalizedCalls = toolCalls.map((call: any) => ({
            toolName: call?.payload?.toolName ?? call?.toolName,
            args: call?.payload?.args ?? call?.args ?? call?.input,
          }));
          activeCall =
            normalizedCalls.slice().reverse().find((call) => isDirectorIntentToolName(call.toolName)) ||
            normalizedCalls[0];
        }
      }
      if (activeCall && isDirectorIntentToolName(activeCall.toolName)) {
        const normalizedArgs = normalizeIntentToolCallArgs(activeCall.toolName, activeCall.args);
        failedArgs = normalizedArgs;
        if (typeof normalizedArgs?.reply === 'string') rawToolReply = normalizedArgs.reply;
        capturedIntent = resolveTurnIntent(normalizedArgs);
      }
      if (!capturedIntent) throw new Error('未收到有效的导演意图，未启动任务');
    } catch (toolCallErr: any) {
      if (abortSignal?.aborted || toolCallErr?.name === 'AbortError') {
        const abortErr = toolCallErr instanceof Error && toolCallErr.name === 'AbortError'
          ? toolCallErr
          : Object.assign(new Error('流式推演已中止'), { name: 'AbortError' });
        throw abortErr;
      }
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
    streamedOutputSource: streamedReplyText ? 'tool' : (allowRawTextStream && fullRawText ? 'text' : null),
  };
}
