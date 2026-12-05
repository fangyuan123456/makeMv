/**
 * tools/film-production/shot-motion-prompt-tool/modifier/step.ts
 * 单镜视频动态定向微调 Step
 */

import { createStep } from '@mastra/core/workflows';
import { Agent } from '@mastra/core/agent';
import { LLMProvider } from '../../../../../llm/index.js';
import { ProjectStore } from '../../../../../project-store/ProjectStore.js';
import { generateStructured } from '../../../../../utils/llm-diagnostics.js';
import { normalizeAtMentionsToBraces } from '../../../../../utils/entity-mention.js';
import {
  ShotMotionPromptOutputSchema,
  ShotMotionPlanSchema,
  assembleShotVideoPrompt,
  mergeSpatialState,
  formatSpatialStateToText,
  type ShotMotionPlan,
} from '../steps/01-motion-prompt/schema.js';
import {
  ShotMotionPromptModifierInputSchema,
  type ShotMotionPromptModifierInput,
} from './schema.js';
import { buildShotMotionSystemPrompt } from '../steps/01-motion-prompt/prompt.js';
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
    const rawLayout = matchedLocation?.spatialLayout;
    const locationSpatialLayout = Array.isArray(rawLayout)
      ? rawLayout
          .slice(0, 4)
          .map((item: any, idx: number) => `${['[0] 前方', '[1] 右侧', '[2] 后方', '[3] 左侧'][idx]}：${String(item || '').trim()}`)
          .join('；')
      : String(rawLayout || '').trim() || undefined;

    const promptText = buildShotMotionModifierPrompt({
      shot: {
        shotId: currentShot.shotId,
        title: currentShot.title || `镜头 ${currentShot.shotId}`,
        videoPrompt: currentShot.videoPrompt,
      },
      instruction: input.instruction,
      locationSpatialLayout,
    });

    const agent = new Agent({
      id: 'shot-motion-prompt-modifier',
      name: 'shot-motion-prompt-modifier',
      instructions: buildShotMotionSystemPrompt(),
      model: LLMProvider.getModel(),
    });

    const result = (await generateStructured({
      agent,
      schema: ShotMotionPlanSchema,
      prompt: promptText,
      stage: 'film-tool',
      step: 'shot-motion-prompt-modify',
      label: `视频动态微调·${input.shotId}`,
      abortSignal,
    })) as Partial<ShotMotionPlan>;

    const locName = (currentShot.location || currentClip.location || '').trim();
    const openingSpatialState = mergeSpatialState(undefined, result.initialBlocking, {
      location: locName,
      lighting: result.lighting,
    });
    const endingSpatialState = mergeSpatialState(openingSpatialState, result.endingUpdates);
    const assembledPrompt = assembleShotVideoPrompt({
      ...result,
      spatialState: openingSpatialState.entries.length > 0 ? openingSpatialState : undefined,
      location: locName,
    });
    currentShot.videoPrompt = assembledPrompt || currentShot.videoPrompt;
    if (endingSpatialState.entries.length > 0) {
      currentShot.endingSpatialState = endingSpatialState;
      currentShot.endingState = formatSpatialStateToText(endingSpatialState);
    }
    const shotsSumSec = Array.isArray(result.shots)
      ? result.shots.reduce((sum, g) => sum + (Number.isFinite(g?.durationSec) ? g.durationSec : 0), 0)
      : 0;
    const rawDuration = shotsSumSec > 0 ? shotsSumSec : result.durationSec;
    if (typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0) {
      const clampedDuration = Math.max(4, Math.min(15, Math.round(rawDuration)));
      currentShot.durationSec = clampedDuration;
      currentShot.estimatedSeconds = clampedDuration;
    }

    store.setArtifact(input.projectId, 'film_spec', filmSpec);

    return {
      projectId: input.projectId,
      clipId: input.clipId,
      shotId: input.shotId,
      durationSec: currentShot.durationSec,
      videoPrompt: currentShot.videoPrompt,
      motionDirective: currentShot.motionDirective,
      dynamicDirective: currentShot.dynamicDirective,
      focusDirective: currentShot.focusDirective,
    };
  },
});
