import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import { DirectorAgent } from '../src/director/director.js';
import { createIntentTools } from '../src/director/intent/intent.js';
import { resolveTargetClipIds } from '../src/director/plan/plan-orchestrator.js';
import { buildTrailingPhasePlaceholders } from '../src/director/plan/pipeline-catalog.js';
import { resolvePlanStopTool } from '../src/director/plan/plan-steps.js';
import { LLMProvider } from '../src/llm/provider.js';
import { getProjectDir } from '../src/project-store/artifact-fs.js';
import { ProjectStore } from '../src/project-store/ProjectStore.js';
import { getStoryboardContext } from '../src/director/domains/storyboard.js';
import { buildBranchContext } from '../src/project-store/story-context.js';
import { buildSceneAtmospherePrompt } from '../src/tools/film-production/lookdev-tool/location/prompt.js';

const specs = [{ toolName: 'test.tool', title: '测试任务', description: '测试任务', schema: z.object({ value: z.number() }) }];
class TestDirector extends DirectorAgent<any> {
  public repairResult: { intent: any; reply?: string } | null = null;
  protected assembleSystemPrompt() { return '测试导演'; }
  public async buildFullSystemPrompt() { return this.assembleSystemPrompt(); }
  protected getIntentToolSpecs() { return specs; }
  protected async repairInvalidIntentCall() { return this.repairResult; }
  public resolve(args: any) { return this.resolveDirectorIntent(args); }
}

function fixture() {
  const projectId = `test_prompt_state_${randomUUID()}`;
  const session = new TestDirector({ projectId, sessionId: 'test' });
  const pending = session.appendMessage({ role: 'assistant', content: '待审方案', proposalResolved: false,
    proposal: { action: 'propose', title: '测试任务', tool: 'test.tool', params: { value: 1 } } });
  return { projectId, session, pending, cleanup: () => fs.rmSync(getProjectDir(projectId), { recursive: true, force: true }) };
}

test('clarification can invalidate the old proposal while ordinary discussion preserves it', () => {
  const f = fixture();
  try {
    f.session.resolve({ action: 'chat_only', reply: '可以再讨论' });
    assert.equal(f.session.getMessages()[0].proposalResolved, false);
    f.session.resolve({ action: 'chat_only', reply: '准备改成哪种风格？', invalidatePendingProposal: true });
    assert.equal(f.session.getMessages()[0].proposalResolved, true);
    assert.throws(() => f.session.approveProposal(f.pending.id), /失效/);
    assert.equal(f.session.resolve({ action: 'approve' }).action, 'chat_only');
  } finally { f.cleanup(); }
});

test('failed replacement keeps the old card; invalidation cannot accompany approval', () => {
  const f = fixture();
  try {
    assert.throws(() => f.session.resolve({ action: 'approve', invalidatePendingProposal: true }), /不能同时批准/);
    assert.equal(f.session.getMessages()[0].proposalResolved, false);
    assert.throws(() => f.session.resolve({ action: 'propose', tool: 'test.tool', params: {} }), /参数不完整/);
    // 解析失败时没有新方案顶上：旧卡必须还看得到、确认得了，不能让创作者面对“卡没了、也没跑”
    assert.equal(f.session.getMessages()[0].proposalResolved, false);
    assert.equal(f.session.approveProposal(f.pending.id).intent?.action, 'approve');
  } finally { f.cleanup(); }
});

test('scope is normalized: stopAfter folds into a stop tool, and narrowing drops the inherited stop tool', () => {
  const f = fixture();
  try {
    f.session.updateMessage(f.pending.id, {
      proposal: {
        action: 'propose', title: '测试任务', tool: 'test.tool', params: { value: 1 },
        operations: [{ tool: 'test.tool', title: '测试任务', params: { value: 1 } }],
        planScope: { endPhase: 'game', endTool: 'game.assembly' },
        planPhases: [{ phaseId: 'phase_planner', phaseTitle: '阶段 1', tools: [] }],
      },
    });
    // 原样放行：范围与阶段骨架都继承待审方案
    assert.deepEqual(f.session.resolve({ action: 'approve' }).planScope, { endPhase: 'game', endTool: 'game.assembly' });
    assert.equal(f.session.resolve({ action: 'approve' }).planPhases?.length, 1);

    // 放行时缩到某个阶段：旧的停点工序不能残留，阶段骨架交给编排器重算
    const narrowed = f.session.resolve({ action: 'approve', planScope: { endPhase: 'lookdev' } });
    assert.deepEqual(narrowed.planScope, { endPhase: 'lookdev' });
    assert.equal(narrowed.planPhases, undefined);

    // stopAfter 折算为 endTool + endPhase（停点只认流水线登记值）
    assert.deepEqual(f.session.resolve({ action: 'approve', planScope: { stopAfter: 'film.lookdev' } }).planScope, {
      endTool: 'film.lookdev', endPhase: 'lookdev',
    });
    assert.throws(() => f.session.resolve({ action: 'approve', planScope: { stopAfter: 'test.tool' } }), /不支持停点/);
  } finally { f.cleanup(); }
});

