/**
 * tools/film-production/shot-video-tool/workflow.ts
 */

import { Workflow } from '@mastra/core/workflows';
import { z } from 'zod';
import {
  shotVideoStep,
  ShotVideoStepInputSchema,
} from './steps/01-render/index.js';

export function createShotVideoWorkflow() {
  return new Workflow({
    id: 'shot-video-workflow',
    inputSchema: ShotVideoStepInputSchema,
    outputSchema: z.any()
  })
    .then(shotVideoStep as any)
    .commit();
}
