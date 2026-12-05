/**
 * tools/film-production/shot-keyframe-tool/index.ts
 * 单镜首帧关键帧出图工具 (Shot Keyframe Tool SSOT)
 */

import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { BaseTaskTool } from '../../../base/task-tool.js';
import { ProjectStore } from '../../../../project-store/ProjectStore.js';
import {
  appendFrameVersion,
  buildShotMediaFileName,
  readFrameVersions,
} from '../../../../project-store/shot-frame-versions.js';
import { normalizeAtMentionsToBraces } from '../../../../utils/entity-mention.js';
import { config } from '../../../../utils/config.js';
import { imageGenerateTool } from '../../../media/image-generate.tool.js';

export const ShotKeyframeInputSchema = z.object({
  projectId: z.string().describe('项目唯一标识'),
  clipId: z.string().describe('分幕唯一标识，格式如 c1'),
  shotId: z.string().describe('镜头唯一标识，格式如 c1-01'),
  guideKey: z.string().optional().describe('可选引导帧槽位编号（如 1, 2, 3...，默认 1）'),
  customPrompt: z.string().optional().describe('可选自定义首帧提示词'),
  force: z.boolean().optional().describe('是否强制重抽新版本'),
});

export type ShotKeyframeInput = z.infer<typeof ShotKeyframeInputSchema>;

export const ShotKeyframeOutputSchema = z.object({
  projectId: z.string(),
  clipId: z.string(),
  shotId: z.string(),
  guideKey: z.string().optional(),
  keyframeUrl: z.string(),
  firstFrameImageUrl: z.string(),
  success: z.boolean(),
});

export type ShotKeyframeOutput = z.infer<typeof ShotKeyframeOutputSchema>;

