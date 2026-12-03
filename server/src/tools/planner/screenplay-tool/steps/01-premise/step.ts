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

    const expectedActs = input.expectedActs || 3;
    const prompt = buildPremisePrompt({
      userPrompt: input.userPrompt.trim(),
      genre: input.genre?.trim(),
      tone: input.tone?.trim(),
      expectedActs,
    });

    const maxContractRetries = 2;
    let result: PremiseOutput | undefined;
    let currentPrompt = prompt;
    for (let attempt = 0; attempt <= maxContractRetries; attempt++) {
      try {
        result = await generateStructured({
          agent,
          prompt: currentPrompt,
          schema: PremiseOutputSchema,
          stage: 'planner-tool',
          step: 'premise',
          label: attempt === 0 ? '剧本设定与大纲推演' : `剧本设定与大纲推演（契约自愈重试 #${attempt}）`,
          abortSignal,
        });
        break;
      } catch (err: any) {
        if (
          (err as any)?.failureType !== 'llm_contract_error' ||
          abortSignal?.aborted ||
          attempt >= maxContractRetries
        ) {
          throw err;
        }
        // 仅针对结构化拓扑/Schema 约束失败做带精准错误反馈的自愈重试
        const rawErrMsg = String(err?.message || err);
        const errDetailIdx = rawErrMsg.indexOf('Error message:');
        const conciseErr = (errDetailIdx >= 0 ? rawErrMsg.slice(errDetailIdx) : rawErrMsg).slice(0, 1200);
        currentPrompt = `${prompt}\n\n【上一次输出未通过契约校验，请严格修正后重新完整输出】：\n${conciseErr}\n强制核对清单：\n1. 每幕最多只能挂【1 个】幕末互动节点（\`actNumber\` 严禁重复）；全剧 \`isBranching=true\` 节点最多【2 个】；\n2. 非最后一幕（\`actNumber < ${expectedActs}\`）：\`isBranching=false\` 单线互动须含 1~2 个 \`CONTINUE_MAINLINE\` 且严禁 \`ENDING\`；\`isBranching=true\` 命运分支须恰好 1 个 \`CONTINUE_MAINLINE\`，其余选项和 \`TIMEOUT\` 全为 \`ENDING\`；\n3. 最后一幕（第 ${expectedActs} 幕，\`actNumber === ${expectedActs}\`）：必须设为 \`isBranching=true\`，且**所有 outcomes（含主选项与 TIMEOUT）必须 100% 全部设为 \`targetType="ENDING"\`**（并填 \`endingTitle\` 与 \`endingType\`），**严禁出现任何 \`CONTINUE_MAINLINE\`**！多个终幕 \`storyFlags\` 请合并到这一唯一节点的多个结局选项中用 \`requireStateTag\` 解锁，切勿在同一幕拆出 2 个节点；\n4. \`storyFlags\` 1:1 闭环：每个声明的 key 必须在 \`obtainedInAct\` 幕写入 \`+<key>\` 且提供一条不写该标签的主线出口（如 \`TIMEOUT\`），并必须在 \`consumedInAct\` 幕被至少 1 个选项通过 \`requireStateTag: "+<key>"\` 引用。`;
      }
    }

    return result as PremiseOutput;
  },
});
