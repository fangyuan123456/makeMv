/**
 * tools/film-production/shot-frame-prompt-tool/index.ts
 * 单镜首帧静态构图提示词推演工具 (Shot Frame Prompt Tool SSOT)
 */

import { Agent } from '@mastra/core/agent';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { BaseTaskTool } from '../../../base/task-tool.js';
import { LLMProvider } from '../../../../llm/index.js';
import { ProjectStore } from '../../../../project-store/ProjectStore.js';
import { formatSpatialLayoutText } from '../../../../project-store/contracts/film-production/lookdev.js';
import { generateStructured } from '../../../../utils/llm-diagnostics.js';
import { normalizeAtMentionsToBraces } from '../../../../utils/entity-mention.js';
import {
  computeCameraProjection,
  type DirectionIndex,
} from '../spatial-projection.js';

export const ShotFramePromptInputSchema = z.object({
  projectId: z.string().describe('项目唯一标识'),
  clipId: z.string().describe('分幕唯一标识，格式如 c1'),
  shotId: z.string().describe('镜头唯一标识，格式如 c1-01'),
  guideKey: z.string().optional().describe('可选引导帧槽位编号（如 1, 2, 3...，默认 1）'),
  instruction: z.string().optional().describe('创作者对首帧构图/景别/角度的微调诉求'),
});

export type ShotFramePromptInput = z.infer<typeof ShotFramePromptInputSchema>;

export const ShotFramePromptOutputSchema = z.object({
  projectId: z.string(),
  clipId: z.string(),
  shotId: z.string(),
  guideKey: z.string().optional(),
  firstFramePrompt: z.string(),
  targetWallIndex: z.number().optional(),
  includeWallAssets: z.boolean().optional(),
});

export type ShotFramePromptOutput = z.infer<typeof ShotFramePromptOutputSchema>;

const FramePromptGenSchema = z.object({
  spatialReasoning: z
    .string()
    .describe('内部三维推演（不送生图）：写明人物朝向p、机位索引i、正前背景dirs[i]、画外方位dirs[i±1]，以及当前景别下实际可见的方位'),
  firstFramePrompt: z
    .string()
    .describe('最终送生图的纯净电影实拍静态构图提示词（60~120字，出镜角色/场景用 `{实体名}` 标注，拍不到的方位绝不出现）'),
});

