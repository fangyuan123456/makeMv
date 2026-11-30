/**
 * tools/planner/screenplay-tool/steps/01-premise/step.ts
 * 步骤一：设定与故事大纲专属工序执行器 (premiseStep)
 */

import { createStep } from '@mastra/core/workflows';
import { Agent } from '@mastra/core/agent';
import { LLMProvider } from '../../../../../llm/index.js';
import { generateStructured } from '../../../../../utils/llm-diagnostics.js';
import {
  PremiseStepInputSchema,
  PremiseOutputSchema,
  type PremiseStepInput,
  type PremiseOutput,
} from './schema.js';
import {
  buildPremiseSystemPrompt,
  buildPremisePrompt,
} from './prompt.js';

export const premiseStep = createStep({
  id: 'premise-and-characters',
  description: '推演互动影游的世界观设定、核心角色与分幕故事大纲',
  inputSchema: PremiseStepInputSchema,
  outputSchema: PremiseOutputSchema,
  execute: async (context: any) => {
    // 刚性唯一消费 Mastra 1.86.0 工作流契约 inputData，杜绝入参丢失
    const input = ((context as any)?.inputData || context) as PremiseStepInput;

    if (!input?.userPrompt || typeof input.userPrompt !== 'string' || input.userPrompt.trim().length === 0) {
      throw new Error('[premiseStep] 契约执行阻断：缺少必填的创作者创意构想 (userPrompt 不能为空)');
    }

    const abortSignal = (input as any).abortSignal || input._context?.abortSignal || (context as any)?.abortSignal;

    const agent = new Agent({
      id: 'screenplay-premise-agent',
      name: 'screenplay-premise-agent',
      instructions: buildPremiseSystemPrompt(),
      model: LLMProvider.getModel(),
    });

    const prompt = buildPremisePrompt({
      userPrompt: input.userPrompt.trim(),
      genre: input.genre?.trim(),
      tone: input.tone?.trim(),
      expectedActs: input.expectedActs || 3,
    });

    let result: PremiseOutput;
    try {
      result = await generateStructured({
        agent,
        prompt,
        schema: PremiseOutputSchema,
        stage: 'planner-tool',
        step: 'premise',
        label: '剧本设定与大纲推演',
        abortSignal,
      });
    } catch (err: any) {
      if ((err as any)?.failureType !== 'llm_contract_error' || abortSignal?.aborted) {
        throw err;
      }
      // 仅针对结构化拓扑/Schema 约束失败做 1 次带错误反馈的重试，避免模型偶发双 CONTINUE_MAINLINE 合流直接阻断流程
      const retryPrompt = `${prompt}\n\n【上一次输出未通过契约校验，请严格修正后重新完整输出】：\n${String(err?.message || err).slice(0, 1200)}\n提醒：\n1. 全剧 isBranching=true 的命运分支节点最多只能有【2 个】，其余幕请设为 isBranching=false 的单线互动；\n2. 若某幕不是最后一幕，其互动节点（outcomes）只能有【恰好 1 个】targetType="CONTINUE_MAINLINE"，其余选项和 TIMEOUT 必须全部设为 targetType="ENDING" 并填写 endingTitle 与 endingType；若不想产生分支结局，请将该节点设为 isBranching=false 的单线互动。`;
      result = await generateStructured({
        agent,
        prompt: retryPrompt,
        schema: PremiseOutputSchema,
        stage: 'planner-tool',
        step: 'premise',
        label: '剧本设定与大纲推演（契约自愈重试）',
        abortSignal,
      });
    }

    return result as PremiseOutput;
  },
});
