/**
 * mastra-compat/streamAgent.ts
 * 为 Mastra Agent 挂载分步 toolChoice 控制 (`experimental_prepareStep`)、
 * Tool 参数自动自愈 (`experimental_repairToolCall`) 与流式 JSON 抢救中间件，
 * 同时提供严格交替的多轮对话历史清洗器 `buildWorkingDialogueTurns`。
 */

import type { Agent } from '@mastra/core/agent';
import {
  streamText,
  tool as aiTool,
  wrapLanguageModel,
  type CoreMessage,
  type LanguageModelV1,
  type LanguageModelV1Middleware,
  type ToolCallRepairFunction,
  type ToolSet,
} from 'ai';
import { JsonSanitizer } from '../../utils/JsonSanitizer.js';
import { toolCallJsonHealingMiddleware } from './jsonHealing.js';

export type StepToolChoice = 'auto' | 'required' | 'none' | { type: 'tool'; toolName: string };

export interface CompatAgentStreamOptions {
  model?: LanguageModelV1;
  maxSteps?: number;
  temperature?: number;
  abortSignal?: AbortSignal;
  toolChoice?: StepToolChoice;
  experimentalToolCallStreaming?: boolean;
  prepareStep?: (ctx: { stepNumber: number; maxSteps: number }) => {
    toolChoice?: StepToolChoice;
    experimental_activeTools?: string[];
  };
  repairToolCall?: ToolCallRepairFunction<ToolSet>;
}

/**
 * 严格遵循大模型多轮消息三条铁律（吸收旧版 conversation.ts）：
 * 1. 过滤空白占位与非 user/assistant 角色；
 * 2. 去重尾部已携带的当前轮用户发言（防止客户端+服务端双发重复 user 消息）；
 * 3. 首条必须为 user，相邻同角色自动合并折叠，保证 user / assistant 严格交替。
 */
export function buildWorkingDialogueTurns(
  history: Array<{ role?: unknown; content?: unknown }> | undefined,
  currentMessage: string,
  maxTurns: number = 12
): Array<{ role: 'user' | 'assistant'; content: string }> {
  const cleanCurrent = (currentMessage || '').trim();
  const validHistory = (history || [])
    .filter(
      (m): m is { role: 'user' | 'assistant'; content: string } =>
        Boolean(m) &&
        (m.role === 'user' || m.role === 'assistant') &&
        typeof m.content === 'string' &&
        m.content.trim().length > 0
    )
    .map((m) => ({
      role: m.role,
      content: m.content.trim(),
    }));

  // 客户端乐观更新若把本轮 userMsg 一起放进了 history，此处去重避免连发两条相同 user
  while (
    validHistory.length > 0 &&
    validHistory[validHistory.length - 1].role === 'user' &&
    validHistory[validHistory.length - 1].content === cleanCurrent
  ) {
    validHistory.pop();
  }

  const combined = cleanCurrent
    ? [...validHistory, { role: 'user' as const, content: cleanCurrent }]
    : validHistory;

  if (combined.length === 0) {
    return [{ role: 'user', content: '请根据当前项目进展继续推进' }];
  }

  let windowed = combined.slice(-Math.max(1, maxTurns));
  const firstUserIdx = windowed.findIndex((m) => m.role === 'user');
  if (firstUserIdx > 0) {
    windowed = windowed.slice(firstUserIdx);
  } else if (firstUserIdx === -1) {
    windowed = [{ role: 'user', content: cleanCurrent || '请根据当前项目进展继续推进' }, ...windowed];
  }

  const turns: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const msg of windowed) {
    const last = turns[turns.length - 1];
    if (last && last.role === msg.role) {
      last.content = `${last.content}\n\n${msg.content}`;
    } else {
      turns.push({ ...msg });
    }
  }

  return turns;
}

function buildDefaultToolCallRepair(rawTools: Record<string, any>): ToolCallRepairFunction<ToolSet> {
  return async ({ toolCall }) => {
    const compatTool = rawTools?.[toolCall.toolName];
    const targetSchema = compatTool?._cleanedInputSchema || compatTool?.inputSchema;
    if (!targetSchema) return null;

    try {
      const parsed = JsonSanitizer.extractJsonFromText<Record<string, any>>(toolCall.args || '{}');
      const normalized = JsonSanitizer.sanitizeAndNormalize<Record<string, any>>(parsed, targetSchema);
      const checked = targetSchema.safeParse(normalized);
      if (checked.success) {
        console.warn(`[mastra-compat] experimental_repairToolCall 已修复工具 [${toolCall.toolName}] 参数`);
        return {
          ...toolCall,
          args: JSON.stringify(checked.data),
        };
      }
      // 按当前意图工具契约尝试最小安全补齐（仅在校验通过时采用，不注入废弃字段）
      const fallbackObj = {
        ...normalized,
        action: typeof normalized?.action === 'string' && normalized.action.trim() ? normalized.action : 'chat_only',
        reply:
          typeof normalized?.reply === 'string' && normalized.reply.trim()
            ? normalized.reply
            : typeof normalized?.reasoning === 'string' && normalized.reasoning.trim()
              ? normalized.reasoning
              : '已收到，请确认后续操作。',
      };
      const fallbackCheck = targetSchema.safeParse(fallbackObj);
      if (fallbackCheck.success) {
        console.warn(`[mastra-compat] experimental_repairToolCall 已兜底修复工具 [${toolCall.toolName}] 参数`);
        return {
          ...toolCall,
          args: JSON.stringify(fallbackCheck.data),
        };
      }
      return {
        ...toolCall,
        args: JSON.stringify(normalized),
      };
    } catch {
      return null;
    }
  };
}