function buildFramePromptSystemPrompt(): string {
  return `你是一名电影摄影指导兼 3D 空间坐标转换器，负责把顺时针 4 方位空间结构与当前机位指令转化为纯净、高权重的单镜静态构图提示词（适配 Qwen-Image / character_ref2i 多图参考生图）。

一、内部三维推演（只写入 spatialReasoning 字段，严禁把推演术语抄进 firstFramePrompt）：
场景定妆空间为顺时针 4 元素数组 \`dirs = [0:前方(主地标/定妆视角), 1:右侧, 2:后方(入口), 3:左侧]\`。
1. **先定人物朝向 \`p\`**：从 \`空间站位\` 或 \`镜头事件\` 判定人物面向哪个方位索引 \`p\`（面向主地标 \`p=0\`，右墙 \`p=1\`，背对主地标面向入口 \`p=2\`，左墙 \`p=3\`）。
2. **以 \`p\` 为零点换算机位索引 \`i\`**：背影/过肩 \`i=p\`；正面反打 \`i=(p+2)%4\`；正右侧面（从人物右手侧拍）\`i=(p-1+4)%4\`（人物面朝画右）；正左侧面（从人物左手侧拍）\`i=(p+1)%4\`（人物面朝画左）；右前45° \`i=(p+2.5)%4\`；左前45° \`i=(p+1.5)%4\`。
3. **环形查表**：正前方背景 = \`dirs[i]\`；画左 = \`dirs[(i-1+4)%4]\`；画右 = \`dirs[(i+1)%4]\`；机位背后（严禁入画）= \`dirs[(i+2)%4]\`。

二、可见性过滤（FOV 裁剪铁律 —— 拍不到的字一个都不准写进 firstFramePrompt！）：
- **特写 / 近景（85mm f/1.2）**：**0 个方位入画**。\`firstFramePrompt\` 中绝不出现 \`dirs[0..3]\` 的任何家具门窗，只写“重度奶油虚化背景，无具体家具入画”。
- **常规中景 / 中近景（50mm f/1.4，默认）**：
  - 侧拍/正拍/斜侧：只写正前方背景 \`dirs[i]\` 的极简虚化轮廓，画左 \`dirs[i-1]\` 与画右 \`dirs[i+1]\` 默认在画外不写。
  - **180° 反打（\`i = 2\`）例外**：为对抗 \`0°\` 参考图的左右惯性，除正前方背景 \`dirs[2]\` 外，还须简写 \`画左边缘虚化 <dirs[1] 轮廓>、画右边缘虚化 <dirs[3] 轮廓>\` 以强制左右镜像对调。
- **全景 / 广角 / 明确要求“人与地标同框”（24~35mm）**：才允许在主体之后带出需要同框的画左/画右，且必须限定在画面边缘或 **90° 极窄侧断面**，绝不铺满画面抢主角的戏。

三、firstFramePrompt 输出词序（60~110 字纯净结构，越靠前权重越高）：
1. **景别 + 相对空间的绝对机位旋转指令置顶**（先按轴二算出绝对索引 \`i\`，旋转方向**只由 \`i\` 决定**，绝不跟角色相对左右混淆；人物面朝画左/画右则由轴二决定）：
   - \`i = 0\`：直接写 \`中景，正面平视\` 或 \`后侧过肩平视\`（不写旋转）；
   - \`i = 1\`（镜头看向空间 \`dirs[1]\`）：**一律写 \`将镜头向左旋转90度\`**（再接人物 \`正侧面，面朝画右/画左\`）；
   - \`i = 2\`（镜头看向空间 \`dirs[2]\`）：**一律写 \`180度反打，与参考图左右完全镜像对调\`**；
   - \`i = 3\`（镜头看向空间 \`dirs[3]\`）：**一律写 \`将镜头向右旋转90度\`**（再接人物 \`正侧面，面朝画右/画左\`）；
   - 半格斜角（如 \`i = 1.5 / 2.5\`）：写 \`右前侧平视\` / \`左前侧平视\`。
2. **主体人物 + 动作 + 贴地/手持道具**：只写 \`{角色名}\` + 朝向 + 静态姿势动作 + 精确交互道具形态（如圆形低矮贴地黑铁火盆内只有灰烬无蜡烛）；**严禁写被身体遮挡在另一侧的手臂细节**，也**严禁重复写发型、衣着颜色、随身饰物（如红绳铜铃）等外貌细节**（外貌已由 \`{角色名}\` 参考图自动锁定）。
3. **当前可见背景（已按第二条过滤）+ 浅景深 + 对位光源词**：只写当前景别拍得到的背景，且**只用极简虚化轮廓词**（如 \`背景为虚化的白墙与纸人轮廓\`，**禁止展开“竹篾骨架、朱红褪色、铜锈斑驳”等细节修饰词**，防止模型按文本重画新造型），附带 \`50mm f/1.4 浅景深\` 与**按机位对齐的纯光源方向词（正右侧拍光源在画外右侧、正左侧拍在画外左侧、反打在画外前下方；严禁出现“画外白烛/画外灵桌”等实体名词，也严禁写“摇晃/飘动”等动态词）**；不拍门窗时严禁写“门缝/窗外/月光”。
4. **一致性锁定（只锁材质色调，严禁锁空间结构）**：
   - 中景/全景（\`includeWallAssets=true\`）固定收尾：\`保持 {角色名} 外貌服装一致，保持 {场景名} 材质与光影色调一致。\`
   - 特写/近景（\`includeWallAssets=false\`）固定收尾：**不写 \`{场景名}\`**（避免挂载 \`0°\` 场景正面参考图导致遗像/主地标贴到人物背后），只写 \`保持 {角色名} 外貌服装一致，暗调室内光影色调统一，重度奶油虚化背景。\`（严禁出现“保持空间结构/陈设位置不变”等词）。`;
}

