/**
 * tools/film-production/shot-motion-prompt-tool/modifier/workflow.ts
 */

import { Workflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { ShotMotionPromptModifierInputSchema, shotMotionPromptModifierStep } from './index.js';

export function createShotMotionPromptModifierWorkflow() {
  return new Workflow({
    id: 'shot-motion-prompt-modifier-workflow',
    inputSchema: ShotMotionPromptModifierInputSchema,
    outputSchema: z.any()
  })
    .then(shotMotionPromptModifierStep)
    .commit();
}
