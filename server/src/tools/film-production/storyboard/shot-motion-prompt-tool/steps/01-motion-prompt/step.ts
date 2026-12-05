/**
 * tools/film-production/shot-motion-prompt-tool/steps/01-motion-prompt/step.ts
 * 单镜视频动态与运镜提示词推演工序 (Shot Motion Prompt Step)
 */

import { createStep } from '@mastra/core/workflows';
import { Agent } from '@mastra/core/agent';
import { LLMProvider } from '../../../../../../llm/index.js';
import { ProjectStore } from '../../../../../../project-store/ProjectStore.js';
import { resolveProjectStorySource } from '../../../../../../project-store/story-source.js';
import { generateStructured } from '../../../../../../utils/llm-diagnostics.js';
import { getProjectStorySections } from '../../../../../../project-store/story-sections.js';
import {
  ShotMotionPromptInputSchema,
  ShotMotionPromptOutputSchema,
  ShotMotionPlanSchema,
  ShotMotionNextPlanSchema,
  UpstreamEndingStateSchema,
  assembleShotVideoPrompt,
  extractLastCameraBeat,
  mergeSpatialState,
  formatSpatialStateToText,
  type ShotMotionPromptInput,
  type ShotMotionPlan,
  type SpatialState,
  type SpatialEntry,
} from './schema.js';
import {
  buildShotMotionPromptPrompt,
  buildShotMotionSystemPrompt,
  buildUpstreamEndingStatePrompt,
} from './prompt.js';

