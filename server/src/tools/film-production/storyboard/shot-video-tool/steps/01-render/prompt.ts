/**
 * tools/film-production/shot-video-tool/steps/01-render/prompt.ts
 * 镜头视频动作表演与音效提示词装配 (遵循行业标准与多角色空间锚定语法)
 *
 * 核心设计：
 * 全线采用全能多图参考视频生成 (Ref2V) 契约，剥离任何冗余的静态首帧外壳与抑制性文字，
 * 确保大模型交叉注意力动能充沛，以电影标准自然物理速率驱动多机位动作与运镜。
 */

import type { CinematicShotOrder } from '../../../../../../project-store/contracts/film-production/film-spec.js';

export interface Ref2VEntityPool {
  artStyle?: string;
  characters?: Array<{ characterId?: string; id?: string; name?: string; imageUrl?: string; referenceImageUrl?: string }>;
  locations?: Array<{
    locationId?: string;
    id?: string;
    name?: string;
    imageUrl?: string;
    referenceImageUrl?: string;
    atmosphere?: string;
    promptZh?: string;
  }>;
  items?: Array<{ itemId?: string; id?: string; name?: string; imageUrl?: string; referenceImageUrl?: string }>;
}

export interface ContinuitySceneRef {
  imageUrl: string;
  legend: string;
  kind: 'custom' | 'linked' | 'history';
}

/**
 * 统一解析镜头发往 H3 Ref2V 时的同场景接戏参考帧。
 * 优先级：创作者手选接戏帧（customContinuityFrameUrl） > linked 紧接前序末帧/全景帧 > auto 回溯同场景最近非特写帧。
 * continuityMode === 'detached'（含点「重置成场景图」）或跨场景时返回 null，使用场景母本图。
 */
export function resolveContinuitySceneRef(_params: {
  targetShot: {
    locationId?: string;
    continuityMode?: string;
    customContinuityFrameUrl?: string;
  };
  prevShots?: Array<{
    shotId?: string;
    videoLastFrameUrl?: string;
    videoWideFrameUrl?: string;
    videoPrompt?: string;
    locationId?: string;
  }>;
}): ContinuitySceneRef | null {
  // Ref2V ref_images 仅传入纯净「角色 / 道具 / 场景」定妆图，不再向视频槽位塞入前序视频截图
  return null;
}

export interface CompiledRef2VPromptResult {
  ref2vUrls: string[];
  ref2vLegend: string[];
  hardwarePrompt: string;
  matchedLocName: string;
  matchedLocPicIndex: number;
}

export { normalizeAtMentionsToBraces } from '../../../../../../utils/entity-mention.js';

const TIGHT_OR_OTS_SHOT_RE =
  /(?:大特写|微距|特写|近景|中近景|过肩|推近.{0,8}(?:面部|人脸|脸部|眼睛)|\bCU\b|\bECU\b|\bMCU\b|\bOTS\b)/i;

const WIDE_OR_FULL_SHOT_RE =
  /(?:大远景|远景|大全景|全景|定场|establishing|\bWS\b|\bEWS\b|\bLS\b|\bELS\b)/i;

function parseCameraMidpointSec(header: string): number | null {
  const timeMatch = header.match(/(\d+(?:\.\d+)?)\s*(?:—|–|-|~|到)\s*(\d+(?:\.\d+)?)\s*(?:秒|s\b)/i);
  if (!timeMatch) return null;
  const startSec = parseFloat(timeMatch[1]);
  const endSec = parseFloat(timeMatch[2]);
  if (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec) {
    return Number(((startSec + endSec) / 2).toFixed(2));
  }
  return null;
}

/** 判断一个镜头提示词的最后一个机位是否为特写/近景/过肩（不适合替代完整空间场景母本） */
export function isTightOrOtsFrame(promptText?: string): boolean {
  const prevPrompt = String(promptText || '');
  const lastCamSegment = prevPrompt.split(/\[机位[^\]]*\]/).pop() || '';
  const lastCamHeader = (prevPrompt.match(/\[机位[^\]]*\]/g) || []).pop() || '';
  return TIGHT_OR_OTS_SHOT_RE.test(`${lastCamHeader} ${lastCamSegment.slice(0, 40)}`);
}

