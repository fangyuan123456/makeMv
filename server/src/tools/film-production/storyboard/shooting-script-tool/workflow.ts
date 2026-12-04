/**
 * tools/film-production/shooting-script-tool/workflow.ts
 * 导演摄制台本工作流 (Shooting Script Workflow SSOT)
 */

import { Workflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { ShootingScriptInputSchema } from './steps/01-shooting-script/schema.js';
import { shootingScriptStep } from './steps/01-shooting-script/step.js';
import {
  ShootingScriptModifierInputSchema,
  shootingScriptModifierStep,
} from './modifier/index.js';

export function createShootingScriptWorkflow() {
  return new Workflow({
    id: 'shooting-script-workflow',
    inputSchema: ShootingScriptInputSchema,
    outputSchema: z.any()
  })
    .then(shootingScriptStep)
    .commit();
}

export function createShootingScriptModifierWorkflow() {
  return new Workflow({
    id: 'shooting-script-modifier-workflow',
    inputSchema: ShootingScriptModifierInputSchema,
    outputSchema: z.any()
  })
    .then(shootingScriptModifierStep)
    .commit();
}
