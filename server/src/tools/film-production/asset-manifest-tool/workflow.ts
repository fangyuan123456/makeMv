/**
 * tools/film-production/asset-manifest-tool/workflow.ts
 * 全剧资产清单工作流 (Asset Manifest Workflow SSOT)
 */

import { Workflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { AssetManifestInputSchema, assetManifestStep } from './steps/01-manifest/index.js';
import { AssetManifestModifierInputSchema, assetManifestModifierStep } from './modifier/index.js';

export function createAssetManifestWorkflow() {
  return new Workflow({
    id: 'asset-manifest-workflow',
    inputSchema: AssetManifestInputSchema,
    outputSchema: z.any()
  })
    .then(assetManifestStep)
    .commit();
}

export function createAssetManifestModifierWorkflow() {
  return new Workflow({
    id: 'asset-manifest-modifier-workflow',
    inputSchema: AssetManifestModifierInputSchema,
    outputSchema: z.any()
  })
    .then(assetManifestModifierStep)
    .commit();
}
