import { Workflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { createLookdevRenderStep, type RenderLookdevTarget } from './steps/01-render/step.js';
import { LookdevStepInputSchema } from './steps/01-render/schema.js';

export function createLookdevWorkflow(renderTarget: RenderLookdevTarget) {
  return new Workflow({
    id: 'lookdev-workflow',
    inputSchema: LookdevStepInputSchema,
    outputSchema: z.any()
  }).then(createLookdevRenderStep(renderTarget) as any).commit();
}
