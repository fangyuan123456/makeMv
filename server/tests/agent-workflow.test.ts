import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { z } from 'zod';
import { DirectorAgent } from '../src/director/director.js';
import { evaluateGameAssemblyPhase } from '../src/director/domains/game-assembly.js';
import { mergeStreamedAndToolReply } from '../src/director/turn/speech.js';
import { consumeStreamAndResolveIntent } from '../src/director/turn/stream.js';
import { persistStreamOutcome } from '../src/director/turn/persistence.js';
import { getPendingLookdevEntities } from '../src/director/domains/lookdev.js';
import { compileFixedPipelineIntent } from '../src/director/plan/fixed-pipeline.js';
import { createIntentTools, DirectorIntentResolver } from '../src/director/intent/intent.js';
import { JsonStreamStringExtractor } from '../src/utils/JsonStreamStringExtractor.js';
import {
  advanceMasterPlanIfNeeded,
  buildTrailingPhasePlaceholders,
  dispatchApprovedIntent,
} from '../src/director/plan/plan-orchestrator.js';
import { buildPlanPhasesPreview } from '../src/director/plan/pipeline-catalog.js';
import { taskDispatcher, taskStore, taskToolRegistry } from '../src/task-engine/index.js';
import { BaseTaskTool } from '../src/tools/base/task-tool.js';
import { ProjectStore } from '../src/project-store/ProjectStore.js';
import { mergeExtractedEntities } from '../src/project-store/entity-preservation.js';
import { getProjectDir } from '../src/project-store/artifact-fs.js';
import {
  ensurePlanSummary,
  registerSummaryDelegate,
  summaryEvents,
} from '../src/director/session/summary-runner.js';
import { hydratePlanSteps, isPlanStepTerminal } from '../src/director/plan/plan-steps.js';
import { AgentSessionStore } from '../src/director/session/session-store.js';
import { applyCharacterPoseConstraint } from '../src/tools/film-production/lookdev/lookdev-tool/character/prompt.js';
import { renderLookdevTarget } from '../src/tools/film-production/lookdev/lookdev-tool/render.js';
import { MediaProviderFactory } from '../src/media/providers/MediaProviderFactory.js';
import { MockImageProvider } from '../src/media/providers/MockImageProvider.js';

test('summary stream replays its current text and flushes pending chunks before completion', () => {
  const received: Array<{ type: string; text?: string; offset?: number }> = [];
  const unsubscribe = summaryEvents.subscribe((event) => received.push(event));
  try {
    summaryEvents.begin('test_project', 'planner', 'test_message');
    summaryEvents.append('test_project', 'planner', 'test_message', '前半段');
    assert.equal(summaryEvents.snapshots('test_project')[0]?.text, '前半段');
    summaryEvents.finish('test_project', 'planner', 'test_message');
    assert.deepEqual(received.map((event) => event.type), ['start', 'chunk', 'done']);
    assert.equal(received[1].text, '前半段');
    assert.equal(received[1].offset, 0);
    assert.equal(summaryEvents.snapshots('test_project').length, 0);
  } finally {
    unsubscribe();
  }
});

test('session IDs cannot escape the project chat directory', () => {
  const projectId = `test_session_path_${Date.now()}`;
  assert.throws(
    () => new DirectorAgent({ projectId, sessionId: '../outside' }),
    /非法会话 ID/
  );
  fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
});

class InstantTool extends BaseTaskTool<{ value: number }, { value: number }> {
  public readonly toolName = 'test.chat_workflow';
  public readonly description = '测试会话任务';

  protected buildWorkflow(): any {
    return {};
  }

  public override async execute(args: any): Promise<any> {
    await args.callbacks.onResult({ success: true, data: { value: args.input.value }, durationMs: 0 });
  }
}

class IntentTestAgent extends DirectorAgent {
  protected override getIntentToolSpecs() {
    return [
      {
        toolName: 'test.chat_workflow',
        title: '测试任务',
        description: '测试会话任务',
        schema: z.object({ projectId: z.string(), value: z.number() }),
      },
    ];
  }

  public resolve(args: any): any {
    return this.resolveDirectorIntent(args);
  }
}

