import test from 'node:test';
import assert from 'node:assert/strict';
import { plannerCapabilities } from '../src/director/domains/planner.js';
import { lookdevCapabilities } from '../src/director/domains/lookdev.js';
import { storyboardCapabilities } from '../src/director/domains/storyboard.js';
import { gameAssemblyCapabilities } from '../src/director/domains/game-assembly.js';
import { collectCapabilityRegistrationIssues } from '../src/director/turn/tools.js';
import {
  findStageByTool,
  isKnownStopTool,
  PIPELINE_FINAL_STOP,
} from '../src/director/plan/pipeline-catalog.js';
import type { SubmittableToolSpec } from '../src/director/types.js';

function allCapabilities(): SubmittableToolSpec[] {
  return [
    ...plannerCapabilities(),
    ...lookdevCapabilities(),
    ...storyboardCapabilities('S1'),
    ...gameAssemblyCapabilities(),
  ];
}

test('每道挂载给模型的工序都能在 pipeline-catalog 查到阶段归属', () => {
  const specs = allCapabilities();
  assert.ok(specs.length > 0);
  for (const spec of specs) {
    assert.notEqual(
      findStageByTool(spec.toolName).endPhase,
      undefined,
      `工序 ${spec.toolName} 无阶段归属`
    );
  }
});

test('挂载给模型的每道工序都是合法停点', () => {
  assert.deepEqual(collectCapabilityRegistrationIssues(allCapabilities()), []);
});

test('数据层重编译同步归属 game 阶段，且可作为停点', () => {
  assert.equal(findStageByTool('game.compile_story').endPhase, 'game');
  assert.equal(isKnownStopTool('game.compile_story'), true);
});

test('流水线终点工序是末阶段登记的最后一道可停工序', () => {
  assert.equal(isKnownStopTool(PIPELINE_FINAL_STOP), true);
  assert.equal(findStageByTool(PIPELINE_FINAL_STOP).endPhase, 'game');
});
