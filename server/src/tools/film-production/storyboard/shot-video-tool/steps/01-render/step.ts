/**
 * tools/film-production/shot-video-tool/steps/01-render/step.ts
 * 镜头视听渲染执行器与原子 Step (支持单镜头与全剧批量两栖执行)
 */

import { createStep } from '@mastra/core/workflows';
import path from 'node:path';
import { ProjectStore } from '../../../../../../project-store/ProjectStore.js';
import { atomicWriteJsonSync } from '../../../../../../utils/atomicFile.js';
import {
  appendVideoVersion,
  buildShotMediaFileName,
  readVideoVersions,
} from '../../../../../../project-store/shot-frame-versions.js';
import { videoGenerateTool } from '../../../../../media/video-generate.tool.js';
import { isAbortError } from '../../../../../../utils/run-context.js';
import type { FilmAdapterArtifact } from '../../../../../../project-store/contracts/film-production/film-spec.js';
import {
  ShotVideoStepInputSchema,
  ShotVideoStepOutputSchema,
  type ShotVideoStepInput,
} from './schema.js';
import {
  compileRef2VVideoPrompt,
  findLastWideCameraMidpointSec,
  normalizeAtMentionsToBraces,
} from './prompt.js';
import {
  extractVideoFrameAtTime,
  extractVideoLastFrame,
} from '../../../../../../media/video-frame-extractor.js';

