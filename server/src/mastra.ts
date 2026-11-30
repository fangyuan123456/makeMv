/**
 * mastra.ts
 * Mastra 1.86.0 官方微内核总装出口 (Canonical Mastra SSOT)
 *
 * 注册全系统唯一 AI 总导演（DirectorAgent）与标准 Mastra Workflows。
 */

import { Mastra } from '@mastra/core';
import { DirectorAgent } from './director/director.js';
import { createScreenplayWorkflow } from './tools/planner/screenplay-tool/workflow.js';
import { createAssetManifestWorkflow } from './tools/film-production/asset-manifest-tool/workflow.js';
import { createEntitySpecWorkflow } from './tools/film-production/entity-spec-tool/workflow.js';
import { createShootingScriptWorkflow } from './tools/film-production/shooting-script-tool/workflow.js';
import { createShotMotionPromptWorkflow } from './tools/film-production/shot-motion-prompt-tool/workflow.js';
import { createShotVideoWorkflow } from './tools/film-production/shot-video-tool/workflow.js';
import { createScriptToPrdWorkflow } from './tools/game-assembly/prd-tool/workflow.js';
import { createGameAssemblyWorkflow } from './tools/game-assembly/assembly-tool/workflow.js';
import { createCompileStoryWorkflow } from './tools/game-assembly/compile-story-tool/workflow.js';

export const mastra = new Mastra({
  agents: {
    director: DirectorAgent.createMastraAgent(),
  },
  workflows: {
    screenplay: createScreenplayWorkflow(),
    assetManifest: createAssetManifestWorkflow(),
    entitySpec: createEntitySpecWorkflow(),
    shootingScript: createShootingScriptWorkflow(),
    shotMotionPrompt: createShotMotionPromptWorkflow(),
    shotVideo: createShotVideoWorkflow(),
    scriptToPrd: createScriptToPrdWorkflow(),
    gameAssembly: createGameAssemblyWorkflow(),
    compileStory: createCompileStoryWorkflow(),
  },
});
