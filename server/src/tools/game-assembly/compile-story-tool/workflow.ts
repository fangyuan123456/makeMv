/**
 * tools/game-assembly/compile-story-tool/workflow.ts
 */

import { Workflow } from '@mastra/core/workflows';
import { z } from 'zod';
import {
  CompileStoryInputSchema,
  compileStoryStep,
} from './steps/01-compile-story/index.js';

export function createCompileStoryWorkflow() {
  return new Workflow({
    id: 'game-compile-story-workflow',
    inputSchema: CompileStoryInputSchema,
    outputSchema: z.any()
  })
    .then(compileStoryStep)
    .commit();
}
