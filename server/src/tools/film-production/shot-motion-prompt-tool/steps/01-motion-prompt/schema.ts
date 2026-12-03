/**
 * tools/film-production/shot-motion-prompt-tool/steps/01-motion-prompt/schema.ts
 * 单镜视频动态与运镜提示词推演契约 (Shot Motion Prompt Contract SSOT)
 */

import { z } from 'zod';
import { VisualDirectiveSchema } from '../../../../../project-store/contracts/film-production/film-spec.js';

export const ShotMotionPromptInputSchema = z.object({
  projectId: z.string().describe('项目唯一标识'),
  clipId: z.string().describe('分幕唯一标识，格式如 c1'),
  shotId: z.string().describe('镜头唯一标识，格式如 c1-01'),
  instruction: z.string().optional().describe('视频动作与运镜个性化诉求'),
  durationSec: z.number().optional().describe('片段目标时长（秒），默认 8'),
  storyOverview: z.string().optional().describe('全剧故事大纲与基调'),
});

export type ShotMotionPromptInput = z.infer<typeof ShotMotionPromptInputSchema>;

export const ShotMotionBeatSchema = z.object({
  timeRange: z
    .string()
    .describe('本机位起止秒数，格式如 0—3.5秒（相邻机位首尾严密衔接，总时长严格等于段落时长）'),
  framing: z
    .string()
    .describe('4~10字极简景别与运镜词（如 中景固定 / 全景固定 / 特写极缓慢推近），严禁加括号补充三脚架/阻尼/焦点说明'),
  inFrameAction: z
    .string()
    .describe(
      '仅描写当前 framing 景别视野内实际可见的物理动作、视线与物理音效/环境声；出镜的清单角色与道具必须保留 `{实体名}` 花括号（如 `{角色名}`），未出画的人名勿加（直接写动作主体，禁止以“画框内：”作为开头；严禁写入超出景别范围的肢体部位或无词义人声）'
    ),
  dialogue: z
    .string()
    .optional()
    .describe('可选：本机位内角色台词，格式为 `{角色名}用<4~8字声色语气>说道：“台词内容”`；本机位无台词时留空'),
});

export type ShotMotionBeat = z.infer<typeof ShotMotionBeatSchema>;

export const ShotMotionPlanSchema = z.object({
  staging: z
    .string()
    .describe(
      '50~80字极简站位（1~2句话）：只写所在场景、出场人物与关键道具的初始位置、朝向与主光源方向（严格服从空间平面方位锁，严禁复述墙面/家具等静态陈设；不带“人物站位：”前缀；出镜资产用 {实体名}）'
    ),
  beats: z
    .array(ShotMotionBeatSchema)
    .min(1)
    .max(3)
    .describe('扁平单层 2~3 个机位时间轴（单机位原则上 ≥ 3 秒，严禁嵌套外层镜头标题）'),
  hasDialogue: z.boolean().describe('本段视频是否包含任何角色台词或旁白'),
  motionDirective: VisualDirectiveSchema.optional().describe('运镜方式指令'),
  dynamicDirective: VisualDirectiveSchema.optional().describe('动态幅度指令'),
  focusDirective: VisualDirectiveSchema.optional().describe('焦点跟踪指令'),
});

export type ShotMotionPlan = z.infer<typeof ShotMotionPlanSchema>;

/** 同场景连续承接方案：站位、姿态与朝向已由前序参考图锁定，移除 staging 槽位 */
export const ShotMotionContinuityPlanSchema = ShotMotionPlanSchema.omit({ staging: true });

export type ShotMotionContinuityPlan = z.infer<typeof ShotMotionContinuityPlanSchema>;

/**
 * 从前序片段视频提示词中仅提取最后一个 `[机位...]` 段落（含其紧跟台词），
 * 用于承接人物末尾瞬态姿态与站位，彻底阻断前序首段旧场景陈设向下游污染。
 */
export function extractLastCameraBeat(videoPrompt?: string): string {
  const text = String(videoPrompt || '').trim();
  if (!text) return '';
  const matches = Array.from(text.matchAll(/\[机位[^\]]*\]/g));
  if (matches.length === 0) return text;
  const lastIdx = matches[matches.length - 1].index ?? 0;
  return text
    .slice(lastIdx)
    .replace(/\n音频要求：[^\n]*$/m, '')
    .trim();
}

/**
 * 将结构化分槽输出确定性拼装为 H3 Ref2V 可读且所见即所得的 `videoPrompt`。
 */
export function assembleShotVideoPrompt(plan: Partial<ShotMotionPlan>): string {
  const rawStaging = String(plan.staging || '')
    .trim()
    .replace(/^人物站位[：:]\s*/, '');
  const beats = Array.isArray(plan.beats) ? plan.beats : [];
  if (!rawStaging && beats.length === 0) return '';

  const lines: string[] = [];
  if (rawStaging) {
    lines.push(`人物站位：${rawStaging}`);
  }

  let anyDialogue = Boolean(plan.hasDialogue);
  beats.forEach((beat, idx) => {
    const timeRange = String(beat.timeRange || '')
      .trim()
      .replace(/^\[|\]$/g, '');
    const framing = String(beat.framing || '')
      .trim()
      .replace(/^\[|\]$/g, '');
    const action = String(beat.inFrameAction || '').trim();
    const headerParts = [`机位${idx + 1}`, timeRange, framing].filter(Boolean);
    if (action) {
      lines.push(`[${headerParts.join('·')}]：${action}`);
    }
    const dialogue = String(beat.dialogue || '').trim();
    if (dialogue) {
      anyDialogue = true;
      lines.push(dialogue);
    }
  });

  if (!anyDialogue) {
    lines.push('音频要求：全片无对白、无人声说话，仅保留纯环境音与物理拟音。');
  }

  return lines.join('\n');
}

export const ShotMotionPromptOutputSchema = z.object({
  projectId: z.string().describe('项目唯一标识'),
  clipId: z.string().describe('分幕唯一标识'),
  shotId: z.string().describe('镜头唯一标识'),
  videoPrompt: z.string().describe('适配 H3 Ref2V 的「人物站位：...」+ 时间戳多机位视频提示词（总时长严格等于段落时长，严禁静态画质废话与旧版起幅套话）'),
  motionDirective: VisualDirectiveSchema.optional().describe('运镜方式指令'),
  dynamicDirective: VisualDirectiveSchema.optional().describe('动态幅度指令'),
  focusDirective: VisualDirectiveSchema.optional().describe('焦点跟踪指令'),
});

export type ShotMotionPromptOutput = z.infer<typeof ShotMotionPromptOutputSchema>;