/**
 * 若镜头末尾机位为特写/近景/过肩，自动从提示词时间轴 `[机位X·起—止秒·景别]` 中
 * 优先查找最后一个全景/远景机位（保证视角最完整），若无则降级为最后一个非紧景别（中景）机位，
 * 返回其区间中点秒数供 ffmpeg 抽取空间接戏帧；若末尾本身已带完整空间，返回 null（直接用尾帧即可）。
 */
export function findLastWideCameraMidpointSec(videoPrompt?: string): number | null {
  const text = String(videoPrompt || '');
  if (!text || !isTightOrOtsFrame(text)) return null;

  const matches = Array.from(text.matchAll(/\[机位([^\]]*)\]([^\[]*)/g));
  if (matches.length < 2) return null;

  let fallbackMidpoint: number | null = null;
  for (let i = matches.length - 2; i >= 0; i--) {
    const header = matches[i][1] || '';
    const bodyHead = (matches[i][2] || '').slice(0, 40);
    const probe = `${header} ${bodyHead}`;
    if (TIGHT_OR_OTS_SHOT_RE.test(probe)) continue;

    const midpoint = parseCameraMidpointSec(header);
    if (midpoint === null) continue;

    if (WIDE_OR_FULL_SHOT_RE.test(probe)) {
      return midpoint;
    }
    if (fallbackMidpoint === null) {
      fallbackMidpoint = midpoint;
    }
  }
  return fallbackMidpoint;
}

/**
 * Ref2V 多图参考装配与硬件提示词编译器 (Ref2V Hardware Compiler SSOT)：
 * 1. 严格精确解析正文中的 {实体名} 定界符（整串精确查表，零子词误伤、零台词误触发、无 {} 则不绑实体图）；
 * 2. 发往 ComfyUI H3 Ref2V 的 hardwarePrompt 统一剥离 {}；若某道具/场景名意外包含其他角色名子词，
 *    在硬件提示词中将其直接编译为 <Picture N>，彻底阻断底座 Qwen3-VL 文本编码器的词元串味。
 */
