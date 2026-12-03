/**
 * tools/film-production/shot-motion-prompt-tool/steps/01-motion-prompt/prompt.ts
 * 单镜视频动态与运镜提示词生成 (Shot Motion Prompt SSOT)
 */

import { getSkill } from '../../../../../skills/index.js';

export const REF2V_CORE_MOTION_RULES = `【H3 Ref2V 高信噪比实战准则（逐条严格执行）】：
1. **避免元素重叠**：若上游剧情写新增物件出现在“正中央”而该坐标已有既有地标，须写至紧挨既有地标的旁侧，层次分离、互不遮挡融合；无接戏图时场景门窗与左右方位服从【空间平面方位锁】。
2. **景别物理裁切边界**：
   - 特写 / 面部特写：只写画框内局部的眼神、表情、呼吸或颈部动作，严禁写入手腕、膝部、地面物件等画外部位；
   - 中近景（腰部以上）：严禁写膝前、脚下或低处物件的动作；需要手部/下身与上半身同框时，直接改用中景或全景，或独立切镜交代。
3. **Ref2V 防串脸与过肩规范**：
   - 若剧情出现非人物物件（雕像、画像、傀儡、倒影等）且无独立参考图，严禁写“与某角色面容一致 / 长得一模一样”（防真人定妆脸直接贴到物件上或克隆真人），须改用纯材质与五官特征描摹；
   - 少用大面积过肩；若需过肩，前景背影仅压边缘 1/5 且强烈浅景深暗部虚化，避免正面定妆领口倒贴后脑。
4. **节奏与实体 \`{}\` 规范**：
   - 全段扁平拆分为 2~3 个 \`beats\`（单机位原则上 ≥ 3 秒，总时长严格相加等于段落时长；同一人连续台词合并在同一机位内）；
   - 画面中实际出镜的清单资产必须用 \`{实体名}\`；普通物件与台词中口头提及但未出画的人名严禁加 \`{}\`；
   - 角色外貌、服装与场景静态陈设已由 \`<Picture N>\` 锁定，只写景别切镜、物理动作与声音（仅无前序承接的起幅镜头另填初始站位）。
5. **音画对齐与防乱码配音**：
   - 有台词时填在对应机位的 \`dialogue\` 槽位，格式为 \`{角色名}用<4~8字声色语气>说道：“台词内容”\`，同时 \`hasDialogue\` 设为 \`true\`（按 3~3.5 字/秒留足呼吸时间）；
   - 无台词时 \`hasDialogue\` 设为 \`false\` 且 \`dialogue\` 留空；**即使上游剧情原文包含无具体字词的人声描述（如哭声、哭丧声、嘶喊、呜咽、低语、人声吟唱等，含“呜咽”“啜泣”“低吟”类易被音频模型当成人声的拟声词），也严禁照抄**，必须直接改写替换为纯物理拟音（如风声灌入门缝、器物轻响）或凄厉乐器声，避免与无对白音轨约束自相矛盾。`;