test('vertical scope is kept as act ordinals until the screenplay exists', () => {
  const f = fixture();
  try {
    const proposed = f.session.resolve({
      action: 'propose', title: '第一幕试做', operations: [{ tool: 'test.tool', title: '任务', params: { value: 2 } }],
      planScope: { targetActs: [1, 3], stopAfter: 'film.shooting_script' },
    });
    assert.deepEqual(proposed.planScope, { endTool: 'film.shooting_script', endPhase: 'storyboard', targetActs: [1, 3] });

    ProjectStore.getInstance().setArtifact(f.projectId, 'screenplay_json', {
      clips: [{ id: 'c1' }, { id: 'c1.1' }, { id: 'c2' }],
    });
    assert.deepEqual(resolveTargetClipIds(f.projectId, proposed.planScope), ['c1', 'c2']);
    assert.equal(resolveTargetClipIds(f.projectId, { targetClipIds: ['c1.1'], targetActs: [2] })?.join(), 'c1.1');
    assert.equal(resolveTargetClipIds(f.projectId, { endPhase: 'game' }), undefined);
  } finally { f.cleanup(); }
});

test('a phase-level scope stops at the last tool of that phase', () => {
  assert.equal(resolvePlanStopTool({ endPhase: 'lookdev' }), 'film.lookdev');
  assert.equal(resolvePlanStopTool({ endPhase: 'lookdev', endTool: 'film.entity_spec' }), 'film.entity_spec');
  assert.equal(resolvePlanStopTool({}), undefined);
  assert.deepEqual(buildTrailingPhasePlaceholders('phase_planner', 'lookdev').map((p) => p.phaseId), ['phase_lookdev']);
});

test('invalidation is exposed only for user turns with a pending proposal', () => {
  const schema = createIntentTools(specs, false, true)!.emit_director_intent.inputSchema;
  assert.equal(schema.safeParse({ action: 'chat_only', reply: '请澄清', invalidatePendingProposal: true }).success, true);
  assert.equal(schema.safeParse({ action: 'approve', reply: '执行', invalidatePendingProposal: true }).success, false);
  // 放行可以带范围缩范围；停点必须取流水线登记值，假工序直接判非法
  assert.equal(schema.safeParse({ action: 'approve', reply: '先出剧本', planScope: { stopAfter: 'film.shooting_script', targetActs: [1] } }).success, true);
  assert.equal(schema.safeParse({ action: 'approve', reply: '执行', planScope: { stopAfter: 'test.tool' } }).success, false);
  assert.equal(schema.safeParse({ action: 'approve', reply: '执行', operations: [{ tool: 'test.tool', title: 'x', params: {} }] }).success, false);
  const systemSchema = createIntentTools(specs, true, true)!.emit_director_intent.inputSchema;
  assert.equal(systemSchema.parse({ action: 'chat_only', reply: '复盘', invalidatePendingProposal: true }).invalidatePendingProposal, undefined);
});

