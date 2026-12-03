/**
 * tools/film-production/shot-motion-prompt-tool/modifier/step.ts
 * 单镜视频动态定向微调 Step
 */

import { createStep } from '@mastra/core/workflows';
import { Agent } from '@mastra/core/agent';
import { LLMProvider } from '../../../../llm/index.js';
import { ProjectStore } from '../../../../project-store/ProjectStore.js';
import { generateStructured } from '../../../../utils/llm-diagnostics.js';
import { normalizeAtMentionsToBraces } from '../../../../utils/entity-mention.js';
import {
  ShotMotionPromptOutputSchema,
  ShotMotionPlanSchema,
  ShotMotionContinuityPlanSchema,
  assembleShotVideoPrompt,
  type ShotMotionPlan,
} from '../steps/01-motion-prompt/schema.js';
import {
  ShotMotionPromptModifierInputSchema,
  type ShotMotionPromptModifierInput,
} from './schema.js';
import { buildShotMotionModifierPrompt } from './prompt.js';

export const shotMotionPromptModifierStep = createStep({
  id: 'shot-motion-prompt-modifier-step',
  description: '单镜视频时序动作与全员微动态定向微调 (Motion Modifier)',
  inputSchema: ShotMotionPromptModifierInputSchema,
  outputSchema: ShotMotionPromptOutputSchema,
  execute: async (context: any) => {
    const ctx = (context as any) || {};
    const input = (ctx.inputData || ctx || {}) as ShotMotionPromptModifierInput;
    const store = ProjectStore.getInstance();
    const abortSignal = (input as any)?.abortSignal || (input as any)?._context?.abortSignal;

    const filmSpec = store.getArtifact<any>(input.projectId, 'film_spec') || { clips: [] };
    const currentClip = (filmSpec.clips || []).find((c: any) => c.clipId === input.clipId);
    if (!currentClip) throw new Error(`未找到分幕 [${input.clipId}]`);

    const shotList: any[] = currentClip.shots || [];
    const shotIdx = shotList.findIndex((s: any) => s.shotId === input.shotId);
    const currentShot = shotIdx >= 0 ? shotList[shotIdx] : undefined;
    if (!currentShot) throw new Error(`未找到镜头 [${input.shotId}]`);
    const prevShot = shotIdx > 0 ? shotList[shotIdx - 1] : undefined;
    const isSameSceneAsPrev = Boolean(
      prevShot &&
        (!currentShot.locationId || !prevShot.locationId || currentShot.locationId === prevShot.locationId)
    );
    const hasContinuityRef = Boolean(isSameSceneAsPrev && currentShot.continuityMode !== 'detached');

    // 若创作者直接指定了 customVideoPrompt，统一规约 @实体名 -> {实体名} 后落盘
    if (input.customVideoPrompt && input.customVideoPrompt.trim()) {
      const lookdevEntities = store.getArtifact<any>(input.projectId, 'lookdev_entities');
      currentShot.videoPrompt = normalizeAtMentionsToBraces(input.customVideoPrompt.trim(), lookdevEntities);
      store.setArtifact(input.projectId, 'film_spec', filmSpec);
      return {
        projectId: input.projectId,
        clipId: input.clipId,
        shotId: input.shotId,
        videoPrompt: currentShot.videoPrompt,
        motionDirective: currentShot.motionDirective,
        dynamicDirective: currentShot.dynamicDirective,
        focusDirective: currentShot.focusDirective,
      };
    }

    const lookdevEntities = store.getArtifact<any>(input.projectId, 'lookdev_entities') || {};
    const allLocations = Array.isArray(lookdevEntities.locations) ? lookdevEntities.locations : [];
    const locNameOrId = currentShot.locationId || currentShot.location || currentClip.location || '';
    const matchedLocation = allLocations.find(
      (l: any) =>
        (currentShot.locationId && (l.locationId === currentShot.locationId || l.id === currentShot.locationId)) ||
        (locNameOrId && (l.name === locNameOrId || l.locationId === locNameOrId || l.id === locNameOrId))
    );
    const locationSpatialLayout = String(matchedLocation?.spatialLayout || '').trim() || undefined;

    const promptText = buildShotMotionModifierPrompt({
      shot: {
        shotId: currentShot.shotId,
        title: currentShot.title || `镜头 ${currentShot.shotId}`,
        videoPrompt: currentShot.videoPrompt,
      },
      instruction: input.instruction,
      locationSpatialLayout: hasContinuityRef ? undefined : locationSpatialLayout,
      hasContinuityRef,
    });

    const agent = new Agent({
      id: 'shot-motion-prompt-modifier',
      name: 'shot-motion-prompt-modifier',
      instructions: '你是一名顶级电影导演兼摄影指导，擅长对 H3 Ref2V 段落多机位方案执行精准定向微调，严格服从景别物理边界与接戏留空规则。',
      model: LLMProvider.getModel(),
    });

    const result = (await generateStructured({
      agent,
      schema: hasContinuityRef ? ShotMotionContinuityPlanSchema : ShotMotionPlanSchema,
      prompt: promptText,
      stage: 'film-tool',
      step: 'shot-motion-prompt-modify',
      label: `视频动态微调·${input.shotId}`,
      abortSignal,
    })) as Partial<ShotMotionPlan>;

    const assembledPrompt = assembleShotVideoPrompt(result);
    currentShot.videoPrompt = assembledPrompt || currentShot.videoPrompt;
    if (result.motionDirective) currentShot.motionDirective = result.motionDirective;
    if (result.dynamicDirective) currentShot.dynamicDirective = result.dynamicDirective;
    if (result.focusDirective) currentShot.focusDirective = result.focusDirective;

    store.setArtifact(input.projectId, 'film_spec', filmSpec);

    return {
      projectId: input.projectId,
      clipId: input.clipId,
      shotId: input.shotId,
      videoPrompt: currentShot.videoPrompt,
      motionDirective: currentShot.motionDirective,
      dynamicDirective: currentShot.dynamicDirective,
      focusDirective: currentShot.focusDirective,
    };
  },
});
