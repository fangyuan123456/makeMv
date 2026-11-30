import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { ProjectStore } from '../src/project-store/ProjectStore.js';
import { AgentSessionStore } from '../src/director/session-store.js';
import { DirectorAgent } from '../src/director/director.js';

const TEST_PROJECT_ID = `test_router_session_${Date.now()}`;

function cleanupTestProject() {
  const dir = ProjectStore.getInstance().getProjectDir(TEST_PROJECT_ID);
  fs.rmSync(dir, { recursive: true, force: true });
}

test('AgentSessionStore supports unified director timeline and route-based projection', () => {
  cleanupTestProject();
  try {
    const store = new AgentSessionStore(TEST_PROJECT_ID, AgentSessionStore.UNIFIED_SESSION_ID);

    store.appendMessage({
      role: 'user',
      content: '写一个赛博朋克剧本',
      routedAgent: 'planner',
      executionMode: 'manual',
    });
    store.appendMessage({
      role: 'assistant',
      content: '剧本提案已准备',
      routedAgent: 'planner',
      executionMode: 'manual',
    });
    store.appendMessage({
      role: 'user',
      content: '给主角艾琳出定妆照',
      routedAgent: 'lookdev',
      executionMode: 'manual',
    });
    store.appendMessage({
      role: 'user',
      content: '调整第1幕第1镜运镜',
      routedAgent: 'storyboard',
      clipId: 'clip_1',
      executionMode: 'manual',
    });
    store.appendMessage({
      role: 'user',
      content: '调整第2幕第1镜运镜',
      routedAgent: 'storyboard',
      clipId: 'clip_2',
      executionMode: 'manual',
    });
    store.appendMessage({
      role: 'assistant',
      content: '【总控里程碑】剧本已落盘',
      routedAgent: 'router',
      executionMode: 'auto',
    });

    assert.equal(store.getMessages().length, 6);
    assert.equal(store.getMessagesByRoute({ routedAgent: 'planner' }).length, 2);
    assert.equal(store.getMessagesByRoute({ routedAgent: 'planner', includeRouter: true }).length, 3);
    assert.equal(store.getMessagesByRoute({ routedAgent: 'lookdev' }).length, 1);
    assert.equal(store.getMessagesByRoute({ routedAgent: 'storyboard', clipId: 'clip_1' }).length, 1);
    assert.equal(store.getMessagesByRoute({ routedAgent: 'storyboard', clipId: 'clip_2' }).length, 1);
    assert.equal(store.getRecentGlobalMessages(2).length, 2);
  } finally {
    cleanupTestProject();
  }
});

test('DirectorAgent.classifyRoute classifies domain and focus clipId deterministically from structured context', () => {
  const lookdevRoute = DirectorAgent.classifyRoute({
    activeTab: 'visual',
    focus: {
      location: '视觉定妆工坊',
      target: { kind: 'character', id: 'char_1', label: '艾琳' },
    },
  });
  assert.equal(lookdevRoute.targetAgent, 'lookdev');

  const sbRoute = DirectorAgent.classifyRoute({
    text: '眼神再凶一点',
    activeTab: 'visual',
    focus: {
      location: '分镜画布',
      target: { kind: 'shot', id: 'clip_2-01', label: '镜01' },
    },
  });
  assert.equal(sbRoute.targetAgent, 'storyboard');
  assert.equal(sbRoute.clipId, 'clip_2');

  const gameRoute = DirectorAgent.classifyRoute({
    activeTab: 'game',
  });
  assert.equal(gameRoute.targetAgent, 'game');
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

test('DirectorAgent does not misfire pending-proposal conflict across routedAgent switches', async () => {
  cleanupTestProject();
  try {
    const store = new AgentSessionStore(TEST_PROJECT_ID, AgentSessionStore.UNIFIED_SESSION_ID);
    store.appendMessage({
      role: 'assistant',
      content: '已为您生成角色定妆提案',
      routedAgent: 'lookdev',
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
      routedAgent: 'planner',
    });
    assert.equal((res.intent as any)?.action, 'propose');
    assert.equal((res.intent as any)?.operations?.[0]?.tool, 'planner.screenplay_writer');
    assert.doesNotMatch(res.cleanText, /待审方案已变化/);
  } finally {
    LLMProvider.reset();
    cleanupTestProject();
  }
});
