/**
 * tools/film-production/shot-motion-prompt-tool/steps/01-motion-prompt/schema.ts
 * 单镜视频动态与运镜提示词推演契约 (Shot Motion Prompt Contract SSOT)
 */

import { z } from 'zod';
import { VisualDirectiveSchema } from '../../../../../../project-store/contracts/film-production/film-spec.js';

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
  timeRange: z.string().describe('起止秒数，如 0—2秒 / 2—6秒（相邻机位严密衔接，按戏剧节拍非对称分配）'),
  framing: z.string().describe('4~8字景别与运镜词，如 特写固定 / 近景微推 / 中全景缓推（相邻机位拉开景别与动静反差）'),
  cameraAngle: z.string().describe('2~6字单一机位视角（单个短词、不含点号），如 右后侧45° / 左前侧45° / 正面 / 俯拍 / 正侧面'),
  reverseBg: z.string().optional().describe('拍人物正面或反打时必填2~6字背后参照物（须与人物背对物一致，如 暗部木门），背影/俯拍/大特写留空'),
  bgBlur: z.boolean().optional().describe('是否采用浅景深虚化背景（大角度侧拍、反打或特写/近景设为 true；需清晰交代空间与地标的中/全景设为 false）'),
  focusSubject: z.string().describe('4~12字唯一视觉焦点，只写单个主体或单一部位动作'),
  inFrameAction: z
    .string()
    .describe('围绕 focusSubject 的 1~2 句单次画面动作、明确收尾静止态与物理拟音（25~55字，出镜资产保留 `{实体名}`，不以“画框内：”开头）'),
  dialogue: z.string().optional().describe('可选台词：`{角色名}用<声色语气>说道：“台词”`；无台词留空'),
});

export type ShotMotionBeat = z.infer<typeof ShotMotionBeatSchema>;

export const ShotMotionShotGroupSchema = z.object({
  timeRange: z.string().describe('本镜头起止秒数，如 0—2秒 或 2—6秒'),
  durationSec: z.number().describe('本镜头持续秒数，如 2 或 4（支持非对称节奏）'),
  cameraBeats: z.array(ShotMotionBeatSchema).min(1).max(2).describe('1~2 个机位动作'),
});

export type ShotMotionShotGroup = z.infer<typeof ShotMotionShotGroupSchema>;

export const SpatialEntrySchema = z.object({
  name: z
    .string()
    .describe('人物或变动/交互物件名称（出镜角色用 `{角色名}`，普通物件不加花括号；更新已有项时必须沿用原名称）'),
  position: z
    .string()
    .describe('相对场景的具体位置、放置平面与姿态/朝向（如 木桌前坐姿、面朝桌面 / 桌右前侧地面）；离场移除时可留空'),
  removed: z.boolean().optional().describe('可选：当该人物离场或物件被收起/移出画面时设为 true'),
});

export type SpatialEntry = z.infer<typeof SpatialEntrySchema>;

export interface SpatialState {
  location?: string;
  lighting?: string;
  entries: Array<{ name: string; position: string }>;
}

/** 归一化 KV 键名（剥离花括号与首尾空白），防止 `{角色A}` 与 `角色A` 重复成两条 */
function normalizeSpatialKey(name: string): string {
  return String(name || '')
    .trim()
    .replace(/^\{|\}$/g, '')
    .trim();
}

/**
 * 确定性合并场内空间状态表（KV Map Merge）：
 * 同场景续镜继承上一镜全部条目，按名称覆盖变动项，removed=true 或空 position 删除该条目。
 */
export function mergeSpatialState(
  base: SpatialState | undefined,
  updates: SpatialEntry[] | undefined,
  fallback?: { location?: string; lighting?: string }
): SpatialState {
  const orderedKeys: string[] = [];
  const map = new Map<string, { name: string; position: string }>();

  for (const item of base?.entries || []) {
    const key = normalizeSpatialKey(item.name);
    const pos = String(item.position || '').trim();
    if (!key || !pos) continue;
    if (!map.has(key)) orderedKeys.push(key);
    map.set(key, { name: item.name.trim(), position: pos });
  }

  for (const upd of updates || []) {
    const key = normalizeSpatialKey(upd.name);
    if (!key) continue;
    const pos = String(upd.position || '').trim();
    if (upd.removed || !pos) {
      map.delete(key);
      continue;
    }
    const existing = map.get(key);
    if (!existing) orderedKeys.push(key);
    // 若旧名称带 `{}` 而新更新忘了带 `{}`，保留带 `{}` 的规范名
    const preferredName =
      upd.name.trim().startsWith('{') || !existing?.name.startsWith('{')
        ? upd.name.trim()
        : existing.name;
    map.set(key, { name: preferredName, position: pos });
  }

  const entries = orderedKeys
    .map((k) => map.get(k))
    .filter((v): v is { name: string; position: string } => Boolean(v));

  return {
    location: base?.location || fallback?.location || undefined,
    lighting: fallback?.lighting?.trim() || base?.lighting || undefined,
    entries,
  };
}

