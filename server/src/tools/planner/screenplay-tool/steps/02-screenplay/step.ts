/**
 * tools/planner/screenplay-tool/steps/02-screenplay/step.ts
 * 步骤二：全景剧本编写专属工序执行器 (screenplayStep)
 */

import { createStep } from '@mastra/core/workflows';
import { Agent } from '@mastra/core/agent';
import { LLMProvider } from '../../../../../llm/index.js';
import { generateStructured } from '../../../../../utils/llm-diagnostics.js';
import {
  ScreenplayOutputSchema,
  ScreenplayStepInputSchema,
  FullScriptTextOutputSchema,
  type ScreenplayOutput,
  type FullScriptTextOutput,
} from './schema.js';
import type { PremiseOutput } from '../01-premise/schema.js';
import {
  buildScreenplaySystemPrompt,
  buildFullScriptPrompt,
} from './prompt.js';
import { buildStructuredScreenplayDocument } from './renderer.js';

export const screenplayStep = createStep({
  id: 'generate-full-screenplay',
  description: '编写包含视听场景、对白、互动抉择点与完整分支结局的 Markdown 互动影游剧本',
  inputSchema: ScreenplayStepInputSchema,
  outputSchema: ScreenplayOutputSchema,
  execute: async (context: any) => {
    const ctx = (context as any) || {};
    const stepOutput =
      ctx.getStepResult?.('premise-and-characters') ||
      ctx.inputData ||
      ctx.steps?.['premise-and-characters']?.output ||
      ctx;
    const premise: PremiseOutput = (stepOutput?.characters ? stepOutput : ctx.characters ? ctx : {}) as PremiseOutput;
    if (!premise?.title || !Array.isArray(premise?.characters) || premise.characters.length === 0) {
      throw new Error('[screenplayStep] 契约执行阻断：前序步骤 premise 未生成合法的角色与标题设定');
    }
    const originalInput =
      (typeof ctx.getInitData === 'function' ? ctx.getInitData() : undefined) ||
      ctx.inputData ||
      ctx;
    const userPrompt = originalInput?.userPrompt || premise.logline || '';
    const abortSignal = originalInput?.abortSignal || originalInput?._context?.abortSignal || ctx.abortSignal;

    const agent = new Agent({
      id: 'screenplay-writer-agent',
      name: 'screenplay-writer-agent',
      instructions: buildScreenplaySystemPrompt(),
      model: LLMProvider.getModel(),
    });

    const prompt = buildFullScriptPrompt({
      premise,
      userPrompt,
    });

    const parsed = (await generateStructured({
      agent,
      prompt,
      schema: FullScriptTextOutputSchema,
      stage: 'planner-tool',
      step: 'screenplay-markdown',
      label: '互动全景剧本生成',
      abortSignal,
    })) as FullScriptTextOutput;

    const screenplayDocument = buildStructuredScreenplayDocument(premise, parsed);

    const finalOutput: ScreenplayOutput & { screenplayDocument?: unknown } = {
      ...premise,
      scriptMarkdown: screenplayDocument.scriptMarkdown,
      structuredContent: parsed,
      screenplayDocument,
    };

    return finalOutput;
  },
});
