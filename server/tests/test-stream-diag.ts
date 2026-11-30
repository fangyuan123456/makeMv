import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DirectorAgent } from '../src/director/director.js';

test('DirectorAgent stream capability verification', async () => {
  const agent = new DirectorAgent({
    projectId: 'test_engine_proj_001',
    clipId: 'c1',
  });
  assert.equal(agent.clipId, 'c1');
  assert.ok(typeof (agent as any).assembleSystemPrompt === 'function');
});