for (const repaired of [false, true]) test(`failed tool intent corrects execution claims (clarification repair: ${repaired})`, async () => {
  const f = fixture();
  if (repaired) f.session.repairResult = { intent: { action: 'chat_only', reply: '请补充执行参数。' } };
  const args = JSON.stringify({ action: 'propose', reply: '已确认，立即执行。', tool: 'test.tool', params: {} });
  const chunks: string[] = [];
  LLMProvider.setMockModel(new MockLanguageModelV1({ doStream: async () => ({
    stream: simulateReadableStream({ chunks: [
      { type: 'text-delta', textDelta: '已确认，立即执行。' },
      { type: 'tool-call', toolCallType: 'function', toolCallId: 'bad-call', toolName: 'emit_director_intent', args },
      { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 1, completionTokens: 1 } },
    ], initialDelayInMs: null, chunkDelayInMs: null }),
  }) }));
  try {
    const result = await f.session.stream({ message: '改一下方案', onTextChunk: text => chunks.push(text) });
    assert.equal(result.intent, null);
    assert.match(result.cleanText, /本轮操作未启动/);
    assert.doesNotMatch(result.cleanText, /已确认，立即执行/);
    assert.match(chunks.join(''), /更正：本轮操作未启动/);
    assert.equal(f.session.getMessages().at(-1)?.content, result.cleanText);
    // 失败原因要告诉创作者，旧卡保持可确认（自愈成功时走自愈话术，不带失败原因）
    if (!repaired) assert.match(result.cleanText, /缺少明确的目标工具/);
    if (!repaired) assert.match(result.cleanText, /原方案卡片仍在待审/);
    assert.equal(f.session.getMessages().find((m: any) => m.id === f.pending.id)?.proposalResolved, false);
    assert.equal(f.session.approveProposal(f.pending.id).intent?.action, 'approve');
  } finally { LLMProvider.reset(); f.cleanup(); }
});

test('director context uses the same branch graph as the generation tool', () => {
  const f = fixture();
  const clips = [
    { id: 'start', title: '开篇', narrativeText: '出发', video: '' },
    { id: 'a', title: '左路', narrativeText: '取得钥匙', video: '' },
    { id: 'b', title: '右路', narrativeText: '空手返回', video: '' },
  ];
  const graph = { startNodeId: 'start', clips,
    interactions: [{ id: 'choice', kind: 'choice', prompt: '', outcomes: [] }],
    wiring: [{ from: 'start', to: 'choice', onOutcome: 'end' }, { from: 'choice', to: 'a', onOutcome: 'A' }, { from: 'choice', to: 'b', onOutcome: 'B' }] };
  try {
    const store = ProjectStore.getInstance();
    store.setArtifact(f.projectId, 'prd', graph);
    store.setArtifact(f.projectId, 'screenplay_json', graph);
    const actual = getStoryboardContext(f.projectId, 'b');
    const expected = buildBranchContext(graph, 'b', { start: { narrativeText: '出发' } });
    assert.equal(actual.previousClipSummary, expected.previousClipSummary);
    assert.doesNotMatch(actual.previousClipSummary, /取得钥匙|上一幕【a/);
  } finally { f.cleanup(); }
});

test('scene rendering receives the layout with or without a reference image', () => {
  const location = { promptZh: '水彩庭院', spatialLayout: '入口面向石塔，左侧池塘，右侧回廊。' } as any;
  for (const hasReference of [false, true]) {
    const result = buildSceneAtmospherePrompt(location, '水彩插画', hasReference);
    assert.match(result, /左侧池塘，右侧回廊/);
    assert.match(result, /水彩插画/);
  }
});



function streamIntent(args: any, beforeReply?: () => void) {
  LLMProvider.setMockModel(new MockLanguageModelV1({ doStream: async () => {
    beforeReply?.();
    return { stream: simulateReadableStream({ chunks: [
      { type: 'tool-call', toolCallType: 'function', toolCallId: 'turn-call', toolName: 'emit_director_intent', args: JSON.stringify(args) },
      { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 1, completionTokens: 1 } },
    ], initialDelayInMs: null, chunkDelayInMs: null }) };
  } }));
}

for (const change of ['replace', 'edit', 'resolve'] as const) test(`late natural approval rejects a changed proposal (${change})`, async () => {
  const f = fixture();
  const peer = new TestDirector({ projectId: f.projectId, sessionId: 'test' });
  streamIntent({ action: 'approve', reply: '已确认执行' }, () => {
    if (change === 'replace') peer.appendMessage({ role: 'assistant', content: '新方案B', proposalResolved: false,
      proposal: { action: 'propose', title: '方案B', tool: 'test.tool', params: { value: 2 } } });
    else if (change === 'edit') peer.updateMessage(f.pending.id, {
      proposal: { action: 'propose', title: '修改后的A', tool: 'test.tool', params: { value: 3 } },
    });
    else peer.updateMessage(f.pending.id, { proposalResolved: true });
  });
  try {
    const result = await f.session.stream({ message: '同意' });
    assert.equal(result.intent, null);
    assert.match(result.cleanText, /待审方案已变化/);
    assert.equal(f.session.getMessages().some(m => m.proposal?.action === 'approve'), false);
    if (change !== 'resolve') assert.equal(f.session.getMessages().filter(m => m.proposal && !m.proposalResolved).length, 1);
  } finally { LLMProvider.reset(); f.cleanup(); }
});

