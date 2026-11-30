/**
 * tools/game-assembly/workflow.ts
 * 互动影游打包总装工作流 (Game Assembly Workflow SSOT)
 */

import { Workflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { techPlanStep } from './steps/01-tech-plan/index.js';
import { codegenStep } from './steps/02-codegen/index.js';

export function createGameAssemblyWorkflow() {
  return new Workflow({
    id: 'game-assembly-workflow',
    inputSchema: z.any(),
    outputSchema: z.any()
  })
    .then(techPlanStep as any)
    .then(codegenStep as any)
    .commit();
}
