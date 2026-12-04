/**
 * tools/film-production/shot-motion-prompt-tool/steps/01-motion-prompt/prompt.ts
 * 单镜视频动态与运镜提示词生成 (Shot Motion Prompt SSOT)
 */

import { getSkill } from '../../../../../../skills/index.js';
import type { SpatialState } from './schema.js';

const REF2V_SKILL_FALLBACK = `1. 首镜 initialBlocking(KV表) + lighting 写清第0秒静态起幅；同场景续镜由系统锁死上游状态表；endingUpdates 仅输出本段有变化的条目。
2. 单机位单焦点（focusSubject），30°法则拉开景别梯度，单次动作配明确收尾静止态。
3. 出镜资产用 \`{实体名}\`；无台词时严禁写哭声/呜咽/低语等拟人声，改为纯物理拟音。`;

export function getRef2VVideoPromptingRules(): string {
  return getSkill('ref2v-video-prompting')?.content || REF2V_SKILL_FALLBACK;
}

/** Agent 系统提示词（System Prompt SSOT）：将精简 Ref2V Skill 放入高权重 system 层 */
export function buildShotMotionSystemPrompt(): string {
  return `你是一名电影导演兼摄影指导，负责编写高信噪比的 MiniMax H3 Ref2V 结构化多机位视频提示词。\n\n${getRef2VVideoPromptingRules()}`;
}

/** 兼容导出：默认指向 ref2v-video-prompting 技能正文 */
export const REF2V_CORE_MOTION_RULES = getRef2VVideoPromptingRules();

export function buildUpstreamEndingStatePrompt(params: {
  shotId: string;
  title?: string;
  location?: string;
  sceneSubject?: string;
  videoPrompt: string;
}): string {
  return `请基于下面这段已完成演绎的片段，提炼该片段**结束瞬间**的场内空间状态表（KV），供下一片段直接承接起幅：
- 片段：【${params.shotId}${params.title ? ` · ${params.title}` : ''}】${params.location ? `（场景：{${params.location}}）` : ''}
${params.sceneSubject ? `- 片段事件：${params.sceneSubject}\n` : ''}- 片段多机位正文：
${params.videoPrompt}

要求：
1. 将人物与本段涉及的变动/留场物件拆成独立的 \`{ name, position }\` 条目（保留出镜角色的 \`{角色名}\` 花括号；定妆里未动的固定建筑/家具不入表）；
2. 以开头「空间站位/人物站位」为底本，原样保留未变化的坐标与朝向，仅更新末尾实际变化的动作结果或新增留场物件，不把单机位侧拍误写成人物转身；
3. 输出符合 UpstreamEndingStateSchema 的 JSON（纯客观画面描述，不写元标签）。`;
}