test('natural approval closes and binds only the proposal seen at turn start', async () => {
  const f = fixture();
  streamIntent({ action: 'approve', reply: '已确认执行' });
  try {
    const result = await f.session.stream({ message: '同意' });
    assert.equal(result.intent?.action, 'approve');
    assert.equal(result.intent?.params.value, 1);
    assert.equal(f.session.getMessages().find(m => m.id === f.pending.id)?.proposalResolved, true);
    assert.equal(f.session.getMessages().find(m => m.id === result.messageId)?.metadata?.approvedProposalId, f.pending.id);
    assert.equal(f.session.approveProposal(f.pending.id).messageId, result.messageId);
  } finally { LLMProvider.reset(); f.cleanup(); }
});

for (const arrivesDuringStream of [false, true]) test(`automatic summary cannot replace a user proposal (arrives during stream: ${arrivesDuringStream})`, async () => {
  const f = fixture();
  if (arrivesDuringStream) f.session.updateMessage(f.pending.id, { proposalResolved: true });
  const target = f.session.appendMessage({ role: 'assistant', content: '制作任务已完成', metadata: { summaryStatus: 'pending' } });
  streamIntent({ action: 'propose', reply: '自动提出下一步', tool: 'test.tool', params: { value: 9 } }, () => {
    if (arrivesDuringStream) f.session.appendMessage({ role: 'assistant', content: '用户新方案', proposalResolved: false,
      proposal: { action: 'propose', title: '用户新方案', tool: 'test.tool', params: { value: 2 } } });
  });
  try {
    if (arrivesDuringStream) {
      const result = await f.session.stream({ message: '复盘', isSystemTrigger: true, targetMessageId: target.id });
      assert.equal(result.intent, null);
      assert.match(result.cleanText, /不另建或替换/);
    } else {
      // 待审卡片已经存在时，工具 Schema 就禁止系统提出新方案。
      await assert.rejects(f.session.stream({ message: '复盘', isSystemTrigger: true, targetMessageId: target.id }), /复盘或后续提案生成失败/);
    }
    const pending = f.session.getMessages().filter(m => m.proposal && !m.proposalResolved);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].proposal.params.value, arrivesDuringStream ? 2 : 1);
  } finally { LLMProvider.reset(); f.cleanup(); }
});

test('summary failure preserves completed-task facts and records summary failure separately', async () => {
  const f = fixture();
  f.session.updateMessage(f.pending.id, { proposalResolved: true });
  const target = f.session.appendMessage({ role: 'assistant', content: '制作任务已完成', metadata: { summaryStatus: 'pending' } });
  const chunks: string[] = [];
  streamIntent({ action: 'propose', reply: '下一步', tool: 'test.tool', params: {} });
  try {
    await assert.rejects(f.session.stream({ message: '任务已完成，请复盘', isSystemTrigger: true,
      targetMessageId: target.id, onTextChunk: text => chunks.push(text) }), /任务执行结果未改变/);
    const saved = f.session.getMessages().find(m => m.id === target.id)!;
    assert.equal(saved.content, '制作任务已完成');
    assert.equal(saved.metadata?.summaryStatus, 'failed');
    assert.equal(saved.postSummarySpeech, undefined);
    assert.doesNotMatch(chunks.join(''), /本轮操作未启动/);
  } finally { LLMProvider.reset(); f.cleanup(); }
});

test('automatic summary may propose a next step when no user proposal exists', async () => {
  const f = fixture();
  f.session.updateMessage(f.pending.id, { proposalResolved: true });
  const target = f.session.appendMessage({ role: 'assistant', content: '制作任务已完成', metadata: { summaryStatus: 'pending' } });
  streamIntent({ action: 'propose', reply: '建议继续下一步', title: '下一步', operations: [{ tool: 'test.tool', title: '下一步', params: { value: 9 } }] });
  try {
    const result = await f.session.stream({ message: '复盘', isSystemTrigger: true, targetMessageId: target.id });
    assert.equal(result.intent?.action, 'propose');
    assert.equal(f.session.getMessages().filter(m => m.proposal && !m.proposalResolved).length, 1);
  } finally { LLMProvider.reset(); f.cleanup(); }
});