function formatDirective(directive: any, fallback: string): string {
  if (!directive) return fallback;
  const label = directive.label || directive.value || '';
  const detail = directive.instruction || directive.description || '';
  if (label && detail) return `${label}（具体指令：${detail}）`;
  return label || detail || fallback;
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
    continuityMode?: string;
  };
  previousShot?: {
    shotId: string;
    title: string;
    sceneSubject?: string;
    lastBeatSummary?: string;
    isSameScene: boolean;
  };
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
  const totalSec = Math.max(4, Math.min(15, Math.round(shot.durationSec || 8)));

  const idleLoopSkill = isIdleLoop ? getSkill('seamless-video-looping')?.content : '';
  const hasContinuityRef = Boolean(previousShot?.isSameScene && shot.continuityMode !== 'detached');
  // 同场景连续镜头已有接戏参考帧，不注入带画左/画右的文字布局锁，避免诱发与画面相反的方位描述
  const effectiveSpatialLayout = hasContinuityRef ? undefined : locationSpatialLayout;

  return `你是一名顶级电影导演兼摄影指导。
请为演绎片段【${shot.shotId} · ${shot.title}】（总时长 ${totalSec} 秒）推演适配 MiniMax H3 全能参考直出（Ref2V）的结构化多机位方案（${
    hasContinuityRef
      ? '同场景已有前序参考图承接起幅，最终直接从 `[机位1]` 开始组装为 `videoPrompt`'
      : '最终由系统按「人物站位：...」与 `[机位N]` 确定性组装为 `videoPrompt`'
  }）：

${storyOverview ? `【全剧基调】：${storyOverview}\n` : ''}【所属分幕】：${clipTitle}
${narrativeText ? `【兜底剧情参考】：\n${narrativeText}\n` : ''}
【当前演绎片段规格】：
- 所在场景：${shot.location || '沿用分幕主场景'}
- 段落时长：${totalSec} 秒
- 叙事核心事件：${shot.sceneSubject || '自然表演'}
${shot.cinematicIntent ? `- 台本机位意图：${shot.cinematicIntent}\n` : ''}- 空间连续性：${shot.continuityMode === 'detached' ? '独立新起幅（切入新视角/新站位）' : '承接同场景上一段末尾瞬态，延续人物站位与光色'}
- 既定运镜基调：${formatDirective(shot.motionDirective, '按剧情节奏自然调度')}
- 既定运动幅度：${formatDirective(shot.dynamicDirective, '电影级平缓 5/10')}
- 既定焦点跟踪：${formatDirective(shot.focusDirective, '锁定主体')}
${
  effectiveSpatialLayout || environmentLockSummary
    ? `\n【${effectiveSpatialLayout ? '场景空间平面方位锁与' : ''}分幕时空光影锁】：\n${
        effectiveSpatialLayout ? `- 空间平面方位锁：${effectiveSpatialLayout}\n` : ''
      }${environmentLockSummary ? `- 分幕时空光影锁：${environmentLockSummary}\n` : ''}`
    : ''
}
【出场资产名单（画面中实际出镜时必须使用 \`{实体名}\` 花括号标注）】：
${shot.location ? `- 场景 {${shot.location}}\n` : ''}${characters.map((c) => `- 角色 {${c.name}}(ID: ${c.characterId || c.id || ''}${c.voiceStyle ? ` | 声色基准: ${c.voiceStyle}` : ''})`).join('\n') || '- 当前出场人物'}
${items.length > 0 ? items.map((it) => `- 道具 {${it.name}}(ID: ${it.itemId || it.id || ''})`).join('\n') : ''}
${
  previousShot
    ? `\n【前序片段末尾瞬态（仅供理解剧情动作衔接；严禁照抄旧场景陈设）】：
- 前序片段：【${previousShot.shotId} · ${previousShot.title}】(${previousShot.isSameScene ? '同场景' : '跨场景'})
${previousShot.lastBeatSummary ? `- 前序末尾机位：${previousShot.lastBeatSummary}\n` : previousShot.sceneSubject ? `- 前序事件：${previousShot.sceneSubject}\n` : ''}${
        hasContinuityRef
          ? '- **接戏留空规则**：已有对象（人物与既有场景地标）的身体姿态、朝向与画面左右位置已由前序接戏参考图锁定，**正文中严禁写入“在画左/画右、跪坐/俯身/背对镜头”等已知位置与姿态描述**（全部留空交给视频模型看图延续）；只写相对起幅新发生的动作变化、视线目标、声音，以及新出现元素的相对落点（如“紧挨遗像旁侧”）。\n'
          : ''
      }`
    : ''
}${
  hasContinuityRef
    ? ''
    : '\n【无承接起幅规则】：本段没有前序画面作为参考图，人物姿态与朝向完全由文字决定。`staging` 必须写明人物的身体姿态与朝向；**机位1 必须写明摄影机相对人物与关键地标的方位**（如从人物正后方 / 侧后方 / 正面 / 侧面拍摄），使人物朝向与机位关系自洽——例如人物面朝某地标时，须交代镜头是从其身后还是侧面拍摄，严禁留白让视频模型自行折中。\n'
}${instruction ? `\n【创作者动态微调诉求】：\n${instruction}\n` : ''}
${REF2V_CORE_MOTION_RULES}
${idleLoopSkill ? `\n【互动抉择待机微循环规范】：\n${idleLoopSkill}\n` : ''}
${
  hasContinuityRef
    ? '请严格输出符合 ShotMotionContinuityPlanSchema 的 JSON（仅输出 `beats` 等字段，不含 `staging`；每个出镜的清单角色/道具在动作里须使用 `{实体名}`，否则无法绑定参考图；`hasDialogue` 标明本段是否有对白）。'
    : '请严格输出符合 ShotMotionPlanSchema 的 JSON（`staging` 对应最终的「人物站位：...」段，`beats` 为 2~3 个时间连续机位，`hasDialogue` 标明本段是否有对白）。'
}`;
}