export function buildShotMotionPromptPrompt(params: {
  shot: {
    shotId: string;
    title: string;
    shotType?: string;
    cinematicIntent?: string;
    location?: string;
    sceneSubject: string;
    cameraDirective?: any;
    motionDirective?: any;
    dynamicDirective?: any;
    focusDirective?: any;
    durationSec?: number;
  };
  previousShot?: {
    shotId: string;
    title: string;
    sceneSubject?: string;
    endingState?: string;
    lastBeatSummary?: string;
    isSameScene: boolean;
  };
  inheritedSpatialState?: SpatialState;
  inheritedStaging?: string;
  clipTitle: string;
  narrativeText?: string;
  instruction?: string;
  characters?: Array<{ characterId?: string; id?: string; name: string; voiceStyle?: string }>;
  items?: Array<{ itemId?: string; id?: string; name: string }>;
  storyOverview?: string;
  locationSpatialLayout?: string;
  environmentLockSummary?: string;
}): string {
  const {
    shot,
    previousShot,
    inheritedSpatialState,
    inheritedStaging,
    clipTitle,
    narrativeText,
    instruction,
    characters = [],
    items = [],
    storyOverview,
    locationSpatialLayout,
    environmentLockSummary,
  } = params;

  const isIdleLoop = /待机|循环|idle|loop|等待抉择/i.test(
    `${shot.title} ${shot.sceneSubject} ${instruction || ''}`
  );
  const lockedSec =
    typeof shot.durationSec === 'number' && Number.isFinite(shot.durationSec) && shot.durationSec > 0
      ? Math.max(4, Math.min(15, Math.round(shot.durationSec)))
      : undefined;
  const idleLoopSkill = isIdleLoop ? getSkill('seamless-video-looping')?.content : '';
  const hasInheritedState = Boolean(
    (inheritedSpatialState && inheritedSpatialState.entries.length > 0) || inheritedStaging?.trim()
  );

  const inheritedBlock =
    inheritedSpatialState && inheritedSpatialState.entries.length > 0
      ? `\n【本段第 0 秒已定空间状态表（系统已锁死，本轮不输出 initialBlocking 与 lighting；仅在 endingUpdates 中输出有变化/新增/离场的条目，更新已有项须沿用原 name）】：\n${inheritedSpatialState.entries
          .map((e) => `- ${e.name}：${e.position}`)
          .join('\n')}${inheritedSpatialState.lighting ? `\n- 主光源：${inheritedSpatialState.lighting}` : ''}\n`
      : inheritedStaging?.trim()
        ? `\n【本段第 0 秒已定起幅（系统已锁死，本轮不输出 initialBlocking 与 lighting）】：\n${inheritedStaging}\n`
        : '';

  return `请为片段【${shot.shotId} · ${shot.title}】${lockedSec ? `（指定时长 ${lockedSec} 秒）` : '（按实际动作密度自主定 4~15 秒紧凑时长）'}推演 MiniMax H3 Ref2V 结构化多机位方案：

${storyOverview ? `【全剧基调】：${storyOverview}\n` : ''}【所属分幕】：${clipTitle}
${narrativeText ? `【兜底剧情参考】：${narrativeText}\n` : ''}
【片段规格】：
- 所在场景：${shot.location || '沿用分幕主场景'}
- 段落时长：${lockedSec ? `固定 ${lockedSec} 秒` : '由你按动作与台词密度自主定 4~15 秒整数（无对白单动作给 4~6 秒）'}
- 核心事件：${shot.sceneSubject || '自然表演'}
${shot.cinematicIntent ? `- 机位意图：${shot.cinematicIntent}\n` : ''}${
  locationSpatialLayout || environmentLockSummary
    ? `\n【空间与光影锁】：\n${
        locationSpatialLayout ? `- 空间方位锁：${locationSpatialLayout}\n` : ''
      }${environmentLockSummary ? `- 时空光影锁：${environmentLockSummary}\n` : ''}`
    : ''
}
【出场资产名单（仅按剧情实际需要出镜时标注 \`{实体名}\`，静态佩戴道具在站位提及即可、勿为凑出镜而单开特写）】：
${shot.location ? `- 场景 {${shot.location}}\n` : ''}${characters.map((c) => `- 角色 {${c.name}}${c.voiceStyle ? `（声色：${c.voiceStyle}）` : ''}`).join('\n') || '- 当前出场人物'}
${items.length > 0 ? items.map((it) => `- 道具 {${it.name}}`).join('\n') : ''}
${
  hasInheritedState
    ? inheritedBlock
    : previousShot
    ? `\n【前序片段参考】：【${previousShot.shotId} · ${previousShot.title}】(${previousShot.isSameScene ? '同场景' : '跨场景'})${
        previousShot.endingState ? `；落幅：${previousShot.endingState}` : ''
      }${previousShot.sceneSubject ? `；事件：${previousShot.sceneSubject}` : ''}\n`
    : ''
}${instruction ? `\n【创作者微调诉求】：${instruction}\n` : ''}${idleLoopSkill ? `\n【待机微循环规范】：\n${idleLoopSkill}\n` : ''}
${
  hasInheritedState
    ? '严格输出符合 ShotMotionNextPlanSchema 的 JSON（不含 initialBlocking 与 lighting）。'
    : '严格输出符合 ShotMotionPlanSchema 的 JSON。'
}`;
}