test('lookdev agent resolves a single-entity propose intent correctly', () => {
  const projectId = `test_lookdev_propose_${Date.now()}`;
  const store = ProjectStore.getInstance();
  store.setArtifact(projectId, 'screenplay_json', { clips: [{ id: 'c1', title: '第一幕' }] });
  store.setArtifact(projectId, 'lookdev_entities', {
    characters: [{ characterId: 'char_001', name: '林薇', promptZh: '黑色风衣女侦探，写实电影光影' }],
    locations: [],
    items: [],
  });
  const session = new DirectorAgent({ projectId });
  try {
    // 单实体原子工具契约：直接 targetKind + targetId 参数
    const proposal = (session as any).resolveDirectorIntent({
      action: 'propose',
      targetTool: 'film.lookdev',
      title: '角色定妆',
      description: '为指定角色生成定妆图',
      params: { targetKind: 'character', targetId: 'char_001' },
    });
    assert.equal(proposal.action, 'propose');
    assert.equal(proposal.tool, 'film.lookdev');
    assert.equal(proposal.params.targetKind, 'character');
    assert.equal(proposal.params.targetId, 'char_001');

    // 不存在的实体应被门禁拦截回退为 chat_only
    const blocked = (session as any).resolveDirectorIntent({
      action: 'propose',
      targetTool: 'film.lookdev',
      title: '不存在角色',
      description: '为指定角色生成定妆图',
      params: { targetKind: 'character', targetId: 'char_missing' },
    });
    assert.equal(blocked.action, 'chat_only');
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('approval only executes the pending proposal and its saved parameters', () => {
  const projectId = `test_chat_approval_${Date.now()}`;
  const session = new IntentTestAgent({ projectId, sessionId: 'approval_test' });
  try {
    const withoutProposal = session.resolve({
      action: 'approve', targetTool: 'other.tool', params: { value: 99 },
    });
    assert.equal(withoutProposal.action, 'chat_only');

    session.appendMessage({
      role: 'assistant', content: '待批准方案。',
      proposal: { action: 'propose', tool: 'test.chat_workflow', title: '测试任务', params: { value: 7 } },
    });
    const approved = session.resolve({
      action: 'approve', targetTool: 'other.tool', params: { value: 99 },
    });
    assert.equal(approved.tool, 'test.chat_workflow');
    assert.deepEqual(approved.params, { value: 7, projectId });
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('approval rejects malformed saved asset modification parameters', () => {
  const projectId = `test_invalid_saved_proposal_${Date.now()}`;
  ProjectStore.getInstance().setArtifact(projectId, 'screenplay_json', { clips: [{ id: 'c1', title: '第一幕' }] });
  const session = new DirectorAgent({ projectId, sessionId: 'lookdev' });
  try {
    session.appendMessage({
      role: 'assistant',
      content: '待批准方案。',
      proposal: {
        action: 'propose',
        tool: 'film.asset_manifest',
        title: '新增道具',
        params: {
          projectId,
          mode: 'modify',
          modifications: [{ operation: 'add', entityType: 'item', name: '测试道具' }, 'instruction'],
        },
      },
    });
    assert.throws(
      () => (session as any).resolveDirectorIntent({ action: 'approve' }),
      /提案参数已失效/
    );
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('approving a proposal card binds its ID and is idempotent without another model decision', () => {
  const projectId = `test_chat_card_approval_${Date.now()}`;
  const session = new IntentTestAgent({ projectId, sessionId: 'card_approval_test' });
  try {
    const proposal = session.appendMessage({
      role: 'assistant', content: '待批准方案。',
      proposal: { action: 'propose', tool: 'test.chat_workflow', title: '测试任务', params: { value: 7 } },
    });
    const approved = session.approveProposal(proposal.id);
    assert.equal((approved.intent as any)?.action, 'approve');
    assert.equal((approved.intent as any)?.params.value, 7);
    assert.equal(session.getMessages().find((message) => message.id === proposal.id)?.proposalResolved, true);
    const repeated = session.approveProposal(proposal.id);
    assert.equal(repeated.messageId, approved.messageId);
    assert.equal(session.getMessages().length, 3);
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('approval dispatch and completion summary belong to the server workflow', async () => {
  const projectId = `test_chat_workflow_${Date.now()}`;
  const sessionId = 'workflow_test';
  const session = new DirectorAgent({ projectId, sessionId });
  const originalStream = DirectorAgent.prototype.stream;
  let summaryCalls = 0;
  const streamEvents: string[] = [];
  const unsubscribe = summaryEvents.subscribe((event) => {
    if (event.projectId === projectId) streamEvents.push(event.type);
  });

  (DirectorAgent.prototype as any).stream = async function (options: any) {
    assert.equal(options.isSystemTrigger, true);
    assert.ok(options.targetMessageId);
    summaryCalls++;
    options.onTextChunk?.('复盘片段');
    const message = this.getMessages().find((item: any) => item.id === options.targetMessageId);
    this.updateMessage(options.targetMessageId, {
      content: `${message.content}\n\n---\n\n任务已完成。`,
      postSummarySpeech: '任务已完成。',
      metadata: { ...message.metadata, summaryStatus: 'completed' },
    });
    return { cleanText: '任务已完成。', intent: null, messageId: options.targetMessageId };
  };

  try {
    taskToolRegistry.register(new InstantTool());
    const proposal = session.appendMessage({
      role: 'assistant',
      content: '待批准方案。',
      proposal: { action: 'propose', tool: 'test.chat_workflow', title: '测试任务', params: { value: 7 } },
    });
    // 批准入口已关闭绑定方案；派发阶段不得关闭随后出现的其他卡片。
    session.updateMessage(proposal.id, { proposalResolved: true });
    const message = session.appendMessage({ role: 'assistant', content: '已获批准。', proposalResolved: true,
      metadata: { approvedProposalId: proposal.id } });
    const laterProposal = session.appendMessage({ role: 'assistant', content: '另一份待审方案', proposalResolved: false,
      proposal: { action: 'propose', tool: 'test.chat_workflow', title: '下一任务', params: { value: 8 } } });
    const result: any = {
      cleanText: message.content,
      messageId: message.id,
      intent: {
        action: 'approve',
        tool: 'test.chat_workflow',
        title: '测试任务',
        params: { value: 7 },
      },
    };

    await dispatchApprovedIntent(session, result);
    assert.ok(result.task?.taskId);
    assert.equal(taskStore.getTask(result.task.taskId)?.input.value, 7);

    for (let attempt = 0; attempt < 50; attempt++) {
      if (session.getMessages().find((item) => item.id === message.id)?.metadata?.summaryStatus === 'completed') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const saved = session.getMessages().find((item) => item.id === message.id)!;
    assert.equal(session.getMessages().find((item) => item.id === proposal.id)?.proposalResolved, true);
    assert.equal(session.getMessages().find((item) => item.id === laterProposal.id)?.proposalResolved, false);
    assert.equal(saved.taskId, result.task.taskId);
    assert.equal(saved.taskStatus, 'completed');
    assert.match(saved.content, /任务已完成/);
    assert.equal(summaryCalls, 1);
    assert.deepEqual(streamEvents, ['start', 'chunk', 'done']);

    await dispatchApprovedIntent(session, result);
    assert.equal(result.task.taskId, saved.taskId);
    assert.equal(summaryCalls, 1);
  } finally {
    DirectorAgent.prototype.stream = originalStream;
    unsubscribe();
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('mergeStreamedAndToolReply preserves tool reply even when model emits a lead-in text-delta first', () => {
  // 1. 先吐过渡开场白，再在 tool.reply 里输出完整复盘：自动合并并补推正文增量
  const leadIn = mergeStreamedAndToolReply({
    streamedOutputSource: 'text',
    fullRawText: '两步全部跑通，工序 1 收官。给你一份全景复盘。',
    streamedReplyText: '一、世界观与主线：……',
    toolReply: '一、世界观与主线：……',
  });
  assert.equal(leadIn.finalText, '两步全部跑通，工序 1 收官。给你一份全景复盘。\n\n一、世界观与主线：……');
  assert.equal(leadIn.appendChunk, '\n\n一、世界观与主线：……');

  // 2. tool.reply 以 fullRawText 开头：去重且仅补推后缀
  const prefixOverlap = mergeStreamedAndToolReply({
    streamedOutputSource: 'text',
    fullRawText: '两步全部跑通。',
    streamedReplyText: '',
    toolReply: '两步全部跑通。下面是详细复盘内容。',
  });
  assert.equal(prefixOverlap.finalText, '两步全部跑通。下面是详细复盘内容。');
  assert.equal(prefixOverlap.appendChunk, '下面是详细复盘内容。');

  // 3. 两者完全一致：不重复拼接、不补推
  const duplicate = mergeStreamedAndToolReply({
    streamedOutputSource: 'text',
    fullRawText: '已完成收官复盘。',
    streamedReplyText: '已完成收官复盘。',
    toolReply: '已完成收官复盘。',
  });
  assert.equal(duplicate.finalText, '已完成收官复盘。');
  assert.equal(duplicate.appendChunk, '');

  // 4. 纯工具流且无截断：不重复补推
  const pureTool = mergeStreamedAndToolReply({
    streamedOutputSource: 'tool',
    fullRawText: '',
    streamedReplyText: '完整方案说明',
    toolReply: '完整方案说明',
  });
  assert.equal(pureTool.finalText, '完整方案说明');
  assert.equal(pureTool.appendChunk, '');
});

test('universal intent tools are always attached so LLM can propose or chat_only', () => {
  const specs = [
    {
      toolName: 'test.chat_workflow',
      title: '测试任务',
      description: '测试',
      schema: z.object({ projectId: z.string() }),
    },
  ];
  assert.ok(createIntentTools(specs, true));
  assert.ok(createIntentTools(specs, false));
});

test('JsonStreamStringExtractor only extracts top-level target key and skips non-target string literals', () => {
  const chunks: string[] = [];
  const extractor = new JsonStreamStringExtractor({
    targetKeys: ['reply'],
    onChunk: (chunk) => chunks.push(chunk),
  });
  const payload = JSON.stringify({
    action: 'propose',
    reasoning: '不要被这里的 "reply": "假回复" 和 } 干扰',
    params: { reply: '嵌套对象里的 reply 也不能提取', instruction: 'a: "b"' },
    reply: '真正给创作者的回复\n第二行',
  });
  // 按小分片喂入，模拟流式 tool-call-delta
  for (let i = 0; i < payload.length; i += 5) {
    extractor.feed(payload.slice(i, i + 5));
  }
  assert.equal(chunks.join(''), '真正给创作者的回复\n第二行');
});

test('storyboard agent injects current clipId for single-step storyboard planning', () => {
  const projectId = `test_sb_clip_${Date.now()}`;
  const store = ProjectStore.getInstance();
  store.setArtifact(projectId, 'screenplay_json', { clips: [{ id: 'c1', title: '第一幕' }, { id: 'c2', title: '第二幕' }] });
  store.setArtifact(projectId, 'lookdev_entities', {
    characters: [{ characterId: 'char_001', name: '林薇', promptZh: '女侦探', imageUrl: '/media/char_001.png' }],
    locations: [],
    items: [],
  });
  const session = new DirectorAgent({ projectId, clipId: 'c2' });
  try {
    const intent = (session as any).resolveDirectorIntent({
      action: 'propose',
      targetTool: 'film.shooting_script',
      title: '优化第二幕台本与分镜',
      description: '增加第二幕特写镜头',
      params: { instruction: '增加特写镜头' },
    });
    assert.equal(intent.action, 'propose');
    assert.equal(intent.tool, 'film.shooting_script');
    assert.equal(intent.params.clipId, 'c2');
    assert.equal(intent.params.projectId, projectId);
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('game assembly agent routing, phase evaluation, and post task SOP deduction', () => {
  const projectId = `test_game_assembly_${Date.now()}`;
  const store = ProjectStore.getInstance();
  try {
    // 1. DirectorAgent 支持游戏总装域能力
    const agentViaGame = new DirectorAgent({ projectId });

    // 2. 状态机评估：无 PRD 时为 WAITING_FOR_PRD
    const evalWaiting = evaluateGameAssemblyPhase(projectId);
    assert.equal(evalWaiting.phase, 'WAITING_FOR_PRD');
    assert.equal(evalWaiting.hasPrd, false);

    // 3. 状态机评估：注入 PRD 后为 READY_TO_BUILD
    store.setArtifact(projectId, 'screenplay_json', {
      clips: [{ id: 'c1', title: '第一幕' }, { id: 'c2', title: '第二幕' }],
    });
    store.setArtifact(projectId, 'lookdev_entities', {
      characters: [{ characterId: 'char_001', name: '林薇', promptZh: '女侦探', imageUrl: '/media/char_001.png' }],
      locations: [],
      items: [],
    });
    store.setArtifact(projectId, 'film_spec', {
      clips: [{ clipId: 'c1', shots: [{ shotId: 's1', videoUrl: '/media/s1.mp4' }] }],
    });
    store.setArtifact(projectId, 'prd', {
      clips: [{ id: 'c1', title: '第一幕' }, { id: 'c2', title: '第二幕' }],
    });
    const evalReady = evaluateGameAssemblyPhase(projectId);
    assert.equal(evalReady.phase, 'READY_TO_BUILD');
    assert.equal(evalReady.hasPrd, true);
    assert.equal(evalReady.clipCount, 2);

    // 4. 提案意图解析与参数补齐 (game.assembly build & modify)
    const buildIntent = (agentViaGame as any).resolveDirectorIntent({
      action: 'propose',
      targetTool: 'game.assembly',
      title: '全量总装互动影游',
      description: '首次装配可玩站点',
      params: { mode: 'build' },
    });
    assert.equal(buildIntent.action, 'propose');
    assert.equal(buildIntent.tool, 'game.assembly');
    assert.equal(buildIntent.params.projectId, projectId);
    assert.equal(buildIntent.params.mode, 'build');

    const modifyIntent = (agentViaGame as any).resolveDirectorIntent({
      action: 'propose',
      targetTool: 'game.assembly',
      title: '修改主页按钮',
      description: '把开始游戏按钮改大',
      params: { mode: 'modify', modifyInstruction: '把开始游戏按钮改大' },
    });
    assert.equal(modifyIntent.action, 'propose');
    assert.equal(modifyIntent.tool, 'game.assembly');
    assert.equal(modifyIntent.params.mode, 'modify');
    assert.equal(modifyIntent.params.modifyInstruction, '把开始游戏按钮改大');

    // 5. 意图解析：game.compile_story 纯数据同步
    const compileIntent = (agentViaGame as any).resolveDirectorIntent({
      action: 'propose',
      targetTool: 'game.compile_story',
      title: '同步最新剧本数据',
      description: '更新 story.json',
      params: {},
    });
    assert.equal(compileIntent.action, 'propose');
    assert.equal(compileIntent.tool, 'game.compile_story');
    assert.equal(compileIntent.params.projectId, projectId);

    // 6. 验证 SOP 后置推演：game.compile_story 完结时必须要求 chat_only 收官，禁止强制顺位推演
    const compilePrompt = agentViaGame.getPostTaskPrompt(
      { toolName: 'game.compile_story', projectId } as any,
      '数据层同步'
    );
    assert.ok(compilePrompt.includes('reply_only'), 'compile_story 必须引导以 reply_only 自然收官');

    // 7. 验证 DirectorAgent 已挂载 game.prd 与 game.assembly 全链路能力
    const specs = (agentViaGame as any).getIntentToolSpecs();
    assert.ok(specs.some((s: any) => s.toolName === 'game.prd'), '应包含 game.prd');
    assert.ok(specs.some((s: any) => s.toolName === 'game.assembly'), '应包含 game.assembly');
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('single-step propose and modify validate tool input schema upfront', () => {
  const projectId = `test_single_schema_${Date.now()}`;
  const session = new IntentTestAgent({ projectId, sessionId: 'schema_test' });
  try {
    assert.throws(
      () =>
        session.resolve({
          action: 'propose',
          targetTool: 'test.chat_workflow',
          description: '测试参数完整性',
          params: {},
        }),
      /参数不完整/
    );

    session.appendMessage({
      role: 'assistant',
      content: '待审方案',
      proposal: { action: 'propose', tool: 'test.chat_workflow', title: '测试任务', params: { value: 1 } },
    });
    assert.throws(
      () =>
        session.resolve({
          action: 'modify',
          targetTool: 'test.chat_workflow',
          description: '修改测试任务参数',
          params: { value: 'not-a-number' },
        }),
      /参数不完整/
    );
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('planner prompt includes funnel matrix and session state exposes pending proposals for all agents', async () => {
  const projectId = `test_state_section_${Date.now()}`;
  const planner = new DirectorAgent({ projectId });
  const lookdev = new DirectorAgent({ projectId });
  try {
    const plannerPrompt = await planner.buildFullSystemPrompt();
    assert.match(plannerPrompt, /意图决策漏斗/);

    lookdev.appendMessage({
      role: 'assistant',
      content: '定妆方案待审',
      proposal: {
        action: 'propose',
        tool: 'film.lookdev',
        title: '角色定妆 · 艾琳',
        params: { targetKind: 'character', targetId: 'char_ailin' },
      },
    });
    const stateSection = (lookdev as any).renderSessionStateSection();
    assert.match(stateSection, /角色定妆 · 艾琳/);
    assert.match(stateSection, /char_ailin/);
    assert.match(stateSection, /"tool":"film\.lookdev"/);
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('createIntentTools narrows actions without pending proposal and enforces targetTool enum', () => {
  const specs = [
    {
      toolName: 'film.lookdev',
      title: '定妆',
      description: '定妆生成',
      schema: z.object({ projectId: z.string(), targetKind: z.string(), targetId: z.string() }),
    },
    {
      toolName: 'film.shot_video',
      title: '视频渲染',
      description: '渲染镜头视频',
      schema: z.object({ projectId: z.string(), targetKind: z.string(), targetId: z.string() }),
    },
  ];
  const noPending = createIntentTools(specs, false, false)!;
  const planSchema = noPending.plan_pipeline.inputSchema;

  // 无待审提案时，不挂载 control_plan，且 plan_pipeline 禁止选择 modify
  assert.equal(noPending.control_plan, undefined);
  assert.equal(planSchema.safeParse({ mode: 'modify', title: '修改', description: '修改', reply: '修改' }).success, false);
  // operations 内 tool 必须命中真实枚举值
  assert.equal(
    planSchema.safeParse({ mode: 'propose', title: '测试', description: '测试', operations: [{ tool: 'film.nonexistent', title: '测试', params: {} }], reply: '测试' }).success,
    false
  );
  assert.equal(planSchema.safeParse({ mode: 'propose', title: '批量定妆', description: '批量定妆', operations: [{ tool: 'film.lookdev', title: '角色定妆', params: {} }], reply: '开始定妆' }).success, true);

  // 存在待审提案时，挂载 control_plan (approve)，且 plan_pipeline 收窄为 modify
  const withPending = createIntentTools(specs, false, true)!;
  assert.equal(withPending.control_plan.inputSchema.safeParse({ action: 'approve', reply: '同意' }).success, true);
  assert.equal(withPending.plan_pipeline.inputSchema.safeParse({ mode: 'propose', title: '新提案', description: '新提案', reply: '新提案' }).success, false);
  assert.equal(withPending.plan_pipeline.inputSchema.safeParse({ mode: 'modify', title: '改提案', description: '改提案', reply: '改提案' }).success, true);
});

test('AgentRunner silently repairs invalid tool call missing targetTool', async () => {
  const projectId = `test_silent_repair_${Date.now()}`;
  class RepairableAgent extends IntentTestAgent {
    public repairCalled = 0;
    protected override async repairInvalidIntentCall(): Promise<{ intent: any; reply?: string } | null> {
      this.repairCalled++;
      return {
        intent: this.resolveDirectorIntent({
          action: 'propose',
          targetTool: 'test.chat_workflow',
          title: '自愈后测试任务',
          description: '补齐测试任务参数',
          params: { value: 42 },
          reply: '已为你重新生成方案，确认后即开跑。',
        }),
        reply: '已为你重新生成方案，确认后即开跑。',
      };
    }
  }
  const session = new RepairableAgent({ projectId, sessionId: 'repair_test' });
  try {
    // 校验缺失 targetTool 确实会触发 resolveDirectorIntent 抛错，而自愈钩子可返回合法提案
    assert.throws(
      () => session.resolve({ action: 'propose', description: '测试任务', reply: '确认后即开跑。' }),
      /当前提案缺少明确的目标工具/
    );
    const repaired = await (session as any).repairInvalidIntentCall();
    assert.equal(session.repairCalled, 1);
    assert.equal(repaired.intent.action, 'propose');
    assert.equal(repaired.intent.tool, 'test.chat_workflow');
    assert.equal(repaired.intent.params.value, 42);
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('mergeExtractedEntities preserves untouched categories when targetKinds is specified', () => {
  const oldEntities = {
    artStyle: '原有电影写实风格',
    characters: [{ characterId: 'char_old', name: '旧角色', imageUrl: '/media/old_char.png' }],
    locations: [{ locationId: 'loc_mid_deck', name: '中层甲板', imageUrl: '/media/loc_mid.png' }],
    items: [{ itemId: 'item_lock', name: '封锁记录', imageUrl: '/media/item_lock.png' }],
  };
  const newEntities = {
    artStyle: '新提取风格',
    characters: [{ characterId: 'char_new', name: '新角色', imageUrl: '' }],
    locations: [{ locationId: 'loc_corridor_mid', name: '中层甲板走廊', imageUrl: '' }],
    items: [{ itemId: 'item_key', name: '密钥卡', imageUrl: '' }],
  };

  const merged = mergeExtractedEntities(oldEntities, newEntities, ['character']);
  assert.equal(merged.artStyle, '原有电影写实风格');
  assert.equal(merged.characters[0].characterId, 'char_new');
  assert.deepEqual(merged.locations, oldEntities.locations);
  assert.deepEqual(merged.items, oldEntities.items);
});

test('ProjectStore hydrates film_spec from storyboards.json after memory cache reset', () => {
  const projectId = `test_film_spec_hydrate_${Date.now()}`;
  const store = ProjectStore.getInstance();
  const projectDir = getProjectDir(projectId);
  try {
    store.getProject(projectId);
    const clips = [{ clipId: 'c1', sourceNodeId: 'c1', targetDurationSec: 4, shots: [{ shotId: 'c1-01', clipId: 'c1' }] }];
    fs.writeFileSync(`${projectDir}/storyboards.json`, JSON.stringify(clips), 'utf-8');
    (store as any).cache.delete(projectId);

    const filmSpec = store.getArtifact<any>(projectId, 'film_spec');
    assert.ok(filmSpec);
    assert.equal(filmSpec.projectId, projectId);
    assert.equal(filmSpec.clips.length, 1);
    assert.equal(filmSpec.clips[0].shots[0].shotId, 'c1-01');
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('ProjectStore.mutateArtifact supports initial creation and disk flush when artifact does not pre-exist', () => {
  const projectId = `test_mutate_init_${Date.now()}`;
  const store = ProjectStore.getInstance();
  const projectDir = getProjectDir(projectId);
  try {
    store.getProject(projectId);

    // 1. 验证初次创建 film_spec：当产物不存在时，mutator 返回新对象成功落盘
    const mutatedSpec = store.mutateArtifact(projectId, 'film_spec', (current) => {
      const spec = current || { clips: [] };
      spec.clips.push({ clipId: 'c1', title: '测试分幕' });
      return spec;
    });

    assert.ok(mutatedSpec);
    assert.equal(mutatedSpec.clips.length, 1);
    assert.equal(mutatedSpec.clips[0].clipId, 'c1');

    // 磁盘验证
    const diskFile = `${projectDir}/film_spec.json`;
    assert.ok(fs.existsSync(diskFile), 'film_spec.json 应成功写盘');
    const parsed = JSON.parse(fs.readFileSync(diskFile, 'utf-8'));
    assert.equal(parsed.clips[0].clipId, 'c1');

    // 2. 验证 mutator 返回空且无 initialValue 时仍保持异常防护
    assert.throws(
      () => store.mutateArtifact(projectId, 'non_existent_key', () => {}),
      /无法更新不存在的产物: non_existent_key/
    );
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('AgentRunner resolveDirectorIntent respects explicit description and falls back to title', () => {
  const projectId = `test_intent_desc_${Date.now()}`;
  const agent = new IntentTestAgent({ projectId, sessionId: 'test_session' });
  try {
    // 1. 当未显式传递 description 时，自愈回退提取 title
    const intentFallback = (agent as any).resolveDirectorIntent({
      action: 'propose', targetTool: 'test.chat_workflow', title: '角色定妆 · 艾琳',
      params: { value: 100 }, reply: '已出具方案',
    });
    assert.equal(intentFallback.description, '角色定妆 · 艾琳');

    // 2. 当显式传递 description 时，优先使用面向创作者的 description
    const intentExplicit = (agent as any).resolveDirectorIntent({
      action: 'propose',
      targetTool: 'test.chat_workflow',
      title: '角色定妆 · 艾琳',
      description: '三视图双脚并拢硬纠偏，零缝隙贴合',
      params: { value: 100 },
      reply: '已出具方案',
    });
    assert.equal(intentExplicit.description, '三视图双脚并拢硬纠偏，零缝隙贴合');
  } finally {
    const dir = getProjectDir(projectId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('chat persists task bindings while projecting current TaskStore state', () => {
  const projectId = `test_task_projection_${Date.now()}`;
  const session = new IntentTestAgent({ projectId, sessionId: 'projection' });
  try {
    const taskId = `task_projection_${Date.now()}`;
    taskStore.saveTask({ taskId, projectId, toolName: 'test.chat_workflow', status: 'running',
      input: {}, createdAt: Date.now(), progress: { current: 3, total: 5, percent: 60, message: '处理中' } });
    const message = session.appendMessage({ role: 'assistant', content: '开始处理', taskId,
      taskStatus: 'pending', taskProgress: { percent: 10 } });
    const file = `${getProjectDir(projectId)}/chat/projection.json`;
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))[0];
    assert.equal(saved.taskId, taskId);
    assert.equal(saved.taskStatus, undefined);
    assert.equal(saved.taskProgress, undefined);
    assert.equal(session.getMessages()[0].taskProgress?.percent, 60);
    taskStore.saveTask({ taskId, projectId, toolName: 'test.chat_workflow', status: 'completed',
      input: {}, createdAt: Date.now(), progress: { current: 5, total: 5, percent: 100, message: '完成' } });
    assert.equal(session.getMessages()[0].taskStatus, 'completed');
    assert.equal(session.getMessages()[0].taskProgress?.percent, 100);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].taskProgress, undefined);
    assert.equal(message.taskId, taskId);
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('plan steps follow replacement tasks without rewriting chat history', () => {
  const projectId = `test_plan_projection_${Date.now()}`;
  const session = new IntentTestAgent({ projectId, sessionId: 'plan_projection' });
  try {
    const oldTaskId = `task_old_${Date.now()}`;
    const newTaskId = `task_new_${Date.now()}`;
    taskStore.saveTask({ taskId: oldTaskId, projectId, toolName: 'test.chat_workflow',
      status: 'failed', input: {}, createdAt: Date.now(), error: '旧任务失败' });
    session.appendMessage({ role: 'assistant', content: '开始处理', metadata: { summaryStatus: 'skipped' },
      planSteps: [{ stepIndex: 0, taskId: oldTaskId, tool: 'test.chat_workflow', title: '测试步骤', status: 'failed' }] });
    taskStore.saveTask({ taskId: newTaskId, projectId, toolName: 'test.chat_workflow',
      replacesTaskId: oldTaskId, status: 'running', input: {}, createdAt: Date.now() + 1 });
    const projected = session.getMessages()[0];
    assert.equal(projected.planSteps?.[0].taskId, newTaskId);
    assert.equal(projected.taskStatus, 'running');
    assert.equal(projected.metadata?.summaryStatus, 'pending');
    const saved = JSON.parse(fs.readFileSync(`${getProjectDir(projectId)}/chat/plan_projection.json`, 'utf8'))[0];
    assert.equal(saved.planSteps[0].taskId, oldTaskId);
    assert.equal(saved.planSteps[0].status, undefined);
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('character pose contract applies feet_together constraint gracefully', () => {
  const prompt = applyCharacterPoseConstraint({ text: '角色正面全身站立', negative: '' },
    { stance: 'feet_together' });
  assert.match(prompt.text, /双脚严格并拢/);
  assert.match(prompt.negative, /双脚分开/);
});

test('visual edits update the selected image directly and record version history', async () => {
  const projectId = `test_visual_candidate_${Date.now()}`;
  const store = ProjectStore.getInstance();
  const originalUrl = `/media/${projectId}/assets/entities/original.png`;
  store.setArtifact(projectId, 'lookdev_entities', {
    artStyle: '写实',
    characters: [{ characterId: 'char_1', name: '角色', identity: '', appearanceSummary: '',
      promptZh: '原设定', imageUrl: originalUrl, selectedVersionId: 'v_original',
      versions: [{ versionId: 'v_original', imageUrl: originalUrl, createdAt: new Date().toISOString() }] }],
    locations: [], items: [],
  });
  MediaProviderFactory.setImageProvider(new MockImageProvider());
  try {
    const source = store.getArtifact<any>(projectId, 'lookdev_entities').characters[0];
    source.selectedVersionId = undefined;
    await assert.rejects(
      renderLookdevTarget({ projectId, targetKind: 'character', targetId: 'char_1',
        customPrompt: '换成黑色外套', force: true }, projectId, { reportProgress: () => {} } as any),
      /当前图片与选用版本不一致/,
    );
    source.selectedVersionId = 'v_original';
    const output = await renderLookdevTarget({ projectId, targetKind: 'character', targetId: 'char_1',
      customPrompt: '换成黑色外套', force: true }, projectId, { reportProgress: () => {} } as any);
    const entity = store.getArtifact<any>(projectId, 'lookdev_entities').characters[0];
    assert.equal(output.reviewStatus, 'accepted');
    assert.equal(entity.imageUrl, output.mediaUrl);
    assert.equal(entity.selectedVersionId, output.versionId);
    assert.equal(entity.promptZh, '换成黑色外套');
    assert.equal(entity.versions.at(-1).reviewStatus, 'accepted');
    assert.equal(entity.versions.at(-1).promptZh, '换成黑色外套');
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('AgentRunner injects memory-only pending_proposal_context envelope into user turn when proposal is pending', () => {
  const projectId = `test_envelope_${Date.now()}`;
  const session = new DirectorAgent({ projectId });
  try {
    session.appendMessage({
      role: 'assistant',
      content: '方案待审',
      proposal: {
        action: 'propose',
        title: '角色定妆 · 艾琳',
        description: '为艾琳生成定妆图',
        params: { targetKind: 'character', targetId: 'char_ailin' },
        operations: [
          { tool: 'film.lookdev', title: '定妆 · 艾琳', params: { targetKind: 'character', targetId: 'char_ailin' } },
        ],
      },
    });

    const pending = [...session.getMessages()].reverse().find((m) => m.proposal && !m.proposalResolved);
    assert.ok(pending);
    assert.equal(pending.proposal?.title, '角色定妆 · 艾琳');

    // 落盘历史中无任何信封标签
    const diskMessages = session.getMessages();
    assert.equal(diskMessages.every((m) => !m.content.includes('<pending_proposal_context>')), true);
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('DirectorIntentResolver and buildTrailingPhasePlaceholders honor planScope endPhase and onlyStale', () => {
  const specs = [
    {
      toolName: 'planner.screenplay_writer',
      title: '互动全景剧本',
      description: '生成全景剧本',
      schema: z.object({ projectId: z.string(), userPrompt: z.string() }),
    },
  ];

  const proposeIntent = DirectorIntentResolver.resolve({
    args: {
      action: 'propose',
      tool: 'planner.screenplay_writer',
      title: '全景剧本与定妆',
      description: '先推进到视觉定妆阶段',
      params: { userPrompt: '悬疑古宅' },
      planScope: { endPhase: 'lookdev', targetClipIds: ['clip_1'], onlyStale: true },
      reply: '已生成阶段至定妆的方案。',
    },
    projectId: 'proj_plan_scope',
    specs,
  });

  assert.ok(proposeIntent);
  assert.deepEqual(proposeIntent.planScope, {
    endPhase: 'lookdev',
    targetClipIds: ['clip_1'],
    onlyStale: true,
  });

  const approveIntent = DirectorIntentResolver.resolve({
    args: {
      action: 'approve',
      reply: '好的，开始执行。',
    },
    projectId: 'proj_plan_scope',
    specs,
    pendingProposal: proposeIntent,
  });

  assert.ok(approveIntent);
  assert.deepEqual(approveIntent.planScope, {
    endPhase: 'lookdev',
    targetClipIds: ['clip_1'],
    onlyStale: true,
  });

  const lookdevOnlyPlaceholders = buildTrailingPhasePlaceholders('phase_planner', 'lookdev');
  assert.deepEqual(
    lookdevOnlyPlaceholders.map((p) => p.phaseId),
    ['phase_lookdev']
  );

  const plannerOnlyPlaceholders = buildTrailingPhasePlaceholders('phase_planner', 'planner');
  assert.equal(plannerOnlyPlaceholders.length, 0);

  const fullPlaceholders = buildTrailingPhasePlaceholders('phase_planner', 'game');
  assert.deepEqual(
    fullPlaceholders.map((p) => p.phaseId),
    ['phase_lookdev', 'phase_storyboard', 'phase_game']
  );

  const fullGameProposal = DirectorIntentResolver.resolve({
    projectId: 'proj_scope_phases',
    specs,
    args: {
      action: 'propose',
      title: '互动影游全流程',
      operations: [{ tool: 'planner.screenplay_writer', title: '剧本推演', params: { userPrompt: '做个游戏' } }],
      planScope: { endPhase: 'game' },
      reply: '已出全流程方案。',
    },
  });
  assert.equal(fullGameProposal?.planPhases?.length, 4);
  assert.deepEqual(
    fullGameProposal?.planPhases?.[2]?.tools.map((t) => t.tool),
    ['film.shooting_script', 'film.shot_video']
  );

  const singleStageProposal = DirectorIntentResolver.resolve({
    projectId: 'proj_scope_single',
    specs,
    args: {
      action: 'propose',
      title: '单阶段剧本',
      operations: [{ tool: 'planner.screenplay_writer', title: '剧本推演', params: { userPrompt: '写剧本' } }],
      reply: '已出剧本方案。',
    },
  });
  assert.equal(singleStageProposal?.planPhases, undefined);

  const customSpecs = [
    ...specs,
    {
      toolName: 'film.asset_manifest',
      title: '资产清单',
      description: '提取资产清单',
      schema: z.object({ projectId: z.string() }),
    },
    {
      toolName: 'film.shooting_script',
      title: '分镜摄制台本',
      description: '生成分镜台本',
      schema: z.object({ projectId: z.string(), clipId: z.string() }),
    },
  ];
  const customPlannedProposal = DirectorIntentResolver.resolve({
    projectId: 'proj_custom_planned_phases',
    specs: customSpecs,
    args: {
      action: 'propose',
      title: '从剧本做到分镜台本',
      operations: [{ tool: 'planner.screenplay_writer', title: '剧本推演', params: { userPrompt: '写悬疑剧本' } }],
      planScope: {
        stopAfter: 'film.shooting_script',
      },
      reply: '已按要求规划至分镜台本。',
    },
  });
  assert.equal(customPlannedProposal?.planPhases?.length, 3);
  assert.equal(customPlannedProposal?.planScope?.endPhase, 'storyboard');
  assert.equal(customPlannedProposal?.planScope?.endTool, 'film.shooting_script');
});

test('failed masterPlan marks pending_phase placeholders as cancelled and triggers post-plan summary', async () => {
  const projectId = `test_master_fail_${Date.now()}`;
  const store = new AgentSessionStore(projectId, 'director');
  try {
    const failedTaskId = `task_fail_${Date.now()}`;
    taskStore.saveTask({
      taskId: failedTaskId,
      projectId,
      toolName: 'planner.screenplay_writer',
      retryCount: 0,
      maxRetries: 0,
      status: 'failed',
      input: {},
      createdAt: Date.now() - 1000,
      completedAt: Date.now(),
      durationMs: 500,
      error: '剧本拓扑校验失败',
    });

    const msg = store.appendMessage({
      role: 'assistant',
      content: '已批准联合制片计划。',
      taskTitle: '纸扎铺的第七个客人',
      metadata: {
        masterPlan: true,
        masterPlanStopped: true,
        summaryStatus: 'pending',
      },
      planSteps: [
        {
          stepIndex: 0,
          taskId: failedTaskId,
          tool: 'planner.screenplay_writer',
          title: '全景剧本推演',
          phaseId: 'phase_planner',
          phaseTitle: '阶段 1 · 剧本',
          status: 'failed',
          gate: 'auto',
        },
        ...buildTrailingPhasePlaceholders('phase_planner', 'game').map((step, idx) => ({
          ...step,
          stepIndex: idx + 1,
        })),
      ],
    });

    const projected = store.getMessages().find((m) => m.id === msg.id);
    assert.ok(projected);
    assert.equal(projected.taskStatus, 'failed');
    assert.equal(projected.planSteps?.[0]?.status, 'failed');
    assert.equal(projected.planSteps?.[1]?.status, 'cancelled');
    assert.equal(projected.planSteps?.[2]?.status, 'cancelled');
    assert.equal(projected.planSteps?.[3]?.status, 'cancelled');

    const hydrated = hydratePlanSteps(projected.planSteps || [], Boolean(projected.metadata?.masterPlanStopped));
    assert.equal(
      hydrated.every((step) => isPlanStepTerminal(step.status, step.taskId)),
      true
    );

    let capturedPrompt = '';
    registerSummaryDelegate({
      async runSummaryStream(params) {
        capturedPrompt = params.message;
        const text = '阶段 1 失败，已自动止损并取消后续阶段。';
        store.updateMessage(params.targetMessageId, { postSummarySpeech: text });
        params.onTextChunk(text);
      },
      getPostTaskPrompt: () => '',
    });

    await ensurePlanSummary(projectId, 'director', msg.id);
    const afterSummary = store.getMessages().find((m) => m.id === msg.id);
    assert.equal(afterSummary?.metadata?.summaryStatus, 'completed');
    assert.match(afterSummary?.postSummarySpeech || '', /已自动止损/);
    assert.match(capturedPrompt, /失败 1，取消 3/);
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('failed masterPlan summary proposal inherits planScope and remaining planPhases', () => {
  const projectId = `test_inherit_phases_${Date.now()}`;
  const agent = new DirectorAgent({ projectId });
  try {
    const failedTaskId = `task_fail_inherit_${Date.now()}`;
    taskStore.saveTask({
      taskId: failedTaskId,
      projectId,
      toolName: 'planner.screenplay_writer',
      retryCount: 0,
      maxRetries: 0,
      status: 'failed',
      input: {},
      createdAt: Date.now() - 1000,
      completedAt: Date.now(),
      durationMs: 400,
      error: '大纲校验失败',
    });

    const msg = agent.appendMessage({
      role: 'assistant',
      content: '开始全流程。',
      metadata: {
        masterPlan: true,
        masterPlanStopped: true,
        summaryStatus: 'running',
        planScope: { endPhase: 'game', endTool: 'game.assembly' },
        planPhases: [
          {
            phaseId: 'phase_planner',
            phaseTitle: '阶段 1 · 剧本',
            tools: [{ tool: 'planner.screenplay_writer', label: '全景剧本' }],
          },
          {
            phaseId: 'phase_lookdev',
            phaseTitle: '阶段 2 · 定妆',
            tools: [{ tool: 'film.asset_manifest', label: '资产清单' }],
          },
          {
            phaseId: 'phase_game',
            phaseTitle: '阶段 4 · 游戏总装',
            tools: [{ tool: 'game.assembly', label: '游戏总装' }],
          },
        ],
      },
      planSteps: [
        {
          stepIndex: 0,
          taskId: failedTaskId,
          tool: 'planner.screenplay_writer',
          title: '全景剧本',
          phaseId: 'phase_planner',
          phaseTitle: '阶段 1 · 剧本',
          status: 'failed',
          gate: 'auto',
        },
        ...buildTrailingPhasePlaceholders('phase_planner', 'game').map((step, idx) => ({
          ...step,
          stepIndex: idx + 1,
        })),
      ],
    });

    (agent as any).persistStreamOutcome(
      {
        cleanText: '阶段 1 大纲校验失败，已生成修复并续跑全流程方案。',
        intent: {
          action: 'propose',
          title: '修复阶段 1 并继续后续阶段',
          operations: [{ tool: 'planner.screenplay_writer', title: '重写剧本', params: { userPrompt: 'test' } }],
          plannedPhases: [
            {
              phaseId: 'phase_planner',
              phaseTitle: '阶段 1 · 剧本修复',
              tools: [{ tool: 'planner.screenplay_writer', label: '全景剧本修复' }],
            },
          ],
        },
      },
      { targetMessageId: msg.id, focusTagFields: {}, pendingProposalId: null }
    );

    const updated = agent.getMessages().find((m) => m.id === msg.id);
    assert.equal(updated?.metadata?.summaryStatus, 'completed');
    assert.equal(updated?.proposalResolved, false);
    assert.equal(updated?.proposal?.planScope?.endPhase, 'game');
    assert.deepEqual(
      updated?.proposal?.planPhases?.map((p) => p.phaseId),
      ['phase_planner', 'phase_lookdev', 'phase_game']
    );
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('masterPlan creates parent director.master_plan task, links child parentTaskId, and cascades cancel', () => {
  const projectId = `test_parent_task_${Date.now()}`;
  try {
    const planTask = taskDispatcher.createPlanTask({
      projectId,
      title: '全流程计划',
      totalSteps: 2,
      input: { projectId },
    });
    assert.equal(planTask.toolName, 'director.master_plan');
    assert.equal(planTask.status, 'running');

    const child1 = {
      taskId: `task_child_1_${Date.now()}`,
      projectId,
      toolName: 'planner.screenplay_writer',
      parentTaskId: planTask.taskId,
      status: 'running' as const,
      input: { projectId },
      createdAt: Date.now(),
    };
    const child2 = {
      taskId: `task_child_2_${Date.now()}`,
      projectId,
      toolName: 'film.asset_manifest',
      parentTaskId: planTask.taskId,
      status: 'pending' as const,
      input: { projectId },
      createdAt: Date.now(),
    };
    taskStore.saveTask(child1);
    taskStore.saveTask(child2);

    const cancelled = taskDispatcher.cancel(planTask.taskId);
    assert.equal(cancelled, true);
    assert.equal(taskStore.getTask(planTask.taskId)?.status, 'cancelled');
    assert.equal(taskStore.getTask(child1.taskId)?.status, 'cancelled');
    assert.equal(taskStore.getTask(child2.taskId)?.status, 'cancelled');
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('masterPlan scoped to a phase stops at that phase and never advances to downstream work', async () => {
  const projectId = `test_master_stop_${Date.now()}`;
  const store = new AgentSessionStore(projectId, 'director');
  const messageId = `msg_stop_${Date.now()}`;
  const mk = (taskId: string, toolName: string, input: Record<string, any> = {}) => ({
    taskId,
    projectId,
    toolName,
    retryCount: 0,
    maxRetries: 0,
    status: 'completed' as const,
    input: { projectId, ...input, __chatContext: { sessionId: 'director', messageId } },
    createdAt: Date.now() - 5000,
    completedAt: Date.now(),
    durationMs: 100,
  });
  const sp = mk('stop_sp', 'planner.screenplay_writer');
  const manifest = mk('stop_manifest', 'film.asset_manifest');
  const spec = mk('stop_spec', 'film.entity_spec', { targetKind: 'character', targetId: 'c1' });
  const look = mk('stop_look', 'film.lookdev', { targetKind: 'character', targetId: 'c1' });

  try {
    // 前三步已完成并落库，计划消息引用它们
    [sp, manifest, spec].forEach((task) => taskStore.saveTask(task));
    const msg = store.appendMessage({
      id: messageId,
      role: 'assistant',
      content: '已批准：做到定妆为止。',
      taskId: 'stop_plan',
      taskTitle: '做到定妆为止',
      metadata: {
        masterPlan: true,
        summaryStatus: 'pending',
        planScope: { endPhase: 'lookdev' },
        planPhases: buildPlanPhasesPreview('planner.screenplay_writer', 'game'),
      },
      planSteps: [
        { stepIndex: 0, taskId: sp.taskId, tool: sp.toolName, title: '剧本', phaseId: 'phase_planner', phaseTitle: '阶段 1', gate: 'auto' },
        { stepIndex: 1, taskId: manifest.taskId, tool: manifest.toolName, title: '资产清单', phaseId: 'phase_lookdev', phaseTitle: '阶段 2', gate: 'auto' },
        { stepIndex: 2, taskId: spec.taskId, tool: spec.toolName, title: '视觉规格', phaseId: 'phase_lookdev', phaseTitle: '阶段 2', gate: 'auto' },
        { stepIndex: 3, taskId: look.taskId, tool: look.toolName, title: '定妆', phaseId: 'phase_lookdev', phaseTitle: '阶段 2', gate: 'auto' },
        // 计划卡上排在停点之后的占位步骤
        ...buildTrailingPhasePlaceholders('phase_lookdev', 'game').map((step, idx) => ({ ...step, stepIndex: 4 + idx })),
      ],
    });

    // 最后一步定妆完成 → 触发计划推进判定
    taskStore.saveTask(look);
    await new Promise((resolve) => setTimeout(resolve, 400));

    const projected = store.getMessages().find((m) => m.id === msg.id);
    assert.ok(projected?.planSteps);
    // 停在定妆：停点之后的占位步骤不属于本次范围，从计划里摘掉，计划以全部完成收官
    assert.deepEqual(
      projected.planSteps.map((step) => step.status),
      ['completed', 'completed', 'completed', 'completed']
    );
    assert.equal(projected.taskStatus, 'completed');
    assert.deepEqual(
      (projected.metadata?.planPhases || []).map((phase: any) => phase.phaseId),
      ['phase_planner', 'phase_lookdev']
    );
    // 没有越过停点派发任何分镜或后续工序
    const dispatched = taskStore.getTasksByProject(projectId).map((task) => task.toolName);
    assert.equal(dispatched.some((name) => /shooting_script|shot_|game\./.test(name)), false);
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('master plan starting at storyboard continues to shot videos without a second approval', async () => {
  const projectId = `test_storyboard_continue_${Date.now()}`;
  const store = ProjectStore.getInstance();
  const originalMotion = taskToolRegistry.getTool('film.shot_motion_prompt');
  const originalVideo = taskToolRegistry.getTool('film.shot_video');

  class InstantMotionTool extends BaseTaskTool<any, any> {
    public readonly toolName = 'film.shot_motion_prompt';
    public readonly description = '测试动态推演';
    protected buildWorkflow(): any {
      return {};
    }
    public override async execute(args: any): Promise<any> {
      await args.callbacks.onResult({ success: true, data: {}, durationMs: 0 });
    }
  }
  class InstantVideoTool extends BaseTaskTool<any, any> {
    public readonly toolName = 'film.shot_video';
    public readonly description = '测试视频渲染';
    protected buildWorkflow(): any {
      return {};
    }
    public override async execute(args: any): Promise<any> {
      await args.callbacks.onResult({ success: true, data: {}, durationMs: 0 });
    }
  }
  taskToolRegistry.register(new InstantMotionTool());
  taskToolRegistry.register(new InstantVideoTool());

  try {
    store.setArtifact(projectId, 'screenplay_json', {
      clips: [{ id: 'c1', title: '第一幕' }, { id: 'c2', title: '第二幕' }],
    });
    store.setArtifact(projectId, 'storyboards', [
      {
        clipId: 'c1',
        shots: [
          { shotId: 'shot_1', title: '镜头 1' },
          { shotId: 'shot_2', title: '镜头 2' },
        ],
      },
    ]);

    const scriptTaskId = `task_script_${Date.now()}`;
    taskStore.saveTask({
      taskId: scriptTaskId,
      projectId,
      toolName: 'film.shooting_script',
      retryCount: 0,
      maxRetries: 0,
      status: 'completed',
      input: {
        projectId,
        clipId: 'c1',
        __chatContext: { sessionId: 'director', messageId: 'msg_storyboard_continue' },
      },
      createdAt: Date.now() - 1000,
      startedAt: Date.now() - 1000,
      completedAt: Date.now(),
      durationMs: 1000,
    });

    const chat = new AgentSessionStore(projectId, 'director');
    const msg = chat.appendMessage({
      role: 'assistant',
      content: '第一幕台本已落盘，继续渲染镜头。',
      taskTitle: '第一幕一路做到视频',
      metadata: {
        masterPlan: true,
        planScope: {
          endTool: 'film.shot_video',
          endPhase: 'storyboard',
          targetClipIds: ['c1'],
        },
      },
      planSteps: [
        {
          stepIndex: 0,
          taskId: scriptTaskId,
          tool: 'film.shooting_script',
          title: '第一幕台本',
          status: 'completed',
          phaseId: 'phase_storyboard',
          phaseTitle: '阶段 3',
          gate: 'auto',
        },
      ],
    });

    await advanceMasterPlanIfNeeded(projectId, 'director', msg.id);

    const projected = chat.getMessages().find((m) => m.id === msg.id);
    assert.ok(projected?.planSteps);
    assert.deepEqual(
      projected.planSteps.map((step) => step.tool),
      ['film.shooting_script', 'film.shot_motion_prompt', 'film.shot_video']
    );
    // 编排器逐镜展开的 video 必须 force：motion 刚重推演过提示词，不 force 会被已有 videoUrl 跳过
    const videoStep = projected.planSteps.find((s) => s.tool === 'film.shot_video');
    const videoInput = videoStep && taskStore.getTask(videoStep.taskId)?.input;
    assert.equal((videoInput as any)?.force, true, '逐镜展开的 video 任务必须强制重渲');
  } finally {
    if (originalMotion) taskToolRegistry.register(originalMotion);
    if (originalVideo) taskToolRegistry.register(originalVideo);
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('intent layer passes shot operations through untouched; per-shot expansion and force belong to the orchestrator', () => {
  const projectId = `test_shot_sequence_intent_${Date.now()}`;
  const store = ProjectStore.getInstance();
  try {
    store.setArtifact(projectId, 'storyboards', [
      {
        clipId: 'c1',
        shots: [
          { shotId: 'c1-01', title: '镜头 1' },
          { shotId: 'c1-02', title: '镜头 2' },
          { shotId: 'c1-03', title: '镜头 3' },
          { shotId: 'c1-04', title: '镜头 4' },
        ],
      },
    ]);
    const specs = [
      {
        toolName: 'film.shot_motion_prompt',
        title: '动态推演',
        description: '测试动态推演',
        schema: z.object({ projectId: z.string(), clipId: z.string(), shotId: z.string() }),
      },
      {
        toolName: 'film.shot_video',
        title: '视频渲染',
        description: '测试视频渲染',
        schema: z.object({
          projectId: z.string(),
          clipId: z.string().optional(),
          shotId: z.string().optional(),
          force: z.boolean().optional(),
        }),
      },
    ];
    const operations = [
      ...['c1-01', 'c1-02', 'c1-03', 'c1-04'].map((shotId) => ({
        tool: 'film.shot_motion_prompt',
        title: `动态推演 ${shotId}`,
        params: { projectId, clipId: 'c1', shotId },
      })),
      { tool: 'film.shot_video', title: '视频渲染', params: { projectId, clipId: 'c1' } },
    ];

    const videoScopeIntent = DirectorIntentResolver.resolve({
      projectId,
      specs,
      args: {
        action: 'propose',
        title: '第一幕逐镜动态推演与视频渲染',
        description: '逐镜串行',
        operations,
        planScope: { stopAfter: 'film.shot_video' },
        reply: '已编排第一幕镜头流程。',
      },
    });
    // 意图层不展开镜头、不填 shotId、不塞 force —— 原样透传模型给的阶段级/单镜步骤
    assert.deepEqual(
      videoScopeIntent?.operations?.map((op) => op.tool),
      ['film.shot_motion_prompt', 'film.shot_motion_prompt', 'film.shot_motion_prompt', 'film.shot_motion_prompt', 'film.shot_video']
    );
    assert.deepEqual(
      videoScopeIntent?.operations?.map((op) => op.params.shotId),
      ['c1-01', 'c1-02', 'c1-03', 'c1-04', undefined]
    );
    assert.equal(
      videoScopeIntent?.operations?.some((op) => op.params.force === true),
      false,
      '意图层不得替编排器塞 force'
    );

    // 重跑场景：模型给的全幕 video 步骤原样透传，force 由编排器逐镜展开时统一加
    const rerunIntent = DirectorIntentResolver.resolve({
      projectId,
      specs,
      args: {
        action: 'propose',
        title: '第一幕视频渲染重跑',
        description: '重新推演提示词再渲染',
        operations: [{ tool: 'film.shot_video', title: '视频渲染', params: { projectId } }],
        planScope: { stopAfter: 'film.shot_video', targetClipIds: ['c1'] },
        reply: '先重做提示词再渲染。',
      },
    });
    assert.deepEqual(
      rerunIntent?.operations?.map((op) => op.tool),
      ['film.shot_video']
    );
    assert.equal(rerunIntent?.operations?.[0].params.force, undefined);

    const promptOnlyIntent = DirectorIntentResolver.resolve({
      projectId,
      specs,
      args: {
        action: 'propose',
        title: '批量提取提示词',
        description: '只提取提示词',
        operations: operations.slice(0, 4),
        planScope: { stopAfter: 'film.shot_motion_prompt' },
        reply: '已编排提示词提取。',
      },
    });
    assert.equal(promptOnlyIntent?.operations?.length, 4);
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('master plan continues to the next shot after one shot motion and video complete', async () => {
  const projectId = `test_shot_anchor_${Date.now()}`;
  const store = ProjectStore.getInstance();
  const originalMotion = taskToolRegistry.getTool('film.shot_motion_prompt');
  const originalVideo = taskToolRegistry.getTool('film.shot_video');

  class InstantMotionTool extends BaseTaskTool<any, any> {
    public readonly toolName = 'film.shot_motion_prompt';
    public readonly description = '测试动态推演';
    protected buildWorkflow(): any {
      return {};
    }
    public override async execute(args: any): Promise<any> {
      await args.callbacks.onResult({ success: true, data: {}, durationMs: 0 });
    }
  }
  class InstantVideoTool extends BaseTaskTool<any, any> {
    public readonly toolName = 'film.shot_video';
    public readonly description = '测试视频渲染';
    protected buildWorkflow(): any {
      return {};
    }
    public override async execute(args: any): Promise<any> {
      await args.callbacks.onResult({ success: true, data: {}, durationMs: 0 });
    }
  }
  taskToolRegistry.register(new InstantMotionTool());
  taskToolRegistry.register(new InstantVideoTool());

  try {
    store.setArtifact(projectId, 'screenplay_json', {
      clips: [{ id: 'c1', title: '第一幕' }, { id: 'c2', title: '第二幕' }],
    });
    store.setArtifact(projectId, 'storyboards', [
      {
        clipId: 'c1',
        shots: [
          { shotId: 'c1-01', title: '镜头 1' },
          { shotId: 'c1-02', title: '镜头 2' },
        ],
      },
    ]);

    const finishedSteps = [
      { tool: 'film.shot_motion_prompt', input: { projectId, clipId: 'c1', shotId: 'c1-01' } },
      { tool: 'film.shot_video', input: { projectId, clipId: 'c1', shotId: 'c1-01' } },
    ].map(({ tool, input }, idx) => {
      const taskId = `task_${tool.replace('.', '_')}_${Date.now()}_${idx}`;
      taskStore.saveTask({
        taskId,
        projectId,
        toolName: tool,
        retryCount: 0,
        maxRetries: 0,
        status: 'completed',
        input: { ...input, __chatContext: { sessionId: 'director', messageId: 'msg_shot_anchor' } },
        createdAt: Date.now() - 2000,
        startedAt: Date.now() - 2000,
        completedAt: Date.now(),
        durationMs: 2000,
      });
      return {
        stepIndex: idx,
        taskId,
        tool,
        title: tool,
        status: 'completed' as const,
        phaseId: 'phase_storyboard',
        phaseTitle: '阶段 3',
        gate: 'auto' as const,
      };
    });

    const chat = new AgentSessionStore(projectId, 'director');
    const msg = chat.appendMessage({
      role: 'assistant',
      content: '镜头 1 已完成，继续镜头 2。',
      taskTitle: '第一幕逐镜推进',
      metadata: {
        masterPlan: true,
        planScope: {
          endTool: 'film.shot_video',
          endPhase: 'storyboard',
          targetClipIds: ['c1'],
        },
      },
      planSteps: finishedSteps,
    });

    await advanceMasterPlanIfNeeded(projectId, 'director', msg.id);

    const projected = chat.getMessages().find((m) => m.id === msg.id);
    assert.ok(projected?.planSteps);
    assert.deepEqual(
      projected.planSteps.map((step) => step.tool),
      [
        'film.shot_motion_prompt',
        'film.shot_video',
        'film.shot_motion_prompt',
        'film.shot_video',
      ]
    );
  } finally {
    if (originalMotion) taskToolRegistry.register(originalMotion);
    if (originalVideo) taskToolRegistry.register(originalVideo);
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('master plan expands lookdev entities one at a time, not all at once', async () => {
  const projectId = `test_entity_serial_${Date.now()}`;
  const store = ProjectStore.getInstance();
  const originalSpec = taskToolRegistry.getTool('film.entity_spec');
  const originalLookdev = taskToolRegistry.getTool('film.lookdev');

  class InstantSpecTool extends BaseTaskTool<any, any> {
    public readonly toolName = 'film.entity_spec';
    public readonly description = '测试视觉规格';
    protected buildWorkflow(): any {
      return {};
    }
    public override async execute(args: any): Promise<any> {
      await args.callbacks.onResult({ success: true, data: {}, durationMs: 0 });
    }
  }
  class InstantLookdevTool extends BaseTaskTool<any, any> {
    public readonly toolName = 'film.lookdev';
    public readonly description = '测试定妆';
    protected buildWorkflow(): any {
      return {};
    }
    public override async execute(args: any): Promise<any> {
      await args.callbacks.onResult({ success: true, data: {}, durationMs: 0 });
    }
  }
  taskToolRegistry.register(new InstantSpecTool());
  taskToolRegistry.register(new InstantLookdevTool());

  try {
    store.setArtifact(projectId, 'lookdev_entities', {
      characters: [
        { characterId: 'char_a', name: '阿禾' },
        { characterId: 'char_b', name: '父亲' },
      ],
      locations: [],
      items: [],
    });

    const manifestTaskId = `task_manifest_${Date.now()}`;
    taskStore.saveTask({
      taskId: manifestTaskId,
      projectId,
      toolName: 'film.asset_manifest',
      retryCount: 0,
      maxRetries: 0,
      status: 'completed',
      input: { projectId, __chatContext: { sessionId: 'director', messageId: 'msg_entity_serial' } },
      createdAt: Date.now() - 2000,
      startedAt: Date.now() - 2000,
      completedAt: Date.now(),
      durationMs: 2000,
    });

    const chat = new AgentSessionStore(projectId, 'director');
    const msg = chat.appendMessage({
      role: 'assistant',
      content: '资产清单已就绪，逐个实体定妆。',
      taskTitle: '逐实体定妆推进',
      metadata: {
        masterPlan: true,
        planScope: { endTool: 'film.lookdev', endPhase: 'lookdev' },
      },
      planSteps: [
        {
          stepIndex: 0,
          taskId: manifestTaskId,
          tool: 'film.asset_manifest',
          title: '资产清单',
          status: 'completed',
          phaseId: 'phase_lookdev',
          phaseTitle: '阶段 2',
          gate: 'auto',
        },
      ],
    });

    await advanceMasterPlanIfNeeded(projectId, 'director', msg.id);

    const projected = chat.getMessages().find((m) => m.id === msg.id);
    assert.ok(projected?.planSteps);
    // 只展开第一个实体的规格 + 定妆两步，第二个实体要等第一个完成才展开
    assert.deepEqual(
      projected.planSteps.map((step) => step.tool),
      ['film.asset_manifest', 'film.entity_spec', 'film.lookdev']
    );
  } finally {
    if (originalSpec) taskToolRegistry.register(originalSpec);
    if (originalLookdev) taskToolRegistry.register(originalLookdev);
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('master plan with targetEntities expands only the scoped entity', async () => {
  const projectId = `test_entity_scope_${Date.now()}`;
  const store = ProjectStore.getInstance();
  const originalSpec = taskToolRegistry.getTool('film.entity_spec');
  const originalLookdev = taskToolRegistry.getTool('film.lookdev');

  class InstantSpecTool extends BaseTaskTool<any, any> {
    public readonly toolName = 'film.entity_spec';
    public readonly description = '测试视觉规格';
    protected buildWorkflow(): any {
      return {};
    }
    public override async execute(args: any): Promise<any> {
      await args.callbacks.onResult({ success: true, data: {}, durationMs: 0 });
    }
  }
  class InstantLookdevTool extends BaseTaskTool<any, any> {
    public readonly toolName = 'film.lookdev';
    public readonly description = '测试定妆';
    protected buildWorkflow(): any {
      return {};
    }
    public override async execute(args: any): Promise<any> {
      await args.callbacks.onResult({ success: true, data: {}, durationMs: 0 });
    }
  }
  taskToolRegistry.register(new InstantSpecTool());
  taskToolRegistry.register(new InstantLookdevTool());

  try {
    store.setArtifact(projectId, 'lookdev_entities', {
      characters: [
        { characterId: 'char_hero', name: '沈砚秋', importance: 'primary' },
        { characterId: 'char_side', name: '陈三姑', importance: 'supporting' },
      ],
      locations: [],
      items: [],
    });

    const manifestTaskId = `task_manifest_${Date.now()}`;
    taskStore.saveTask({
      taskId: manifestTaskId,
      projectId,
      toolName: 'film.asset_manifest',
      retryCount: 0,
      maxRetries: 0,
      status: 'completed',
      input: { projectId, __chatContext: { sessionId: 'director', messageId: 'msg_entity_scope' } },
      createdAt: Date.now() - 2000,
      startedAt: Date.now() - 2000,
      completedAt: Date.now(),
      durationMs: 2000,
    });

    const chat = new AgentSessionStore(projectId, 'director');
    const msg = chat.appendMessage({
      role: 'assistant',
      content: '只做主角定妆。',
      taskTitle: '主角定妆',
      metadata: {
        masterPlan: true,
        planScope: { endTool: 'film.lookdev', endPhase: 'lookdev', targetEntities: ['沈砚秋'] },
      },
      planSteps: [
        {
          stepIndex: 0,
          taskId: manifestTaskId,
          tool: 'film.asset_manifest',
          title: '资产清单',
          status: 'completed',
          phaseId: 'phase_lookdev',
          phaseTitle: '阶段 2',
          gate: 'auto',
        },
      ],
    });

    await advanceMasterPlanIfNeeded(projectId, 'director', msg.id);

    const projected = chat.getMessages().find((m) => m.id === msg.id);
    assert.ok(projected?.planSteps);
    const specSteps = projected.planSteps.filter((s) => s.tool === 'film.entity_spec');
    // 只展开主角（primary）一步规格：配角不在 scope 内，不该被派发
    assert.equal(specSteps.length, 1);
    const specInput = taskStore.getTask(specSteps[0].taskId)?.input as any;
    assert.equal(specInput.targetId, 'char_hero');
    assert.equal(specInput.name, '沈砚秋');
  } finally {
    if (originalSpec) taskToolRegistry.register(originalSpec);
    if (originalLookdev) taskToolRegistry.register(originalLookdev);
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('restart task with exhausted recovery attempts counts as terminal so plan summary can settle', () => {
  const projectId = `test_restart_exhausted_${Date.now()}`;
  const taskId = `task_video_${Date.now()}`;
  taskStore.saveTask({
    taskId,
    projectId,
    toolName: 'film.shot_video',
    retryCount: 1,
    maxRetries: 0,
    status: 'failed',
    recovery: 'restart',
    recoveryAttempts: 1,
    input: {},
    createdAt: Date.now() - 1000,
    completedAt: Date.now(),
    error: '服务重启中断，任务已终止，可重新触发渲染',
  });
  try {
    // 恢复次数耗尽，不会再被自动重跑 —— 必须按真实 failed 状态视为终态
    assert.equal(isPlanStepTerminal('failed', taskId), true);
    const hydrated = hydratePlanSteps([
      { stepIndex: 0, taskId, tool: 'film.shot_video', title: '视频渲染', status: 'pending' } as any,
    ]);
    assert.equal(hydrated[0].status, 'failed');
    assert.equal(taskStore.listRestartRecoverableTasks().some((t) => t.taskId === taskId), false);
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('control_plan accepts null-padded planScope and preserves pending checkpoint followUps on redundant approve', () => {
  const specs = [
    {
      toolName: 'planner.screenplay_writer',
      title: '全景剧本',
      description: '生成全景剧本',
      schema: z.object({ projectId: z.string(), userPrompt: z.string().optional() }),
    },
  ];
  const tools = createIntentTools(specs, false, { hasPendingProposal: true })!;
  const llmNullPaddedApprove = {
    action: 'approve',
    reply: '收到确认，开始执行。',
    planScope: {
      stopAfter: 'film.lookdev',
      followUps: null,
      targetActs: null,
      targetClipIds: null,
      targetShotIds: null,
      targetEntities: null,
      onlyStale: null,
    },
  };
  assert.equal(tools.control_plan.inputSchema.safeParse(llmNullPaddedApprove).success, true);

  const pendingPhases = buildPlanPhasesPreview('planner.screenplay_writer', 'lookdev');
  const pendingProposal = {
    action: 'modify' as const,
    title: '【修改方案】互动剧本与角色定妆',
    params: { projectId: 'proj_approve_echo' },
    operations: [
      {
        tool: 'planner.screenplay_writer',
        title: '全景剧本推演',
        params: { userPrompt: '中式民间恐怖题材互动影游《纸灯村》' },
      },
    ],
    planScope: {
      endTool: 'film.asset_manifest',
      endPhase: 'lookdev' as const,
      followUps: ['film.lookdev'],
    },
    planPhases: pendingPhases,
    description: '先出互动剧本与资产清单，落盘后自动完成角色定妆',
  };

  const resolved = DirectorIntentResolver.resolve({
    args: llmNullPaddedApprove,
    projectId: '',
    specs,
    pendingProposal,
  });

  assert.ok(resolved);
  assert.equal(resolved.action, 'approve');
  assert.deepEqual(resolved.planScope, pendingProposal.planScope);
  assert.deepEqual(resolved.planPhases, pendingPhases);
});

test('consumeStreamAndResolveIntent throws AbortError instead of fabricating fallback reply when aborted mid-stream', async () => {
  const ac = new AbortController();
  const fakeAgent = {
    async stream() {
      ac.abort();
      return {
        fullStream: (async function* () {
          // 模拟 Mastra 在 abortSignal 中止时静默结束 fullStream 而不抛错
        })(),
        toolCalls: Promise.resolve([]),
      };
    },
  } as any;

  await assert.rejects(
    () =>
      consumeStreamAndResolveIntent({
        projectId: 'proj_abort_test',
        sessionId: 'director',
        agent: fakeAgent,
        workingMessages: [{ role: 'user', content: '同意' }],
        tools: { control_plan: {} },
        isSystemTrigger: false,
        abortSignal: ac.signal,
        resolveTurnIntent: () => {
          throw new Error('should not resolve on abort');
        },
        repairInvalidIntentCall: async () => null,
        pendingNote: '原方案卡片仍在待审',
      }),
    (err: any) => err?.name === 'AbortError'
  );
});

test('targetEntityKinds filters lookdev deterministically and skips redundant hidden refine checkpoint', () => {
  const projectId = `test_entity_kinds_${Date.now()}`;
  const store = ProjectStore.getInstance();
  try {
    store.getProject(projectId);
    // 空项目：带 targetEntityKinds=['character'] 规划到 film.lookdev 时，直接停在 film.lookdev，无需额外检查点
    const compiled = compileFixedPipelineIntent({
      projectId,
      endNode: 'film.lookdev',
      userPrompt: '中式民间恐怖互动影游',
      scope: { targetEntityKinds: ['character'] },
    });
    assert.ok(compiled);
    assert.equal(compiled.triggersHiddenRefine, false);
    assert.equal(compiled.effectiveStopNode, 'film.lookdev');
    assert.deepEqual(compiled.planScope.targetEntityKinds, ['character']);

    // 清单落盘前若同时带了 targetEntities（如「主角」），必须触发隐藏检查点等清单出炉后再落成真名，绝不绕过
    const compiledWithEntityRef = compileFixedPipelineIntent({
      projectId,
      endNode: 'film.lookdev',
      userPrompt: '中式民间恐怖互动影游',
      scope: { targetEntityKinds: ['character'], targetEntities: ['主角'] },
    });
    assert.ok(compiledWithEntityRef);
    assert.equal(compiledWithEntityRef.triggersHiddenRefine, true);
    assert.equal(compiledWithEntityRef.effectiveStopNode, 'film.asset_manifest');
    assert.deepEqual(compiledWithEntityRef.planScope.followUps, ['film.lookdev']);

    // 清单落盘后：getPendingLookdevEntities 仅返回角色，不混入场景与道具
    store.setArtifact(projectId, 'lookdev_entities', {
      characters: [
        { characterId: 'char_a', name: '阴阳先生', identity: '外乡阴阳先生/主角', importance: 'primary' },
        { characterId: 'char_b', name: '喜婆', identity: '纸马村喜婆/冥婚主持者', importance: 'primary' },
      ],
      locations: [{ locationId: 'loc_a', name: '纸马村' }],
      items: [{ itemId: 'item_a', name: '油灯' }],
    });
    const charsOnly = getPendingLookdevEntities({ projectId, targetEntityKinds: ['character'] });
    assert.deepEqual(
      charsOnly.map((e) => `${e.targetKind}:${e.targetId}`),
      ['character:char_a', 'character:char_b']
    );
  } finally {
    fs.rmSync(getProjectDir(projectId), { recursive: true, force: true });
  }
});

test('persistStreamOutcome does not leak previous lookdev/shot filters or overwrite endPhase backwards on post-plan summary', () => {
  const savedMessages: any[] = [
    {
      id: 'msg_plan_1',
      role: 'assistant',
      content: '定妆完成',
      planSteps: [
        { stepIndex: 0, taskId: 't_1', tool: 'film.lookdev', title: '定妆', status: 'completed', phaseId: 'phase_lookdev' },
      ],
      metadata: {
        masterPlan: true,
        planScope: {
          endTool: 'film.lookdev',
          endPhase: 'lookdev',
          targetEntities: ['陈砚'],
          targetShotIds: ['c1-02'],
        },
        planPhases: buildPlanPhasesPreview('film.asset_manifest', 'lookdev'),
      },
    },
  ];
  const parsed: any = {
    cleanText: '定妆已全部落盘，下一步方案已生成。',
    intent: {
      action: 'propose',
      title: '分幕分镜推进',
      operations: [{ tool: 'film.shooting_script', title: '分幕摄制台本', params: { clipId: 'c1' } }],
      planScope: { endTool: 'film.shot_video', endPhase: 'storyboard' },
      planPhases: buildPlanPhasesPreview('film.shooting_script', 'storyboard'),
    },
  };
  persistStreamOutcome(
    parsed,
    { targetMessageId: 'msg_plan_1', focusTagFields: {}, pendingProposalId: null },
    {
      getMessages: () => savedMessages,
      updateMessage: (id, patch) => {
        const idx = savedMessages.findIndex((m) => m.id === id);
        if (idx >= 0) savedMessages[idx] = { ...savedMessages[idx], ...patch };
      },
      appendMessage: (rec) => {
        const item = { id: 'msg_new', createdAt: new Date().toISOString(), ...rec };
        savedMessages.push(item);
        return item as any;
      },
    }
  );
  const nextScope = savedMessages[0].proposal.planScope;
  assert.equal(nextScope.endPhase, 'storyboard');
  assert.equal(nextScope.targetEntities, undefined);
  assert.equal(nextScope.targetShotIds, undefined);
});