const POSITION_VERB_PREFIX_RE =
  /^(?:位于|在|跪|立|坐|躺|卧|靠|置|摆|放|挂|悬|停|倒|斜|贴|压|持|握|正|背|面|蹲|站|伏|趴|系|戴|佩|缠|拴|盛|燃|夹|塞|插)/;

/** 将结构化 KV 空间状态表确定性渲染为自然中文（供「空间站位：...」使用） */
export function formatSpatialStateToText(state: SpatialState | undefined): string {
  if (!state) return '';
  const loc = String(state.location || '').trim();
  const locPrefix = loc ? (loc.startsWith('{') ? `${loc}内，` : `{${loc}}内，`) : '';
  const entryParts = (state.entries || [])
    .map((e) => {
      const n = String(e.name || '').trim();
      const p = String(e.position || '').trim().replace(/[。；;]+$/, '');
      if (!n || !p) return '';
      const plainN = n.replace(/^\{|\}$/g, '');
      if (plainN && p.includes(plainN)) return p;
      return POSITION_VERB_PREFIX_RE.test(p) ? `${n}${p}` : `${n}位于${p}`;
    })
    .filter(Boolean);
  const light = String(state.lighting || '').trim().replace(/[。；;]+$/, '');
  const body = [...entryParts, light].filter(Boolean).join('；');
  if (!body) return locPrefix.replace(/，$/, '');
  return `${locPrefix}${body}。`;
}

export const ShotMotionPlanSchema = z.object({
  durationSec: z
    .number()
    .int()
    .min(4)
    .max(15)
    .describe('本段自主决定的紧凑总时长（4~15秒整数，须严格等于各镜头 durationSec 之和）'),
  lighting: z.string().describe('10~25字场景主光源方向与光质，如 侧窗冷光斜射 / 桌上暖黄硬光自下而上投射'),
  initialBlocking: z
    .array(SpatialEntrySchema)
    .min(1)
    .describe('第0秒静态初始空间站位表（KV）：仅登记出场人物与独立放置在场景中的物件（随身佩戴/手持物直接写入人物条目内不单列），不写未动固定建筑'),
  shots: z.array(ShotMotionShotGroupSchema).min(1).max(3).describe('1~3 个「镜头N」分组'),
  endingUpdates: z
    .array(SpatialEntrySchema)
    .optional()
    .describe('本段结束瞬间增量更新表（KV）：仅输出本段位置/状态有变化、新增留场或离场(removed=true)的条目；未变动项不写，更新已有项须沿用原 name'),
  hasDialogue: z.boolean().describe('本段是否包含任何角色台词或旁白'),
});

export type ShotMotionPlan = z.infer<typeof ShotMotionPlanSchema>;

/** 同场景已有上游空间状态表时使用：开场站位与主光直接由上游确定性承接，本轮只输出 shots 与 endingUpdates */
export const ShotMotionNextPlanSchema = ShotMotionPlanSchema.omit({
  lighting: true,
  initialBlocking: true,
});

export type ShotMotionNextPlan = z.infer<typeof ShotMotionNextPlanSchema>;