export const shotVideoStep = createStep({
  id: 'render-shot-video',
  description: '以关键帧为底，驱动图生视频算力工具渲染带声画的镜头视频 (支持单镜头重制与全剧批量续跑)',
  inputSchema: ShotVideoStepInputSchema,
  outputSchema: ShotVideoStepOutputSchema,
  execute: async (context: any) => {
    const ctx = context as any;
    const input = (ctx?.inputData || ctx || {}) as ShotVideoStepInput;
    const {
      projectId,
      clipId,
      shotId,
      force = false,
      customPrompt,
      referenceImageUrl,
      durationSec,
    } = input;

    const store = ProjectStore.getInstance();
    const filmSpec = store.getArtifact<FilmAdapterArtifact>(projectId, 'film_spec');

    if (!filmSpec) {
      throw new Error(`[ShotVideoTool] 项目 [${projectId}] 缺少 film_spec 分镜切片清单`);
    }

    const projectDir = store.getProjectDir(projectId);

    // 单镜头视频渲染闭包
    const renderSingleVideo = async (targetClip: any, targetShot: any): Promise<boolean> => {
      if (customPrompt && customPrompt.trim()) {
        targetShot.videoPrompt = customPrompt.trim();
      }

      const isCustomRedo = Boolean(customPrompt || referenceImageUrl);
      if (targetShot.videoUrl && !force && !isCustomRedo) {
        return true;
      }

      const entities = store.getArtifact<any>(projectId, 'lookdev_entities');

      // 业务层规范提示词：统一保留 {实体名} 语义标记；若收到外部 @实体名 输入，自动规约为 {实体名} 落盘
      if (customPrompt && customPrompt.trim()) {
        targetShot.videoPrompt = normalizeAtMentionsToBraces(customPrompt.trim(), entities);
      }
      const rawMotion =
        targetShot.videoPrompt ||
        `${targetShot.cameraMovement || '中速稳健运镜'}, 电影级平滑物理运镜，人物动作流畅写实，自然物理速率`;

      const shotList = Array.isArray(targetClip.shots) ? targetClip.shots : [];
      const currIdx = shotList.findIndex((s: any) => (s.shotId || s.id) === (targetShot.shotId || targetShot.id));
      const prevShots = currIdx > 0 ? shotList.slice(0, currIdx) : [];

      // 收集 Ref2V 多图参考资产并编译底层硬件提示词（仅内存态传给视频模型，绝不污染 targetShot.videoPrompt）
      const compiledRef2V = compileRef2VVideoPrompt({
        rawMotion,
        entities,
        targetShot,
        referenceImageUrl,
        prevShots,
      });
      const { ref2vUrls, hardwarePrompt } = compiledRef2V;
      if (ref2vUrls.length === 0) {
        console.warn(`[ShotVideoTool] 镜头 [${targetShot.shotId}] 未匹配到任何定妆或构图参考图，跳过视频渲染`);
        return false;
      }
      const audioPrompt = targetShot.audioPrompt?.trim() || undefined;

      const targetDuration = Math.min(15, Math.max(2, Math.round(durationSec ?? targetShot.durationSec ?? targetShot.estimatedSeconds ?? 5)));

      const existingVersions = readVideoVersions(targetShot);
      const nextSeq = existingVersions.length + 1;
      const motionTag = targetShot.motionDirective?.presetId || targetShot.motionDirective?.label || 'dolly';
      const { fileName } = buildShotMediaFileName({
        shotId: targetShot.shotId,
        kind: 'video',
        continuityMode: targetShot.continuityMode || 'auto',
        visualOrMotionTag: motionTag,
        versionSeq: nextSeq,
        ext: '.mp4',
      });

      const guideFrames: Array<{ imageUrl: string; frameIdx: number }> = [];
      if (targetShot.generationMode === 'addguide') {
        const promptText = String(targetShot.videoPrompt || '');
        const allShotNums = Array.from(promptText.matchAll(/镜头(\d+)[：:]/g))
          .map((sm) => parseInt(sm[1], 10))
          .filter((n) => Number.isFinite(n));
        const maxShotNum = allShotNums.length > 0 ? Math.max(...allShotNums) : 1;

        const guideMatches = Array.from(promptText.matchAll(/\{(首|尾)帧图(\d*)\}/g));
        const seenKeys = new Set<string>();
        for (const m of guideMatches) {
          const isTail = m[1] === '尾';
          const slotNum = m[2] || '1';
          const gKey = isTail ? `tail_${slotNum}` : slotNum;
          if (seenKeys.has(gKey)) continue;
          const slotUrl = String(
            targetShot.guideFrames?.[gKey]?.imageUrl ||
              (!isTail && slotNum === '1' ? targetShot.firstFrameImageUrl || targetShot.keyframeUrl : '') ||
              ''
          )
            .split('?')[0]
            .trim();
          if (!slotUrl) continue;
          seenKeys.add(gKey);
          // 与摆放位置无关：@首帧图K / @尾帧图K 直接按编号匹配「镜头K：start—end秒」的起始/结束帧号
          const shotHeaderMatch = promptText.match(
            new RegExp(`镜头${slotNum}[：:]\\s*(\\d+(?:\\.\\d+)?)\\s*(?:—|–|-|~|到)\\s*(\\d+(?:\\.\\d+)?)`)
          );
          let frameIdx = 0;
          if (isTail) {
            const endSec = shotHeaderMatch ? parseFloat(shotHeaderMatch[2]) : NaN;
            const slotIdx = parseInt(slotNum, 10) || 1;
            const isLastOrFull =
              !Number.isFinite(endSec) ||
              slotIdx >= maxShotNum ||
              endSec >= targetDuration - 0.05;
            frameIdx = isLastOrFull ? -1 : Math.max(0, Math.round(endSec * 24) - 1);
          } else {
            const startSec = shotHeaderMatch ? parseFloat(shotHeaderMatch[1]) : 0;
            frameIdx = Number.isFinite(startSec) && startSec > 0 ? Math.round(startSec * 24) : 0;
          }
          guideFrames.push({ imageUrl: slotUrl, frameIdx });
        }
        if (guideFrames.length === 0) {
          const fallbackUrl = String(
            targetShot.guideFrames?.['1']?.imageUrl ||
              targetShot.firstFrameImageUrl ||
              targetShot.keyframeUrl ||
              ''
          )
            .split('?')[0]
            .trim();
          if (fallbackUrl) guideFrames.push({ imageUrl: fallbackUrl, frameIdx: 0 });
        }
      }
      const useAddGuide = targetShot.generationMode === 'addguide' && guideFrames.length > 0;

      try {
        const res: any = await (videoGenerateTool.execute as any)({
          context: {
            projectId,
            prompt: hardwarePrompt,
            audioPrompt,
            mode: useAddGuide ? 'addguide' : 'ref2v',
            ...(useAddGuide
              ? { firstFrameImageUrl: guideFrames[0].imageUrl, guideFrames }
              : {}),
            referenceImageUrls: ref2vUrls,
            duration: targetDuration,
            subfolder: 'videos',
            customFilename: fileName.replace(/\.[^.]+$/, ''),
          },
        });

        const mediaUrl = res?.mediaUrl || res?.videoUrl;
        if (!res?.success || !mediaUrl) {
          throw new Error(res?.error || '视频算力未产出有效媒体地址');
        }

        targetShot.videoUrl = mediaUrl;

        // 自动抽取视频末帧，作为后序镜头承接接戏母本图
        try {
          const localVideoPath = path.join(projectDir, 'videos', fileName);
          const lastFrameFileName = `${targetShot.shotId}_video_last_frame.png`;
          const localLastFramePath = path.join(projectDir, 'keyframes', lastFrameFileName);
          if (extractVideoLastFrame({ videoPath: localVideoPath, outputImagePath: localLastFramePath })) {
            targetShot.videoLastFrameUrl = `/media/${projectId}/keyframes/${lastFrameFileName}`;
          }

          // 若末尾机位为特写/近景/过肩，自动截取本镜最后一个非紧景别（全景/中景）中点帧作为下游空间接戏帧
          const wideMidpointSec = findLastWideCameraMidpointSec(targetShot.videoPrompt);
          if (wideMidpointSec !== null) {
            const wideFrameFileName = `${targetShot.shotId}_video_wide_frame.png`;
            const localWideFramePath = path.join(projectDir, 'keyframes', wideFrameFileName);
            if (
              extractVideoFrameAtTime({
                videoPath: localVideoPath,
                outputImagePath: localWideFramePath,
                timeSec: wideMidpointSec,
              })
            ) {
              targetShot.videoWideFrameUrl = `/media/${projectId}/keyframes/${wideFrameFileName}?v=${Date.now()}`;
            }
          } else {
            delete targetShot.videoWideFrameUrl;
          }
        } catch (frameErr) {
          console.warn('[ShotVideoTool] 视频末帧抽取非阻塞警告:', frameErr);
        }
        appendVideoVersion(targetShot, {
          videoUrl: mediaUrl,
          fileName,
          prompt: targetShot.videoPrompt,
          continuityMode: targetShot.continuityMode || 'auto',
          motionDirective: targetShot.motionDirective,
          dynamicDirective: targetShot.dynamicDirective,
          focusDirective: targetShot.focusDirective,
          source: 'generate',
        });

        // 同步至分镜画布节点
        const canvas = store.getArtifact<any>(projectId, 'storyboard_canvas');
        if (canvas?.nodes) {
          let updatedCanvas = false;
          for (const node of Object.values<any>(canvas.nodes)) {
            if (node.shotId !== targetShot.shotId && node.id !== `node_${targetShot.shotId}`) continue;
            node.videoUrl = mediaUrl;
            if (targetShot.videoLastFrameUrl) node.videoLastFrameUrl = targetShot.videoLastFrameUrl;
            node.videoVersions = targetShot.videoVersions;
            if (targetShot.motionDirective !== undefined) node.motionDirective = targetShot.motionDirective;
            if (targetShot.dynamicDirective !== undefined) node.dynamicDirective = targetShot.dynamicDirective;
            if (targetShot.focusDirective !== undefined) node.focusDirective = targetShot.focusDirective;
            updatedCanvas = true;
          }
          if (updatedCanvas) {
            store.setArtifact(projectId, 'storyboard_canvas', canvas);
            atomicWriteJsonSync(path.join(projectDir, 'storyboard_canvas.json'), canvas);
          }
        }

        return true;
      } catch (err: any) {
        if (isAbortError(err)) throw err;
        throw new Error(`[ShotVideoTool] 镜头 [${targetShot.shotId}] 视频渲染失败: ${err?.message || err}`);
      }
    };

    // 1. 若未提供 shotId，开启批量模式 (支持按 clipId 过滤或全剧批量，走 Ref2V 定妆参考直出)
    if (!shotId) {
      const allShotPairs: Array<{ clip: any; shot: any }> = [];
      for (const c of filmSpec.clips || []) {
        if (clipId && c.clipId !== clipId) continue;
        for (const s of c.shots || []) {
          allShotPairs.push({ clip: c, shot: s });
        }
      }

      let renderedCount = 0;
      for (const pair of allShotPairs) {
        if (force || !pair.shot.videoUrl) {
          const success = await renderSingleVideo(pair.clip, pair.shot);
          if (success) renderedCount++;
        }
      }

      // 全量落盘与同步
      store.setArtifact(projectId, 'film_spec', filmSpec);
      store.setArtifact(projectId, 'storyboards', filmSpec.clips);
      atomicWriteJsonSync(path.join(projectDir, 'film_spec.json'), filmSpec);
      atomicWriteJsonSync(path.join(projectDir, 'storyboards.json'), filmSpec.clips);

      return {
        projectId,
        shotId: 'all',
        reused: renderedCount === 0,
        success: true,
      };
    }

    // 2. 提供了 shotId，单镜头定向重制模式 (全局反查，无需外部显式提供 clipId)
    let matchedClip = clipId ? filmSpec.clips?.find((c: any) => c.clipId === clipId) : undefined;
    let matchedShot = matchedClip?.shots?.find((s: any) => s.shotId === shotId);

    if (!matchedShot) {
      for (const c of filmSpec.clips || []) {
        const found = c.shots?.find((s: any) => s.shotId === shotId);
        if (found) {
          matchedClip = c;
          matchedShot = found;
          break;
        }
      }
    }

    if (!matchedClip || !matchedShot) {
      throw new Error(`[ShotVideoTool] 未在全剧分镜中找到镜头 [${shotId}]`);
    }

    await renderSingleVideo(matchedClip, matchedShot);

    // 单体落盘与同步
    store.setArtifact(projectId, 'film_spec', filmSpec);
    store.setArtifact(projectId, 'storyboards', filmSpec.clips);
    atomicWriteJsonSync(path.join(projectDir, 'film_spec.json'), filmSpec);
    atomicWriteJsonSync(path.join(projectDir, 'storyboards.json'), filmSpec.clips);

    return {
      projectId,
      clipId: matchedClip.clipId,
      shotId: matchedShot.shotId,
      videoUrl: matchedShot.videoUrl,
      reused: false,
      success: Boolean(matchedShot.videoUrl),
    };
  },
});