const shotKeyframeStep = createStep({
  id: 'shot-keyframe-step',
  description: '调用 character_ref2i 生成并持久化单镜第0帧关键帧图片',
  inputSchema: ShotKeyframeInputSchema,
  outputSchema: ShotKeyframeOutputSchema,
  execute: async (context: any) => {
    const ctx = (context as any) || {};
    const input = (ctx.inputData || ctx || {}) as ShotKeyframeInput;
    const store = ProjectStore.getInstance();

    const filmSpec = store.getArtifact<any>(input.projectId, 'film_spec');
    if (!filmSpec) {
      throw new Error(`[ShotKeyframeTool] 项目 [${input.projectId}] 缺少 film_spec`);
    }
    const targetClip = (filmSpec.clips || []).find((c: any) => c.clipId === input.clipId);
    if (!targetClip) {
      throw new Error(`[ShotKeyframeTool] 未找到分幕 [${input.clipId}]`);
    }
    const targetShot = (targetClip.shots || []).find(
      (s: any) => (s.shotId || s.id) === input.shotId
    );
    if (!targetShot) {
      throw new Error(`[ShotKeyframeTool] 未在分幕 [${input.clipId}] 找到镜头 [${input.shotId}]`);
    }

    const guideKey = String(input.guideKey || '1').trim() || '1';
    const guideSlot = (targetShot.guideFrames && targetShot.guideFrames[guideKey]) || {};
    const existingUrl =
      guideSlot.imageUrl || (guideKey === '1' ? targetShot.firstFrameImageUrl || targetShot.keyframeUrl : undefined);
    const isCustomRedo = Boolean(input.customPrompt?.trim());
    if (existingUrl && !input.force && !isCustomRedo) {
      return {
        projectId: input.projectId,
        clipId: input.clipId,
        shotId: input.shotId,
        guideKey,
        keyframeUrl: existingUrl,
        firstFrameImageUrl: existingUrl,
        success: true,
      };
    }

    const rawLookdevEntities = store.getArtifact<any>(input.projectId, 'lookdev_entities') || {};
    let lookdevEntities = rawLookdevEntities;
    const savedProj = guideSlot?.spatialProjection;
    if (savedProj && savedProj.includeWallAssets !== false && typeof savedProj.targetWallIndex === 'number') {
      const locId = targetShot.locationId || targetClip.locationId;
      const locName = String(targetShot.location || targetClip.location || '').trim();
      const locs = Array.isArray(rawLookdevEntities.locations) ? rawLookdevEntities.locations : [];
      const idx = locs.findIndex(
        (l: any) =>
          (locId && (l.locationId === locId || l.id === locId)) ||
          (locName && l.name?.trim() === locName)
      );
      if (idx >= 0) {
        const wallImg = locs[idx]?.spatialImages?.[savedProj.targetWallIndex];
        if (wallImg) {
          lookdevEntities = JSON.parse(JSON.stringify(rawLookdevEntities));
          lookdevEntities.locations[idx].imageUrl = wallImg;
        }
      }
    }
    const rawPrompt = normalizeAtMentionsToBraces(
      input.customPrompt?.trim() ||
        guideSlot.prompt?.trim() ||
        (guideKey === '1' ? targetShot.firstFramePrompt?.trim() : '') ||
        targetShot.sceneSubject ||
        (guideKey.startsWith('tail_') ? '电影实拍尾帧定格镜头' : '电影实拍首帧镜头'),
      lookdevEntities
    );

    const existingGuideVersions: any[] =
      guideKey === '1'
        ? readFrameVersions(targetShot, 'first')
        : Array.isArray(guideSlot.versions)
          ? guideSlot.versions
          : [];
    const nextSeq = existingGuideVersions.length + 1;
    const { fileName } = buildShotMediaFileName({
      shotId: guideKey === '1' ? targetShot.shotId : `${targetShot.shotId}_g${guideKey}`,
      kind: 'first',
      continuityMode: targetShot.continuityMode || 'auto',
      visualOrMotionTag: targetShot.cameraDirective?.presetId || 'ref2i',
      versionSeq: nextSeq,
      ext: '.png',
    });

    const genRes: any = await (imageGenerateTool.execute as any)({
      context: {
        projectId: input.projectId,
        prompt: rawPrompt,
        entities: lookdevEntities,
        size: config.frame.imageSize,
        subfolder: 'keyframes',
        customFilename: fileName.replace(/\.[^.]+$/, ''),
      },
    });

    const mediaUrl = genRes?.mediaUrl || genRes?.imageUrl;
    if (!genRes?.success || !mediaUrl) {
      throw new Error(genRes?.error || '[ShotKeyframeTool] 首帧生图未返回有效媒体地址');
    }

    const newVersion = {
      versionId: `v_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      imageUrl: mediaUrl,
      fileName,
      prompt: rawPrompt,
      continuityMode: targetShot.continuityMode || 'auto',
      createdAt: new Date().toISOString(),
      source: 'generate',
    };

    targetShot.guideFrames = targetShot.guideFrames || {};
    targetShot.guideFrames[guideKey] = {
      prompt: rawPrompt,
      imageUrl: mediaUrl,
      versions: [...existingGuideVersions, newVersion],
      selectedVersionId: newVersion.versionId,
    };
    targetShot.generationMode = 'addguide';

    if (guideKey === '1') {
      targetShot.firstFramePrompt = rawPrompt;
      targetShot.firstFrameImageUrl = mediaUrl;
      targetShot.keyframeUrl = mediaUrl;
      appendFrameVersion(targetShot, 'first', {
        imageUrl: mediaUrl,
        fileName,
        prompt: rawPrompt,
        continuityMode: targetShot.continuityMode || 'auto',
        source: 'generate',
      });
    }

    store.setArtifact(input.projectId, 'film_spec', filmSpec);

    return {
      projectId: input.projectId,
      clipId: input.clipId,
      shotId: input.shotId,
      guideKey,
      keyframeUrl: mediaUrl,
      firstFrameImageUrl: mediaUrl,
      success: true,
    };
  },
});

export class ShotKeyframeTool extends BaseTaskTool<ShotKeyframeInput, ShotKeyframeOutput> {
  public readonly toolName = 'film.shot_keyframe';
  public readonly description = '单镜首帧关键帧出图工具，基于 firstFramePrompt 与角色/场景定妆图生成第0帧图片并自动切换为 AddGuide 模式。';
  public readonly inputSchema = ShotKeyframeInputSchema;
  public readonly outputSchema = ShotKeyframeOutputSchema;

  public override resolveConcurrencyKey(projectIdOrParams: any, maybeInput?: Record<string, any>): string | null {
    const projectId = typeof projectIdOrParams === 'string' ? projectIdOrParams : projectIdOrParams?.projectId;
    const input = typeof projectIdOrParams === 'object' ? projectIdOrParams : maybeInput;
    if (!projectId || !input?.clipId || !input?.shotId) return null;
    return `${projectId}:keyframe:${input.clipId}:${input.shotId}`;
  }

  protected buildWorkflow() {
    return createWorkflow({
      id: 'shot-keyframe-workflow',
      inputSchema: ShotKeyframeInputSchema,
      outputSchema: ShotKeyframeOutputSchema,
    })
      .then(shotKeyframeStep)
      .commit();
  }
}

export const shotKeyframeTool = new ShotKeyframeTool();