/**
 * 复用 Mastra Agent 自身的 instructions、tools 与 model，直接驱动 ai 的 streamText。
 *
 * 为什么不用 agent.stream()：
 * - @mastra/core 0.2.x 的 stream 是薄封装，会把 options 原样透传给 ai 的 streamText，
 *   而 ai@4 自带 experimental_prepareStep / experimental_repairToolCall，
 *   所以旧版 runner 可以直接写 agent.stream(msgs, { prepareStep })。
 * - 升到 1.86 后 mastra 自研 agentic loop：新 stream() 只接受 AI SDK v2+ 模型（本项目仍是 v1），
 *   退路 streamLegacy() 虽吃 v1，但只透传 maxSteps / toolChoice / output 等，
 *   不再透传 prepareStep 与 repairToolCall。
 * 因此改为自己调 streamText：用 transformParams 中间件在 provider 层按步改写 toolChoice，
 * 用 experimental_repairToolCall + jsonHealing 兜底畸形工具参数。
 * 若将来升级到 ai@5，本层可换回原生 prepareStep（注意 v5 不再默认 temperature 0）。
 */
export async function streamAgentWithCompat(
  agent: Agent,
  messages: CoreMessage[],
  options: CompatAgentStreamOptions = {}
) {
  let baseModel: LanguageModelV1 | undefined = options.model;
  if (!baseModel) {
    try {
      baseModel = (await agent.getModel()) as unknown as LanguageModelV1;
    } catch {
      baseModel = undefined;
    }
  }
  if (!baseModel) {
    throw new Error(`[mastra-compat/streamAgent] Agent [${agent.name}] 缺少有效 LanguageModelV1`);
  }

  const rawTools = (await agent.listTools()) as Record<string, any>;
  const aiTools: ToolSet = {};
  for (const [key, toolObj] of Object.entries(rawTools || {})) {
    const parameters = toolObj?.inputSchema || toolObj?.parameters;
    if (!parameters) continue;
    aiTools[key] = toolObj.execute
      ? aiTool({
          description: toolObj.description || '',
          parameters,
          execute: async (args: any, execOpts: any) => toolObj.execute(args, execOpts),
        })
      : aiTool({
          description: toolObj.description || '',
          parameters,
        });
  }
  const maxSteps = options.maxSteps ?? 5;

  const middlewares: LanguageModelV1Middleware[] = [toolCallJsonHealingMiddleware];
  if (options.prepareStep) {
    const prepareStep = options.prepareStep;
    middlewares.push({
      middlewareVersion: 'v1',
      transformParams: async ({ params }) => {
        if (params.mode?.type !== 'regular') return params;
        // 步数取「已完成的模型步」，不能数 tool 消息条数：一步并发调 N 个工具会产出 N 条 tool 消息，
        // 那样会把步数记大，逼得末步的强制 emit_director_intent 提前触发。
        const stepNumber = params.prompt.reduce((steps, message) => {
          if (message.role !== 'assistant') return steps;
          const content = (message as { content?: unknown }).content;
          const parts = Array.isArray(content) ? content : [];
          return parts.some((part) => (part as { type?: string })?.type === 'tool-call')
            ? steps + 1
            : steps;
        }, 0);
        const stepCfg = prepareStep({ stepNumber, maxSteps });
        if (!stepCfg?.toolChoice && !stepCfg?.experimental_activeTools) return params;

        const activeSet = stepCfg.experimental_activeTools
          ? new Set(stepCfg.experimental_activeTools)
          : null;
        const nextTools =
          activeSet && params.mode.tools
            ? params.mode.tools.filter((t) => activeSet.has(t.name))
            : params.mode.tools;

        const nextToolChoice =
          typeof stepCfg.toolChoice === 'object' && stepCfg.toolChoice && (stepCfg.toolChoice as any).type === 'tool'
            ? stepCfg.toolChoice
            : stepCfg.toolChoice === 'required'
              ? ({ type: 'required' } as const)
              : stepCfg.toolChoice === 'none'
                ? ({ type: 'none' } as const)
                : stepCfg.toolChoice === 'auto'
                  ? ({ type: 'auto' } as const)
                  : params.mode.toolChoice;

        return {
          ...params,
          mode: {
            ...params.mode,
            tools: nextTools,
            toolChoice: nextToolChoice,
          },
        };
      },
    });
  }

  const wrappedModel = wrapLanguageModel({
    model: baseModel,
    middleware: middlewares,
  });

  const rawInstructions = await agent.getInstructions();
  const systemText =
    typeof rawInstructions === 'string'
      ? rawInstructions
      : Array.isArray(rawInstructions)
      ? rawInstructions.map((i: any) => (typeof i === 'string' ? i : i?.content || '')).join('\n')
      : (rawInstructions as any)?.content || undefined;

  return streamText({
    model: wrappedModel,
    system: systemText,
    messages,
    tools: aiTools,
    maxSteps,
    ...(options.toolChoice ? { toolChoice: options.toolChoice } : {}),
    ...(options.experimentalToolCallStreaming ? { experimental_toolCallStreaming: true } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    experimental_repairToolCall: options.repairToolCall || buildDefaultToolCallRepair(rawTools),
  });
}
