/**
 * tools/film-production/shot-motion-prompt-tool/modifier/prompt.ts
 * 单镜视频动态与运镜微调提示词 (Shot Motion Modifier Prompt SSOT)
 */

import { REF2V_CORE_MOTION_RULES } from '../steps/01-motion-prompt/prompt.js';

export function buildShotMotionModifierPrompt(params: {
  shot: {
    shotId: string;
    title: string;
    videoPrompt?: string;
  };
  instruction?: string;
  customVideoPrompt?: string;
  locationSpatialLayout?: string;
  hasContinuityRef?: boolean;
}): string {
  const { shot, instruction, customVideoPrompt, locationSpatialLayout, hasContinuityRef } = params;
  const effectiveSpatialLayout = hasContinuityRef ? undefined : locationSpatialLayout;

  return `你是一名顶级电影导演兼摄影指导。
请根据导演微调诉求，对演绎片段【${shot.shotId} · ${shot.title}】的既有视频多机位提示词执行精准定向微调（适配 H3 Ref2V 段落多机位直出，${
    hasContinuityRef
      ? '同场景已有前序参考图承接起幅，最终直接从 `[机位1]` 开始组装'
      : '最终由系统按「人物站位：...」与 `[机位N]` 确定性组装'
  }）：

【既有视频提示词基底】：
${shot.videoPrompt || '暂无既有视频提示词'}
${effectiveSpatialLayout ? `\n【场景空间平面方位锁（空间陈设与左右方位的最高权威）】：\n${effectiveSpatialLayout}\n` : ''}
${instruction ? `【导演微调指令】：\n${instruction}\n` : ''}${customVideoPrompt ? `【创作者指定提示词雏形】：\n${customVideoPrompt}\n` : ''}
${REF2V_CORE_MOTION_RULES}

【微调原则】：
- 仅按导演指令精准调整指定机位、景别、动作或台词，保留未要求修改的内容；
- 顺带清理既有文本中与景别裁切冲突或无词义人声描述的词句；
- ${
    hasContinuityRef
      ? '本段已有前序参考图承接，不输出 `staging`（人物站位），已有对象的姿态、朝向与左右位置留空不写，直接输出 `beats` 等字段（符合 ShotMotionContinuityPlanSchema 的 JSON）。'
      : '严格输出符合 ShotMotionPlanSchema 的 JSON。'
  }`;
}
