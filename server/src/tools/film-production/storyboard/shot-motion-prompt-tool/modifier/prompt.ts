/**
 * tools/film-production/shot-motion-prompt-tool/modifier/prompt.ts
 * 单镜视频动态与运镜微调提示词 (Shot Motion Modifier Prompt SSOT)
 */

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
  const { shot, instruction, customVideoPrompt, locationSpatialLayout } = params;

  return `请根据微调诉求，对片段【${shot.shotId} · ${shot.title}】的 Ref2V 视频提示词执行定向微调：

【既有视频提示词】：
${shot.videoPrompt || '暂无既有视频提示词'}
${locationSpatialLayout ? `\n【空间方位锁】：${locationSpatialLayout}\n` : ''}${instruction ? `\n【微调指令】：${instruction}\n` : ''}${customVideoPrompt ? `\n【指定提示词雏形】：${customVideoPrompt}\n` : ''}
【微调要求】：仅修改指令涉及的机位/动作/台词，保留未要求改动的内容；严格输出符合 ShotMotionPlanSchema 的 JSON。`;
}
