/**
 * tools/film-production/entity-spec-tool/workflow.ts
 * 单实体视觉规格精细推演工作流 (Single Entity Spec Workflow SSOT)
 */

import { Workflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { EntitySpecInputSchema, entitySpecStep } from './steps/01-spec/index.js';
import { EntitySpecModifierInputSchema, entitySpecModifierStep } from './modifier/index.js';

export function createEntitySpecWorkflow() {
  return new Workflow({
    id: 'entity-spec-workflow',
    inputSchema: EntitySpecInputSchema,
    outputSchema: z.any()
  })
    .then(entitySpecStep)
    .commit();
}

export function createEntitySpecModifierWorkflow() {
  return new Workflow({
    id: 'entity-spec-modifier-workflow',
    inputSchema: EntitySpecModifierInputSchema,
    outputSchema: z.any()
  })
    .then(entitySpecModifierStep)
    .commit();
}