export function compileRef2VVideoPrompt(params: {
  rawMotion: string;
  entities?: Ref2VEntityPool | null;
  targetShot: {
    shotId?: string;
    characters?: string[];
    items?: string[];
    locationId?: string;
    location?: string;
    continuityMode?: string;
    customContinuityFrameUrl?: string;
  };
  referenceImageUrl?: string;
  prevShots?: Array<{
    shotId?: string;
    videoLastFrameUrl?: string;
    videoWideFrameUrl?: string;
    videoPrompt?: string;
    locationId?: string;
  }>;
}): CompiledRef2VPromptResult {
  const { rawMotion, entities, targetShot, referenceImageUrl, prevShots } = params;
  const charList = Array.isArray(entities?.characters) ? entities.characters : [];
  const locList = Array.isArray(entities?.locations) ? entities.locations : [];
  const itemList = Array.isArray(entities?.items) ? entities.items : [];

  const ref2vUrls: string[] = [];
  const ref2vLegend: string[] = [];
  const seenRef = new Set<string>();
  let matchedLocName = '';
  let matchedLocPicIndex = 0;

  type BoundEntityKind = 'character' | 'location' | 'item';
  const nameToBinding = new Map<string, { kind: BoundEntityKind; picIdx: number }>();

  const pushRef = (url: string | undefined, label: string): number => {
    const clean = url?.split('?')[0].trim();
    if (!clean) return 0;
    const existingIdx = ref2vUrls.indexOf(clean);
    if (existingIdx >= 0) return existingIdx + 1;
    if (seenRef.has(clean) || ref2vUrls.length >= 9) return 0;
    seenRef.add(clean);
    ref2vUrls.push(clean);
    ref2vLegend.push(`<Picture ${ref2vUrls.length}> ${label}`);
    return ref2vUrls.length;
  };

  const bindCharacter = (ch: any) => {
    if (!ch?.name) return;
    const picIdx = pushRef(ch.imageUrl || ch.referenceImageUrl, `为角色[${ch.name}]外观与服装基准`);
    if (picIdx > 0) nameToBinding.set(ch.name.trim(), { kind: 'character', picIdx });
  };
  const bindLocation = (loc: any) => {
    if (!loc?.name) return;
    const locName = loc.name.trim();
    const picIdx = pushRef(
      loc.imageUrl || loc.referenceImageUrl,
      `为场景[${locName}]空间与陈设基准`
    );
    if (picIdx > 0) {
      nameToBinding.set(locName, { kind: 'location', picIdx });
      if (!matchedLocName) {
        matchedLocName = locName;
        matchedLocPicIndex = picIdx;
      }
    }
  };
  const allCharNames = charList.map((c) => c.name?.trim()).filter((n): n is string => Boolean(n));
  const bindItem = (it: any) => {
    if (!it?.name) return;
    const itemName = it.name.trim();
    // 若道具名意外包含角色名子词，图例中不重复写出该含角色子词的名称，彻底阻断编码器词元串味
    const overlapsChar = allCharNames.some((cName) => itemName !== cName && itemName.includes(cName));
    const label = overlapsChar ? '为独立道具实物外观基准' : `为道具[${itemName}]实物外观基准`;
    const picIdx = pushRef(it.imageUrl || it.referenceImageUrl, label);
    if (picIdx > 0) nameToBinding.set(itemName, { kind: 'item', picIdx });
  };

  if (referenceImageUrl) {
    pushRef(referenceImageUrl, '为起始构图与站位参考');
  }

  // 1. 构建精确查找表（同一名字按 道具 > 角色 > 场景 精确全名匹配）
  const exactByName = new Map<string, { kind: BoundEntityKind; entity: any }>();
  for (const loc of locList) {
    const n = loc.name?.trim();
    if (n) exactByName.set(n, { kind: 'location', entity: loc });
  }
  for (const ch of charList) {
    const n = ch.name?.trim();
    if (n) exactByName.set(n, { kind: 'character', entity: ch });
  }
  for (const it of itemList) {
    const n = it.name?.trim();
    if (n) exactByName.set(n, { kind: 'item', entity: it });
  }

  // 2. 严格精确解析正文中的 {实体名} 标记（不进行无 {} 时的纯文本扫描，杜绝空镜/台词/子词误绑图）
  // 多机位提示词中，道具仅在实际出镜的 `[机位...]` 正文里出现 `{道具名}` 时才绑参考图，
  // 避免仅在「人物站位」带过的静态佩戴道具被强行塞入 ref_images 后在背影镜头里贴错手腕。
  const firstBeatIdx = rawMotion.search(/\[机位[^\]]*\]/);
  const beatOnlyTokens =
    firstBeatIdx >= 0
      ? new Set(
          Array.from(rawMotion.slice(firstBeatIdx).matchAll(/\{([^{}\n]+)\}/g)).map((m) => m[1].trim())
        )
      : null;

  const braceMatches = Array.from(rawMotion.matchAll(/\{([^{}\n]+)\}/g));
  for (const m of braceMatches) {
    const token = m[1].trim();
    const found = exactByName.get(token);
    if (!found) continue;
    if (found.kind === 'character') {
      bindCharacter(found.entity);
    } else if (found.kind === 'location') {
      bindLocation(found.entity);
    } else if (!beatOnlyTokens || beatOnlyTokens.has(token)) {
      bindItem(found.entity);
    }
  }

  // 2.5 场景定妆兜底：镜头明确归属场景（locationId/location）且正文包含全景/中景/室内/站位描写但漏写 {场景名} 全称时，
  //     始终自动补绑场景定妆图保底全屋空间结构（绝不被接戏帧顶掉）
  if (matchedLocPicIndex === 0 && (targetShot.locationId || targetShot.location)) {
    const hasWideOrEnvContext = /(?:空间站位|人物站位|大远景|远景|大全景|全景|中景|背景|全屋|屋内|室内)/i.test(rawMotion);
    if (hasWideOrEnvContext) {
      const fallbackLoc = locList.find(
        (l: any) =>
          (targetShot.locationId &&
            (l.locationId === targetShot.locationId || l.id === targetShot.locationId)) ||
          (targetShot.location && l.name?.trim() === targetShot.location.trim())
      );
      if (fallbackLoc) {
        bindLocation(fallbackLoc);
      }
    }
  }

  // 3. 编译发往 ComfyUI H3 Ref2V 的硬件正文：剥离 {}；剔除 UI 首帧锚点标记 {首帧图}；若道具/场景名含其他角色子词，直接替换为 <Picture N>
  const boundCharNames = Array.from(nameToBinding.entries())
    .filter(([, b]) => b.kind === 'character')
    .map(([name]) => name);

  const cleanedRawMotion = rawMotion
    .replace(/(?:^|\n)[ \t]*\{(?:首|尾)帧图\d*\}[ \t]*(?=\n|$)/g, '')
    .replace(/\{(?:首|尾)帧图\d*\}[ \t]*/g, '');

  const compiledBody = cleanedRawMotion.replace(/\{([^{}\n]+)\}/g, (_full, inner: string) => {
    const token = inner.trim();
    const binding = nameToBinding.get(token);
    if (
      binding &&
      binding.kind !== 'character' &&
      boundCharNames.some((cName) => cName && token !== cName && token.includes(cName))
    ) {
      return `<Picture ${binding.picIdx}>`;
    }
    return token;
  });

  const baseHardwarePrompt = formatVideoMotionPrompt(compiledBody, false, undefined, true);
  const legendLine = ref2vLegend.length > 0 ? `${ref2vLegend.join('；')}。\n` : '';
  const hardwarePrompt = `${legendLine}${baseHardwarePrompt}`;

  return {
    ref2vUrls,
    ref2vLegend,
    hardwarePrompt,
    matchedLocName,
    matchedLocPicIndex,
  };
}

