import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { ProjectStore } from '../src/project-store/ProjectStore.js';
import { AgentSessionStore } from '../src/director/session/session-store.js';
import { DirectorAgent } from '../src/director/director.js';
import { extractClipIdFromFocus } from '../src/director/turn/route.js';

const TEST_PROJECT_ID = `test_router_session_${Date.now()}`;

function cleanupTestProject() {
  const dir = ProjectStore.getInstance().getProjectDir(TEST_PROJECT_ID);
  fs.rmSync(dir, { recursive: true, force: true });
}

test('AgentSessionStore 单轨时间线：所有轮次进同一条流，不按领域标签分流', () => {
  cleanupTestProject();
  try {
    const store = new AgentSessionStore(TEST_PROJECT_ID, AgentSessionStore.UNIFIED_SESSION_ID);

    store.appendMessage({ role: 'user', content: '写一个赛博朋克剧本' });
    store.appendMessage({ role: 'assistant', content: '剧本提案已准备' });
    store.appendMessage({ role: 'user', content: '给主角艾琳出定妆照' });
    store.appendMessage({ role: 'user', content: '调整第1幕第1镜运镜', clipId: 'clip_1' });
    store.appendMessage({ role: 'user', content: '调整第2幕第1镜运镜', clipId: 'clip_2' });
    store.appendMessage({ role: 'assistant', content: '【里程碑】剧本已落盘' });

    const all = store.getMessages();
    assert.equal(all.length, 6);
    // 跨域对话共享同一条时间线：剧本、定妆、分镜的消息都在，且按写入顺序排列
    assert.deepEqual(
      all.map((m) => m.content),
      ['写一个赛博朋克剧本', '剧本提案已准备', '给主角艾琳出定妆照', '调整第1幕第1镜运镜', '调整第2幕第1镜运镜', '【里程碑】剧本已落盘'],
    );
    // 分幕标记仍然保留，供上下文按幕裁剪
    assert.equal(all.filter((m) => m.clipId === 'clip_1').length, 1);
    assert.equal(all.filter((m) => m.clipId === 'clip_2').length, 1);
    assert.equal(store.getRecentGlobalMessages(2).length, 2);
  } finally {
    cleanupTestProject();
  }
});

test('extractClipIdFromFocus resolves clipId from structured focus (sole execution-relevant route signal)', () => {
  assert.equal(
    extractClipIdFromFocus({
      location: '分镜画布',
      target: { kind: 'shot', id: 'clip_2-01', label: '镜01' },
    }),
    'clip_2',
  );
  assert.equal(
    extractClipIdFromFocus({ location: '视觉工坊', meta: { clipId: 'clip_9' } }),
    'clip_9',
  );
  assert.equal(
    extractClipIdFromFocus({ location: '定妆工坊', target: { kind: 'character', id: 'char_1', label: '艾琳' } }),
    undefined,
  );
  assert.equal(extractClipIdFromFocus(undefined), undefined);
});

import { LLMProvider } from '../src/llm/provider.js';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';

test('DirectorAgent binds unified session and clipId cleanly', () => {
  cleanupTestProject();
  try {
    const director = new DirectorAgent({
      projectId: TEST_PROJECT_ID,
      clipId: 'clip_2',
    });
    assert.equal(director.sessionId, AgentSessionStore.UNIFIED_SESSION_ID);
    assert.equal(director.clipId, 'clip_2');
  } finally {
    cleanupTestProject();
  }
});

test('DirectorAgent 不会因单 agent 多轮上下文而误报待审方案冲突', async () => {
  cleanupTestProject();
  try {
    const store = new AgentSessionStore(TEST_PROJECT_ID, AgentSessionStore.UNIFIED_SESSION_ID);
    store.appendMessage({
      role: 'assistant',
      content: '已为您生成角色定妆提案',
      proposalResolved: false,
      proposal: {
        action: 'propose',
        title: '角色定妆',
        tool: 'film.asset_manifest',
        params: { projectId: TEST_PROJECT_ID },
      },
    });

    LLMProvider.setMockModel(new MockLanguageModelV1({
      doStream: async () => {
        const args = JSON.stringify({
          action: 'propose',
          title: '调整剧本',
          description: '更新剧本设定',
          operations: [{
            tool: 'planner.screenplay_writer',
            title: '调整剧本',
            params: { userPrompt: '把主角改成侦探' },
          }],
          reply: '已生成调整剧本的新方案卡片。',
        });
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'tool-call', toolCallType: 'function', toolCallId: 'c1', toolName: 'emit_director_intent', args },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 1, completionTokens: 1 } },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    }));

    const director = new DirectorAgent({ projectId: TEST_PROJECT_ID });
    const res = await director.stream({
      message: '把剧本主角改成侦探',
    });
    assert.equal((res.intent as any)?.action, 'propose');
    assert.equal((res.intent as any)?.operations?.[0]?.tool, 'planner.screenplay_writer');
    assert.doesNotMatch(res.cleanText, /待审方案已变化/);
  } finally {
    LLMProvider.reset();
    cleanupTestProject();
  }
});