const SpatialIntentSchema = z.object({
  subjectFacingIndex: z
    .number()
    .int()
    .min(0)
    .max(3)
    .describe('被拍主体当前面向的空间方位索引：0=前方，1=右侧，2=后方，3=左侧'),
  relativeCameraAngleDeg: z
    .number()
    .describe('机位相对于被拍主体的角度 [0,360)：0=背后同向/过肩，45=右后侧，90=正右侧拍，135=右前侧，180=正面反打，225=左前侧，270=正左侧拍，315=左后侧'),
  shotSize: z
    .enum(['closeup', 'medium', 'wide'])
    .describe('景别分级：closeup=特写/近景(85mm)，medium=中景/中近景(50mm)，wide=全景/远景/广角(24~35mm)'),
});

const SpatialIntentStepOutputSchema = ShotFramePromptInputSchema.extend({
  subjectFacingIndex: z.number().int().min(0).max(3),
  relativeCameraAngleDeg: z.number(),
  shotSize: z.enum(['closeup', 'medium', 'wide']),
});

const extractSpatialIntentStep = createStep({
  id: 'extract-spatial-intent-step',
  description: 'Step 1：LLM 仅做语义抽取，提取主体朝向索引、相对机位角与景别分级',
  inputSchema: ShotFramePromptInputSchema,
  outputSchema: SpatialIntentStepOutputSchema,
  execute: async (context: any) => {
    const ctx = (context as any) || {};
    const input = (ctx.inputData || ctx || {}) as ShotFramePromptInput;
    const store = ProjectStore.getInstance();
    const abortSignal = (input as any)?.abortSignal || (input as any)?._context?.abortSignal;

    const filmSpec = store.getArtifact<any>(input.projectId, 'film_spec') || { clips: [] };
    const currentClip = (filmSpec.clips || []).find((c: any) => c.clipId === input.clipId);
    if (!currentClip) {
      throw new Error(`[ShotFramePromptTool] 未在项目 [${input.projectId}] 中找到分幕 [${input.clipId}]`);
    }
    const targetShot = (currentClip.shots || []).find((s: any) => s.shotId === input.shotId);
    if (!targetShot) {
      throw new Error(`[ShotFramePromptTool] 未在分幕 [${input.clipId}] 中找到镜头 [${input.shotId}]`);
    }

    const lookdevEntities = store.getArtifact<any>(input.projectId, 'lookdev_entities') || {};
    const locName = String(targetShot.location || currentClip.location || '').trim();
    const allLocs = Array.isArray(lookdevEntities.locations) ? lookdevEntities.locations : [];
    const locId = targetShot.locationId || currentClip.locationId;
    const matchedLoc = allLocs.find(
      (l: any) =>
        (locId && (l.locationId === locId || l.id === locId)) ||
        (locName && l.name?.trim() === locName)
    );
    const locSpatialLayout = formatSpatialLayoutText(
      matchedLoc?.spatialLayout || matchedLoc?.promptZh || matchedLoc?.atmosphere || ''
    );

    const guideKey = String(input.guideKey || '1').trim() || '1';
    const isTail = guideKey.startsWith('tail_');
    const rawNum = isTail ? guideKey.slice(5) : guideKey;
    const guideIndex = Math.max(1, parseInt(rawNum, 10) || 1);
    const fullVideoPrompt = String(targetShot.videoPrompt || '');
    const spatialStagingMatch = fullVideoPrompt.match(/空间站位[：:]\s*([^\n]+)/);
    const spatialStaging = spatialStagingMatch ? spatialStagingMatch[1].trim() : '';

    const shotSegments = fullVideoPrompt
      .split(/(?=镜头\d+[：:])/)
      .filter((seg) => /^镜头\d+[：:]/.test(seg.trim()));
    const focusedSegment = shotSegments[guideIndex - 1] || fullVideoPrompt;
    const cameraBeats = focusedSegment
      .split(/(?=\[机位[^\]]*\])/)
      .filter((b) => /^\[机位/.test(b.trim()));
    const focusedBeat =
      cameraBeats.length > 0
        ? (isTail ? cameraBeats[cameraBeats.length - 1] : cameraBeats[0]).trim()
        : focusedSegment;

    const extractorAgent = new Agent({
      id: 'shot-spatial-intent-extractor',
      name: 'shot-spatial-intent-extractor',
      instructions: `你是一个电影空间语义解析器，只负责把自然语言分镜拆成 3 个结构化物理参数，不要做任何提示词改写：
1. subjectFacingIndex (0|1|2|3)：对照场景 4 方位数组 [0:前方, 1:右侧, 2:后方, 3:左侧]，判断被拍主体当前面向哪个方位（若未说明转身则默认 0）。
2. relativeCameraAngleDeg (0..359)：机位相对于“被拍主体自身”的角度：0=背后同向/过肩、45=右后侧、90=正右侧拍、135=右前侧、180=正面反打、225=左前侧、270=正左侧拍、315=左后侧。
3. shotSize ('closeup'|'medium'|'wide')：特写/近景(85mm)=closeup，中景/中近景(50mm)=medium，全景/远景/广角(24~35mm)=wide。`,
      model: LLMProvider.getModel(),
    });

    const extractPrompt = [
      locSpatialLayout ? `场景四方位空间结构：\n${locSpatialLayout.slice(0, 320)}` : '',
      spatialStaging ? `空间站位：${spatialStaging}` : '',
      `镜头景别/机位字段：${[targetShot.cameraFraming, targetShot.cameraAngle].filter(Boolean).join(' / ') || '未指定'}`,
      focusedBeat ? `当前机位描述：${focusedBeat}` : '',
      input.instruction ? `创作者指令（最高优先级）：${input.instruction}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const extracted = (await generateStructured({
      agent: extractorAgent,
      schema: SpatialIntentSchema,
      prompt: extractPrompt,
      stage: 'film-tool',
      step: 'shot-spatial-intent-extract',
      label: `空间语义提取·${input.shotId}`,
      maxTokens: 1024,
      abortSignal,
    })) as z.infer<typeof SpatialIntentSchema>;

    return {
      ...input,
      subjectFacingIndex: extracted.subjectFacingIndex,
      relativeCameraAngleDeg: extracted.relativeCameraAngleDeg,
      shotSize: extracted.shotSize,
    };
  },
});

const composeFramePromptStep = createStep({
  id: 'compose-frame-prompt-step',
  description: 'Step 2：确定性物理计算方位与可见墙面资源，并推演纯净首帧构图提示词',
  inputSchema: SpatialIntentStepOutputSchema,
  outputSchema: ShotFramePromptOutputSchema,
  execute: async (context: any) => {
    const ctx = (context as any) || {};
    const input = (ctx.inputData || ctx || {}) as z.infer<typeof SpatialIntentStepOutputSchema>;
    const store = ProjectStore.getInstance();
    const abortSignal = (input as any)?.abortSignal || (input as any)?._context?.abortSignal;

    const filmSpec = store.getArtifact<any>(input.projectId, 'film_spec') || { clips: [] };
    const currentClip = (filmSpec.clips || []).find((c: any) => c.clipId === input.clipId);
    const targetShot = (currentClip?.shots || []).find((s: any) => s.shotId === input.shotId);
    if (!currentClip || !targetShot) {
      throw new Error(`[ShotFramePromptTool] 未找到分幕 [${input.clipId}] 或镜头 [${input.shotId}]`);
    }

    const lookdevEntities = store.getArtifact<any>(input.projectId, 'lookdev_entities') || {};
    const allChars = Array.isArray(lookdevEntities.characters) ? lookdevEntities.characters : [];
    const shotCharIds: string[] = Array.isArray(targetShot.characters) ? targetShot.characters : [];
    const chars = shotCharIds.length > 0
      ? allChars.filter((c: any) => shotCharIds.includes(c.id || c.characterId || c.name))
      : allChars;

    const locName = String(targetShot.location || currentClip.location || '').trim();
    const allLocs = Array.isArray(lookdevEntities.locations) ? lookdevEntities.locations : [];
    const locId = targetShot.locationId || currentClip.locationId;
    const matchedLoc = allLocs.find(
      (l: any) =>
        (locId && (l.locationId === locId || l.id === locId)) ||
        (locName && l.name?.trim() === locName)
    );
    const locSpatialLayout = formatSpatialLayoutText(
      matchedLoc?.spatialLayout || matchedLoc?.promptZh || matchedLoc?.atmosphere || ''
    );

    const artStyle = String(lookdevEntities.artStyle || '').trim();
    const envLock = currentClip.shootingScript?.environmentLock;
    const lightingHint = envLock?.lightingDirective?.instruction || envLock?.lightingDirective || '';

    const guideKey = String(input.guideKey || '1').trim() || '1';
    const isTail = guideKey.startsWith('tail_');
    const rawNum = isTail ? guideKey.slice(5) : guideKey;
    const guideIndex = Math.max(1, parseInt(rawNum, 10) || 1);
    const fullVideoPrompt = String(targetShot.videoPrompt || '');
    const spatialStagingMatch = fullVideoPrompt.match(/空间站位[：:]\s*([^\n]+)/);
    const spatialStaging = spatialStagingMatch ? spatialStagingMatch[1].trim() : '';

    const shotSegments = fullVideoPrompt
      .split(/(?=镜头\d+[：:])/)
      .filter((seg) => /^镜头\d+[：:]/.test(seg.trim()));
    const focusedSegment = shotSegments[guideIndex - 1] || fullVideoPrompt;
    const cameraBeats = focusedSegment
      .split(/(?=\[机位[^\]]*\])/)
      .filter((b) => /^\[机位/.test(b.trim()));
    const focusedBeat =
      cameraBeats.length > 0
        ? (isTail ? cameraBeats[cameraBeats.length - 1] : cameraBeats[0]).trim()
        : focusedSegment;

    const frameRoleText = isTail
      ? `第 ${guideIndex} 处尾帧引导（槽位 @尾帧图${guideIndex}）推演收尾定格静态构图提示词（只写该机位结束瞬间的静态姿态、落点、景别、机位与光影，不写连续动作过程）`
      : `第 ${guideIndex} 处引导帧（槽位 @首帧图${guideIndex}）推演起幅静态构图提示词（只写首机位起幅第0秒的静态画面）`;

    const charSummaries =
      chars
        .map((c: any) => `{${c.name}}`)
        .join('、') || '按剧情角色';

    const rawSpatialArr = Array.isArray(matchedLoc?.spatialLayout) ? matchedLoc.spatialLayout : null;
    const rawSpatialImages = Array.isArray(matchedLoc?.spatialImages) ? matchedLoc.spatialImages : null;
    const projection = computeCameraProjection({
      subjectFacing: input.subjectFacingIndex as DirectionIndex,
      relativeCameraAngleDeg: input.relativeCameraAngleDeg,
      shotSize: input.shotSize,
      spatialLayout: rawSpatialArr,
      spatialImages: rawSpatialImages,
    });
    const projectionLockText = [
      `【物理空间计算锁定（程序已算死，严禁自行篡改）】`,
      `- 主体朝向索引 p = ${projection.subjectFacing}；相对机位角 = ${projection.relativeCameraAngleDeg}°；绝对目标墙索引 i = ${projection.targetWallIndex}`,
      `- 开头景别与机位指令必须采用：${projection.rotationInstruction ? projection.rotationInstruction : '直接以景别开头，不写任何旋转词'}`,
      `- 人物画面朝向必须为：${projection.screenFacingText}`,
      `- 画外主光源方向必须为：${projection.lightDirectionHint}`,
      projection.includeWallAssets
        ? `- 本镜允许入画的背景墙面（仅写极简虚化轮廓，未列出的墙严禁写入）：${
            projection.visibleWallDescriptions
              .map((w) => `[${w.role === 'center' ? '正后方背景' : w.role === 'left' ? '画左边缘' : '画右边缘'} dirs[${w.index}]]: ${w.text || `方位${w.index}`}`)
              .join('；')
          }`
        : `- 本镜为近景/特写（includeWallAssets=false）：背景只写“重度奶油虚化背景，无具体家具入画”，dirs[0..3] 一律禁止写入！`,
    ].join('\n');

    const promptText = `请为片段【${targetShot.shotId}${targetShot.title ? ` · ${targetShot.title}` : ''}】的${frameRoleText}：
- 所属场景：${locName ? `{${locName}}` : '沿用主场景'}
${locSpatialLayout ? `- 定妆空间结构（0° 原始定妆图的左右与前后陈设）：${locSpatialLayout.slice(0, 320)}\n` : ''}${projectionLockText}
${artStyle ? `- 全剧画风质感：${artStyle}\n` : ''}${lightingHint ? `- 光影基调：${lightingHint}\n` : ''}${spatialStaging ? `- 空间站位铁律：${spatialStaging}\n` : ''}- 镜头核心事件：${targetShot.sceneSubject || targetShot.description || '自然起幅'}
${focusedBeat ? `- 对应视频机位参考（严格只提取本机位的景别、机位角度与${isTail ? '收尾定格' : '起幅'}瞬间，忽略声音描写与跨机位未来动作）：\n${focusedBeat}\n` : ''}- 出场角色名单与外观锚点：${charSummaries}
${input.instruction ? `- 创作者微调诉求：${input.instruction}\n` : ''}
严格输出符合 FramePromptGenSchema 的 JSON。`;

    const agent = new Agent({
      id: 'shot-frame-prompt-director',
      name: 'shot-frame-prompt-director',
      instructions: buildFramePromptSystemPrompt(),
      model: LLMProvider.getModel(),
    });

    const generated = (await generateStructured({
      agent,
      schema: FramePromptGenSchema,
      prompt: promptText,
      stage: 'film-tool',
      step: 'shot-frame-prompt-generate',
      label: `${isTail ? '尾帧' : '首帧'}构图推演·${input.shotId}`,
      maxTokens: 16384,
      abortSignal,
    })) as { firstFramePrompt?: string };

    let firstFramePrompt = normalizeAtMentionsToBraces(
      String(generated?.firstFramePrompt || '').trim(),
      lookdevEntities
    );
    // 兜底：确保出镜角色名始终带有 {} 实体锚点，避免未加花括号导致参考图脱落
    for (const c of chars) {
      const name = String(c?.name || '').trim();
      if (!name) continue;
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      firstFramePrompt = firstFramePrompt.replace(new RegExp(`(?<!\\{)${escaped}(?!\\})`, 'g'), `{${name}}`);
    }
    if (!firstFramePrompt) {
      throw new Error(`[ShotFramePromptTool] 模型未生成有效的首帧提示词`);
    }

    targetShot.guideFrames = targetShot.guideFrames || {};
    targetShot.guideFrames[guideKey] = {
      ...(targetShot.guideFrames[guideKey] || {}),
      prompt: firstFramePrompt,
      spatialProjection: {
        subjectFacing: projection.subjectFacing,
        relativeCameraAngleDeg: projection.relativeCameraAngleDeg,
        shotSize: projection.shotSize,
        targetWallIndex: projection.targetWallIndex,
        includeWallAssets: projection.includeWallAssets,
        selectedWallImageUrl: projection.selectedWallImageUrl,
        screenFacingText: projection.screenFacingText,
        rotationInstruction: projection.rotationInstruction,
      },
    };
    if (guideKey === '1') {
      targetShot.firstFramePrompt = firstFramePrompt;
    }
    store.setArtifact(input.projectId, 'film_spec', filmSpec);

    return {
      projectId: input.projectId,
      clipId: input.clipId,
      shotId: input.shotId,
      guideKey,
      firstFramePrompt,
      targetWallIndex: projection.targetWallIndex,
      includeWallAssets: projection.includeWallAssets,
    };
  },
});

export class ShotFramePromptTool extends BaseTaskTool<ShotFramePromptInput, ShotFramePromptOutput> {
  public readonly toolName = 'film.shot_frame_prompt';
  public readonly description = '单镜首帧静态构图提示词推演工具，为 AddGuide 首帧驱动模式生成适配多图参考生图（character_ref2i）的第0帧提示词。';
  public readonly inputSchema = ShotFramePromptInputSchema;
  public readonly outputSchema = ShotFramePromptOutputSchema;

  public override resolveConcurrencyKey(projectIdOrParams: any, maybeInput?: Record<string, any>): string | null {
    const projectId = typeof projectIdOrParams === 'string' ? projectIdOrParams : projectIdOrParams?.projectId;
    const input = typeof projectIdOrParams === 'object' ? projectIdOrParams : maybeInput;
    if (!projectId || !input?.clipId || !input?.shotId) return null;
    return `${projectId}:frame_prompt:${input.clipId}:${input.shotId}`;
  }

  protected buildWorkflow() {
    return createWorkflow({
      id: 'shot-frame-prompt-workflow',
      inputSchema: ShotFramePromptInputSchema,
      outputSchema: ShotFramePromptOutputSchema,
    })
      .then(extractSpatialIntentStep)
      .then(composeFramePromptStep)
      .commit();
  }
}

export const shotFramePromptTool = new ShotFramePromptTool();