export const UpstreamEndingStateSchema = z.object({
  lighting: z.string().optional().describe('10~25字主光源方向'),
  entries: z
    .array(SpatialEntrySchema)
    .min(1)
    .describe('该片段结束瞬间场内人物与变动/新增留场物件的 KV 位置表（保留 `{实体名}`，不写未动固定陈设）'),
});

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
export function assembleShotVideoPrompt(
  plan: Partial<ShotMotionPlan> & {
    staging?: string;
    spatialState?: SpatialState;
    location?: string;
    beats?: Array<Partial<ShotMotionBeat>>;
  }
): string {
  const fromSpatial = plan.spatialState
    ? formatSpatialStateToText(plan.spatialState)
    : Array.isArray(plan.initialBlocking) && plan.initialBlocking.length > 0
      ? formatSpatialStateToText(
          mergeSpatialState(undefined, plan.initialBlocking, {
            location: plan.location,
            lighting: plan.lighting,
          })
        )
      : '';
  const rawStaging = String(fromSpatial || plan.staging || '')
    .trim()
    .replace(/^(?:空间站位|人物站位)[：:]\s*/, '');
  const shotGroups = Array.isArray(plan.shots) ? plan.shots : [];
  const beats = Array.isArray(plan.beats) ? plan.beats : [];
  if (!rawStaging && shotGroups.length === 0 && beats.length === 0) return '';

  const sections: string[] = [];
  if (rawStaging) {
    sections.push(`空间站位：${rawStaging}`);
  }

  let anyDialogue = Boolean(plan.hasDialogue);
  const camLetters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let globalCamIdx = 0;

  const formatBeatLines = (beat: Partial<ShotMotionBeat>, label: string): string[] => {
    const out: string[] = [];
    const timeRange = String(beat.timeRange || '')
      .trim()
      .replace(/^\[|\]$/g, '');
    const framing = String(beat.framing || '')
      .trim()
      .replace(/^\[|\]$/g, '');
    const cameraAngle = String(beat.cameraAngle || '')
      .trim()
      .replace(/^\[|\]$/g, '');
    const reverseBg = String(beat.reverseBg || '')
      .trim()
      .replace(/^\[|\]$/g, '');
    const action = String(beat.inFrameAction || '').trim();
    const angleTag =
      cameraAngle && !framing.includes(cameraAngle) && !action.slice(0, 24).includes(cameraAngle)
        ? cameraAngle
        : '';
    const bgTag =
      !beat.bgBlur && reverseBg
        ? reverseBg.startsWith('背景')
          ? reverseBg
          : `背景${reverseBg}`
        : '';
    const blurTag = beat.bgBlur && !/虚化|浅景深/.test(action) ? '浅景深虚化' : '';
    const headerParts = [label, timeRange, framing, angleTag, bgTag, blurTag].filter(Boolean);
    if (action) {
      out.push(`[${headerParts.join('·')}]：${action}`);
    }
    const dialogue = String(beat.dialogue || '').trim();
    if (dialogue) {
      anyDialogue = true;
      out.push(dialogue);
    }
    return out;
  };

  if (shotGroups.length > 0) {
    shotGroups.forEach((grp, gIdx) => {
      const grpBeats = Array.isArray(grp.cameraBeats) ? grp.cameraBeats : [];
      if (grpBeats.length === 0) return;
      const gTime = String(grp.timeRange || '').trim();
      const gDur = Number.isFinite(grp.durationSec) && grp.durationSec > 0 ? `${grp.durationSec}秒` : '';
      const grpLines: string[] = [];
      grpLines.push(
        `镜头${gIdx + 1}：${[gTime, gDur].filter(Boolean).join('，')}（共${grpBeats.length}机位）`
      );
      for (const beat of grpBeats) {
        const letter = camLetters[globalCamIdx] || String(globalCamIdx + 1);
        globalCamIdx += 1;
        grpLines.push(...formatBeatLines(beat, `机位${letter}`));
      }
      sections.push(grpLines.join('\n'));
    });
  } else if (beats.length > 0) {
    const beatLines: string[] = [];
    beats.forEach((beat, idx) => {
      beatLines.push(...formatBeatLines(beat, `机位${idx + 1}`));
    });
    if (beatLines.length > 0) sections.push(beatLines.join('\n'));
  }

  if (!anyDialogue) {
    sections.push('音频要求：全片无对白、画内人物不开口说话。');
  }

  return sections.join('\n\n');
}

export const ShotMotionPromptOutputSchema = z.object({
  projectId: z.string().describe('项目唯一标识'),
  clipId: z.string().describe('分幕唯一标识'),
  shotId: z.string().describe('镜头唯一标识'),
  durationSec: z.number().optional().describe('推演后落盘的片段时长（秒）'),
  videoPrompt: z.string().describe('适配 H3 Ref2V 的「人物站位：...」+ 时间戳多机位视频提示词（总时长严格等于段落时长，严禁静态画质废话与旧版起幅套话）'),
  motionDirective: VisualDirectiveSchema.optional().describe('运镜方式指令'),
  dynamicDirective: VisualDirectiveSchema.optional().describe('动态幅度指令'),
  focusDirective: VisualDirectiveSchema.optional().describe('焦点跟踪指令'),
});

export type ShotMotionPromptOutput = z.infer<typeof ShotMotionPromptOutputSchema>;
