import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Agent } from '@mastra/core/agent';
import { MockLanguageModelV2, simulateReadableStream } from 'ai/test';
import { createIntentTools } from '../dist/director/intent/intent.js';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { LLMProvider } from '../dist/llm/provider.js';
import { compileVisualEditPrompt } from '../dist/tools/film-production/visual-edit-prompt.js';
import { projectConversationHistory } from '../dist/director/turn/turn.js';
import { compileFixedPipelineIntent } from '../dist/director/plan/fixed-pipeline.js';

test('intent tools expose 3 focused schemas and mount control_plan dynamically', () => {
  const specs = [{ toolName: 'test.tool', title: 'Test', description: 'Test', schema: {} }];
  const noPending = createIntentTools(specs, false, false);
  assert.ok(noPending.reply_only);
  assert.ok(noPending.plan_pipeline);
  assert.equal(noPending.control_plan, undefined, '无待审卡且无运行计划时不挂载 control_plan');
  const planJsonSchema = zodToJsonSchema(noPending.plan_pipeline.inputSchema);
  assert.equal(planJsonSchema.type, 'object');
  assert.ok(planJsonSchema.properties?.mode);
  assert.ok(planJsonSchema.properties?.reply);
  assert.ok(planJsonSchema.properties?.operations);
  assert.ok(planJsonSchema.properties?.planScope);
  const scopeProps = planJsonSchema.properties?.planScope?.anyOf?.[0]?.properties || planJsonSchema.properties?.planScope?.properties || {};
  assert.ok(scopeProps.targetEntityKinds, 'plan_pipeline.planScope 应暴露实体类别筛选 targetEntityKinds');
  assert.equal(scopeProps.stopAfter, undefined, 'stopAfter 属于编译器内部产物，不再暴露给模型');
  assert.equal(scopeProps.followUps, undefined, 'followUps 属于编译器内部产物，不再暴露给模型');

  const withPending = createIntentTools(specs, false, { hasPendingProposal: true, hasRunningPlan: true });
  assert.ok(withPending.control_plan, '存在待审卡或运行中计划时挂载 control_plan');
  const controlJsonSchema = zodToJsonSchema(withPending.control_plan.inputSchema);
  assert.equal(controlJsonSchema.properties?.planScope, undefined, 'control_plan 只负责纯控制，不再挂载 planScope');
});

test('Mastra Agent streams a reply through focused reply_only intent tool', async () => {
  const reply = '测试回复';
  const args = JSON.stringify({ reply });
  const model = new MockLanguageModelV2({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'tool-input-start', id: 'call-1', toolName: 'reply_only' },
          { type: 'tool-input-delta', id: 'call-1', delta: args },
          { type: 'tool-input-end', id: 'call-1' },
          { type: 'tool-call', toolCallId: 'call-1', toolName: 'reply_only', input: args },
          { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ],
        initialDelayInMs: null,
        chunkDelayInMs: null,
      }),
    }),
  });
  const agent = new Agent({
    id: 'intent-stream-test',
    name: 'intent-stream-test',
    instructions: 'Reply through the reply_only tool.',
    model,
    tools: createIntentTools([{ toolName: 'test.tool', title: 'Test', description: 'Test', schema: {} }], false, false),
  });

  const result = await agent.stream([{ role: 'user', content: 'hi' }], {
    maxSteps: 1,
    toolChoice: 'required',
  });
  const eventTypes = [];
  for await (const event of result.fullStream) eventTypes.push(event.type);

  assert.ok(eventTypes.includes('tool-call-delta') || eventTypes.includes('tool-call'));
  const calls = await result.toolCalls;
  const firstCall = calls[0];
  const callArgs = firstCall?.payload?.args ?? firstCall?.args ?? firstCall?.input;
  assert.equal(callArgs?.reply, reply);
});

test('visual edit compiler returns a structured stance and rejects an omitted explicit constraint', async () => {
  const response = (poseConstraint) => new MockLanguageModelV2({
    doGenerate: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ directedPrompt: '以 <image1> 为基准，双脚并拢，脚踝贴合。', negativePrompt: '双脚分开', poseConstraint }) }],
      finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      warnings: [],
    }),
  });
  try {
    LLMProvider.setMockModel(response({ stance: 'feet_together' }));
    const result = await compileVisualEditPrompt({ entityType: 'character', name: '测试角色',
      originalDescription: '自然站立', instruction: '双脚并拢' });
    assert.equal(result.poseConstraint?.stance, 'feet_together');
    LLMProvider.setMockModel(response(null));
    await assert.rejects(() => compileVisualEditPrompt({ entityType: 'character', name: '测试角色',
      originalDescription: '自然站立', instruction: '双脚并拢' }), /未保留双脚并拢约束/);
  } finally {
    LLMProvider.reset();
  }
});

test('projectConversationHistory projects bounded SSOT history from chat messages without LibSQL', () => {
  const raw = [];
  for (let i = 1; i <= 8; i++) {
    raw.push({ id: `u${i}`, role: 'user', content: `用户消息 ${i}`, createdAt: '' });
    raw.push({
      id: `a${i}`,
      role: 'assistant',
      content: `导演回复 ${i}`,
      postSummarySpeech: i === 8 ? '复盘总结 8' : undefined,
      createdAt: '',
    });
  }
  const projected = projectConversationHistory(raw, 12);
  assert.equal(projected.length, 12);
  assert.equal(projected[0].content, '用户消息 3');
  assert.equal(projected[11].role, 'assistant');
  assert.ok(projected[11].content.includes('导演回复 8'));
  assert.ok(projected[11].content.includes('复盘总结 8'));
});

test('fixed pipeline compiler triggers hidden refine checkpoint only when endNode lands on lookdev or shot_video', () => {
  // 空项目直达最终游戏成品：全量直通，不触发中间定妆/分镜二次意图识别
  const fullGamePlan = compileFixedPipelineIntent({
    projectId: 'non-existent-empty-proj',
    endNode: 'game.assembly',
    userPrompt: '民间恐怖',
  });
  assert.ok(fullGamePlan);
  assert.equal(fullGamePlan.startNode, 'planner.screenplay_writer');
  assert.equal(fullGamePlan.effectiveStopNode, 'game.assembly');
  assert.equal(fullGamePlan.triggersHiddenRefine, false);
  assert.equal(fullGamePlan.planScope.followUps, undefined);

  // 空项目 endNode 落在 film.lookdev：自动在 asset_manifest 处插隐藏检查点并挂 followUps
  const refinePlan = compileFixedPipelineIntent({
    projectId: 'non-existent-empty-proj',
    endNode: 'film.lookdev',
    userPrompt: '民间恐怖',
  });
  assert.ok(refinePlan);
  assert.equal(refinePlan.startNode, 'planner.screenplay_writer');
  assert.equal(refinePlan.effectiveStopNode, 'film.asset_manifest');
  assert.equal(refinePlan.triggersHiddenRefine, true);
  assert.deepEqual(refinePlan.planScope.followUps, ['film.lookdev']);
});