/**
 * 影视工业级 Ref2V 纯净动词流装配 (High-Dynamics Clean Motion SSOT)
 * 全链路读写规范 {实体名} 语义文本；发往硬件底座前自动剥离残留符号，释放大模型物理动能。
 */
export function formatVideoMotionPrompt(
  rawMotion: string,
  hasLastFrame = false,
  _entities?: any,
  isRef2V = false
): string {
  let cleanMotion = (rawMotion || '').trim();

  // 1. 容错转译历史遗留的 @首帧 符号为起点动能语义
  cleanMotion = cleanMotion.replace(/[@＠](?:frame_0|first_frame|首帧)/g, '首帧画面定格状态');

  // 2. 剥离任何残留的 @ 与 {} 定界符，保留纯净物理名称（杜绝特殊符号干扰扩散注意力）
  cleanMotion = cleanMotion
    .replace(/\{([^{}\n]+)\}/g, '$1')
    .replace(/[@＠]([\u4e00-\u9fa5_a-zA-Z0-9]+)/g, '$1')
    .replace(/[@＠]/g, '');

  // 2.5 Ref2V 全能参考直出模式：无静态首帧，直接输出纯净动作与运镜指令，不强加“以首帧定格为起点”外壳
  if (isRef2V) {
    return cleanMotion.endsWith('。') ? cleanMotion : `${cleanMotion}。`;
  }

  // 3. 剥离冗余八股前缀与空洞尾缀，只保留干脆的动作、运镜与声音指令
  cleanMotion = cleanMotion.replace(/^(?:从首帧|以首帧|从起幅|以起幅)[^：:]*[：:]\s*/, '').trim();
  const withPeriod = cleanMotion.endsWith('。') ? cleanMotion : `${cleanMotion}。`;

  if (hasLastFrame) {
    return `平稳过渡至尾帧：${withPeriod}`;
  }
  return withPeriod;
}

export function buildShotCinematographyPrompt(shot: CinematicShotOrder): {
  videoPrompt: string;
  audioPrompt: string;
} {
  const baseMotion =
    shot.videoPrompt || `${shot.cameraMovement || '中速稳健运镜'}, 保持既定风格与主体状态，动作连贯`;
  const hasLast = Boolean(shot.lastFrameImageUrl || (shot as any).lastFrameUrl);
  const videoPrompt = formatVideoMotionPrompt(baseMotion, hasLast);
  const audioPrompt = shot.audioPrompt?.trim() || (shot as any).audioAmbience?.trim() || '';
  return { videoPrompt, audioPrompt };
}