export const shotMotionPromptStep = createStep({
  id: 'shot-motion-prompt-step',
  description: '基于段落剧情与时空站位，推演适配 H3 Ref2V 的段落多机位视频提示词',
  inputSchema: ShotMotionPromptInputSchema,
  outputSchema: ShotMotionPromptOutputSchema,
  execute: async (context: any) => {
    const ctx = (context as any) || {};
    const input = (ctx.inputData || ctx || {}) as ShotMotionPromptInput;
    const store = ProjectStore.getInstance();
    const abortSignal = (input as any)?.abortSignal || (input as any)?._context?.abortSignal;

    const filmSpec = store.getArtifact<any>(input.projectId, 'film_spec') || { clips: [] };
    const currentClip = (filmSpec.clips || []).find((c: any) => c.clipId === input.clipId);
    if (!currentClip) {
      throw new Error(`[ShotMotionPromptTool] 未在项目 [${input.projectId}] 中找到分幕 [${input.clipId}]`);
    }

    const shotList: any[] = currentClip.shots || [];
    const shotIdx = shotList.findIndex((s: any) => s.shotId === input.shotId);
    if (shotIdx < 0) {
      throw new Error(`[ShotMotionPromptTool] 未在分幕 [${input.clipId}] 中找到镜头 [${input.shotId}]`);
    }
    const currentShot = shotList[shotIdx];

    const prd = resolveProjectStorySource(input.projectId) || {};
    const storyOverview = input.storyOverview || prd?.oneSentenceSummary || prd?.logline || prd?.premise || prd?.title || '';

    const lookdevEntities = store.getArtifact<any>(input.projectId, 'lookdev_entities') || {};
    const allCharacters = Array.isArray(lookdevEntities.characters) && lookdevEntities.characters.length > 0
      ? lookdevEntities.characters
      : store.getArtifact<any[]>(input.projectId, 'characters') || [];
    const shotCharIds = currentShot.characters || [];
    const characters = shotCharIds.length > 0
      ? allCharacters.filter((c: any) => shotCharIds.includes(c.id || c.characterId || c.name))
      : allCharacters;

    const allItems = Array.isArray(lookdevEntities.items) ? lookdevEntities.items : [];
    const shotItemIds = currentShot.items || [];
    const items = shotItemIds.length > 0
      ? allItems.filter((it: any) => shotItemIds.includes(it.id || it.itemId || it.name))
      : [];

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

    const envLock = currentClip.shootingScript?.environmentLock;
    const formatEnvDirective = (d: any) => (typeof d === 'string' ? d : d?.instruction || d?.label || '');
    const environmentLockSummary = envLock
      ? [
          envLock.timeOfDay ? `时段：${envLock.timeOfDay}` : '',
          formatEnvDirective(envLock.weatherDirective) ? `天气：${formatEnvDirective(envLock.weatherDirective)}` : '',
          formatEnvDirective(envLock.lightingDirective) ? `光影：${formatEnvDirective(envLock.lightingDirective)}` : '',
          formatEnvDirective(envLock.colorTone) ? `影调：${formatEnvDirective(envLock.colorTone)}` : '',
        ]
          .filter(Boolean)
          .join('；') || undefined
      : undefined;

    const storySections = getProjectStorySections(input.projectId);
    const sectionMeta = storySections[input.clipId];
    const clipTitle = sectionMeta?.title || currentClip.title || input.clipId;
    const rawNarrative = sectionMeta?.narrativeText || currentClip.screenplay || currentClip.summary || '';
    const sceneSubject = currentShot.sceneSubject || currentShot.description || '';
    // 仅当片段本身缺失核心事件描述时才回退分幕全文，避免把其他片段的台词带入当前片段
    const narrativeText = sceneSubject.trim() ? '' : rawNarrative;

    const prevShot = shotIdx > 0 ? shotList[shotIdx - 1] : undefined;
    const isSameSceneAsPrev = Boolean(
      prevShot &&
        (!currentShot.locationId ||
          !prevShot.locationId ||
          currentShot.locationId === prevShot.locationId)
    );

    const agent = new Agent({
      id: 'shot-motion-prompt-director',
      name: 'shot-motion-prompt-director',
      instructions: buildShotMotionSystemPrompt(),
      model: LLMProvider.getModel(),
    });

    const locName = (currentShot.location || currentClip.location || '').trim();

    // 同场景上游空间状态表与当前段物理隔离：优先复用 prevShot.endingSpatialState；
    // 若旧数据缺失 KV 表但有 videoPrompt，仅喂上游原文单独提炼 KV 状态表（绝不传入当前段剧情）
    let prevSpatialState: SpatialState | undefined =
      isSameSceneAsPrev && prevShot?.endingSpatialState?.entries?.length
        ? (prevShot.endingSpatialState as SpatialState)
        : undefined;

    if (isSameSceneAsPrev && prevShot && !prevSpatialState && prevShot.videoPrompt) {
      const upstreamPrompt = buildUpstreamEndingStatePrompt({
        shotId: prevShot.shotId,
        title: prevShot.title,
        location: prevShot.location || currentClip.location,
        sceneSubject: prevShot.sceneSubject || prevShot.description,
        videoPrompt: String(prevShot.videoPrompt).replace(/\n音频要求：[^\n]*$/m, '').trim(),
      });
      const extracted = (await generateStructured({
        agent,
        schema: UpstreamEndingStateSchema,
        prompt: upstreamPrompt,
        stage: 'film-tool',
        step: 'shot-motion-upstream-ending',
        label: `提炼前序空间状态·${prevShot.shotId}`,
        abortSignal,
      })) as { lighting?: string; entries?: SpatialEntry[] };
      if (Array.isArray(extracted?.entries) && extracted.entries.length > 0) {
        prevSpatialState = mergeSpatialState(undefined, extracted.entries, {
          location: prevShot.location || locName,
          lighting: extracted.lighting,
        });
        prevShot.endingSpatialState = prevSpatialState;
        prevShot.endingState = formatSpatialStateToText(prevSpatialState);
      }
    }

    const inheritedSpatialState =
      isSameSceneAsPrev && prevSpatialState && prevSpatialState.entries.length > 0
        ? { ...prevSpatialState, location: locName || prevSpatialState.location }
        : undefined;

    const promptText = buildShotMotionPromptPrompt({
      shot: {
        shotId: currentShot.shotId,
        title: currentShot.title || `片段 ${currentShot.shotId}`,
        shotType: currentShot.shotType || currentShot.sliceSummary || '',
        cinematicIntent: currentShot.cinematicIntent || '',
        location: locName,
        sceneSubject: currentShot.sceneSubject || currentShot.description || '',
        // 仅当调用方显式指定 input.durationSec 时锁死时长；否则交由导演按动作密度自主定 4~15s 紧凑时长
        durationSec: input.durationSec,
      },
      previousShot: prevShot
        ? {
            shotId: prevShot.shotId,
            title: prevShot.title || `片段 ${prevShot.shotId}`,
            sceneSubject: prevShot.sceneSubject || prevShot.description || '',
            endingState: prevShot.endingState,
            lastBeatSummary: extractLastCameraBeat(prevShot.videoPrompt),
            isSameScene: isSameSceneAsPrev,
          }
        : undefined,
      inheritedSpatialState,
      clipTitle,
      narrativeText,
      instruction: input.instruction,
      characters,
      items,
      storyOverview,
      locationSpatialLayout,
      environmentLockSummary,
    });

    const result = (await generateStructured({
      agent,
      schema: inheritedSpatialState ? ShotMotionNextPlanSchema : ShotMotionPlanSchema,
      prompt: promptText,
      stage: 'film-tool',
      step: 'shot-motion-prompt-generate',
      label: `视频动态推演·${input.shotId}`,
      abortSignal,
    })) as Partial<ShotMotionPlan>;

    // 计算本段开场与结束空间状态表（KV 确定性合并，彻底消除跨镜传话衰减）
    const openingSpatialState =
      inheritedSpatialState ||
      mergeSpatialState(undefined, result.initialBlocking, {
        location: locName,
        lighting: result.lighting,
      });
    const endingSpatialState = mergeSpatialState(openingSpatialState, result.endingUpdates);

    const assembledPrompt = assembleShotVideoPrompt({
      ...result,
      spatialState: openingSpatialState,
    });
    currentShot.videoPrompt = assembledPrompt || currentShot.videoPrompt || currentShot.sceneSubject;
    if (endingSpatialState.entries.length > 0) {
      currentShot.endingSpatialState = endingSpatialState;
      currentShot.endingState = formatSpatialStateToText(endingSpatialState);
    }

    // 以导演自主排定的机位总时长（或显式入参）回写 currentShot.durationSec，驱动下游按紧凑时长渲染
    const shotsSumSec = Array.isArray(result.shots)
      ? result.shots.reduce((sum, g) => sum + (Number.isFinite(g?.durationSec) ? g.durationSec : 0), 0)
      : 0;
    const rawDuration =
      typeof input.durationSec === 'number' && input.durationSec > 0
        ? input.durationSec
        : shotsSumSec > 0
          ? shotsSumSec
          : typeof result.durationSec === 'number' && result.durationSec > 0
            ? result.durationSec
            : undefined;
    if (rawDuration !== undefined) {
      const clampedDuration = Math.max(4, Math.min(15, Math.round(rawDuration)));
      currentShot.durationSec = clampedDuration;
      currentShot.estimatedSeconds = clampedDuration;
      if (Array.isArray(currentClip.shootingScript?.actionBeats) && currentClip.shootingScript.actionBeats[shotIdx]) {
        currentClip.shootingScript.actionBeats[shotIdx].estimatedSeconds = clampedDuration;
      }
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
