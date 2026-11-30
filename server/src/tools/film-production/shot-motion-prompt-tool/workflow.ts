/**
 * tools/film-production/shot-motion-prompt-tool/workflow.ts
 */

import { Workflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { ShotMotionPromptInputSchema, shotMotionPromptStep } from './steps/01-motion-prompt/index.js';

export function createShotMotionPromptWorkflow() {
  return new Workflow({
    id: 'shot-motion-prompt-workflow',
    inputSchema: ShotMotionPromptInputSchema,
    outputSchema: z.any()
  })
    .then(shotMotionPromptStep)
    .commit();
}
