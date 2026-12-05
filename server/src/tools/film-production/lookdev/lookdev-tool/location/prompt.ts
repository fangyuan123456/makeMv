/**
 * tools/film-production/lookdev-tool/location/prompt.ts
 * 场景空镜定妆提示词规范 (Scene Lookdev Prompt SSOT)
 */

import type { GlobalEntities } from '../../../../../project-store/contracts/film-production/lookdev.js';

export const SCENE_ATMOSPHERE_SIZE = '1280*720';

export const SCENE_ATMOSPHERE_NEGATIVE =
  '前景门框，隔门框窥视，人物，人像，人脸，人体，手部，背影，人群，剧情动作，文字，水印，标签，边框，拼贴，分格线，低分辨率，低画质，画面过饱和';

/**
 * 组装场景空镜渲染提示词（单一事实来源 SSOT）：
 * 1. location.promptZh 为全场景唯一合法的生图物理描述（融合空间透视、核心地标与主光影）；
 * 2. spatialLayout 提供地标关系，promptZh 提供材质与风格，两者共同约束出图；
 * 3. 严格控制在 150~250 字符黄金注意窗口，模型注意力高度聚焦于空间形制与光影质感。
 */
export function buildSceneAtmospherePrompt(
  location: GlobalEntities['locations'][number],
  artStyle: string,
  hasReferenceImage = false
): string {
  const coreContent = (location.promptZh || location.appearanceSummary || location.name || '场景空间')
    .trim()
    .replace(/[，,。；;]+$/, '');
  const cleanArtStyle = artStyle?.trim() ? `画风：${artStyle.trim()}。` : '';
  // 默认定妆图固定取 index=0（前方）视角：只喂 [0]前方、[3]画面左侧、[1]画面右侧，严格剔除 [2]机位背后入口
  let layout = '';
  if (Array.isArray(location.spatialLayout)) {
    const [front, right, _back, left] = location.spatialLayout;
    const parts = [
      front?.trim() ? `前方正中：${front.trim()}` : '',
      left?.trim() ? `画面左侧：${left.trim()}` : '',
      right?.trim() ? `画面右侧：${right.trim()}` : '',
    ].filter(Boolean);
    layout = parts.length > 0 ? `空间布局依据：${parts.join('；')}。` : '';
  } else if (typeof (location.spatialLayout as unknown) === 'string') {
    const cleaned = String(location.spatialLayout).replace(/【入场路径】[:：]?[^【]*/g, '').trim();
    layout = cleaned ? `空间布局依据：${cleaned}。` : '';
  }

  if (!hasReferenceImage) {
    return `${coreContent}。${layout}置身空间内部广角空镜。${cleanArtStyle}`.trim();
  }

  return `参考 <image1> 的环境外观：${coreContent}。${layout}置身空间内部广角空镜。${cleanArtStyle}`.trim();
}
