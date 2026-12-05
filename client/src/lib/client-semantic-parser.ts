/**
 * client/src/lib/client-semantic-parser.ts
 * 客户端通用语义解析器 (Client Semantic Mention & View Resolver SSOT)
 *
 * 核心职责：
 * 1. 词法分词与长词优先匹配：扫描纯净剧本正文，精准命中角色/场景/道具法定全名；
 * 2. 视图层投影转换：将纯文本投影为带「@」的高亮 Mention 胶囊与 Tiptap 富文本 AST；
 * 3. 存储/展示分离：服务端与全链路统一使用 {实体名}，客户端展示与编辑统一投影为 @实体名；创作者输入 @ 选资产，提交时经 toStorageText 自动规约为 {实体名}；
 * 4. 彻底解耦：客户端拥有完全自治的视觉表现与超链 Hover 关联，绝不污染底层数据。
 */

export interface MentionEntityItem {
  id: string;
  name: string;
  type: 'character' | 'location' | 'item' | 'guide';
  typeLabel: string;
  identity?: string;
  imageUrl?: string;
  promptZh?: string;
  spatialLayout?: string;
}

export interface EntityContainer {
  characters?: any[];
  locations?: any[];
  items?: any[];
  guides?: Array<{
    id?: string;
    name: string;
    imageUrl?: string;
    promptZh?: string;
    identity?: string;
  }>;
  [key: string]: any;
}

export interface ParsedSegment {
  type: 'text' | 'entity';
  content: string;
  entity?: MentionEntityItem;
}

/**
 * 1. 扁平化提取实体清单并按名称长度降序排列（确保长词优先匹配，如“老宅正厅”优先于“老宅”）
 */
export function extractSortedEntities(entities?: EntityContainer | null): MentionEntityItem[] {
  if (!entities) return [];
  const list: MentionEntityItem[] = [];

  // 1. 角色
  if (Array.isArray(entities.characters)) {
    for (const c of entities.characters) {
      const id = c.characterId || c.id;
      const name = c.name?.trim();
      if (id && name) {
        list.push({
          id,
          name,
          type: 'character',
          typeLabel: '角色',
          identity: c.identity || c.role || c.appearanceSummary,
          imageUrl: c.imageUrl || c.referenceImageUrl,
          promptZh: c.promptZh,
        });
      }
    }
  }

  // 2. 场景
  if (Array.isArray(entities.locations)) {
    for (const l of entities.locations) {
      const id = l.locationId || l.id;
      const name = l.name?.trim();
      if (id && name) {
        list.push({
          id,
          name,
          type: 'location',
          typeLabel: '场景',
          identity: l.identity || l.atmosphere,
          imageUrl: l.imageUrl || l.referenceImageUrl,
          promptZh: l.promptZh,
          spatialLayout: Array.isArray(l.spatialLayout)
            ? l.spatialLayout
                .slice(0, 4)
                .map((s: any, idx: number) => `${['前', '右', '后', '左'][idx]}:${String(s || '').trim()}`)
                .filter((x: string) => !x.endsWith(':'))
                .join(' | ')
            : l.spatialLayout,
        });
      }
    }
  }

  // 3. 道具
  if (Array.isArray(entities.items)) {
    for (const it of entities.items) {
      const id = it.itemId || it.id;
      const name = it.name?.trim();
      if (id && name) {
        list.push({
          id,
          name,
          type: 'item',
          typeLabel: '道具',
          identity: it.identity || it.functionDescription || it.appearanceSummary,
          imageUrl: it.imageUrl || it.referenceImageUrl,
          promptZh: it.promptZh,
        });
      }
    }
  }

  // 4. 首/尾帧引导图（AddGuide）
  if (Array.isArray(entities.guides)) {
    for (const g of entities.guides) {
      const id = g.id || 'shot_guide';
      const name = g.name?.trim();
      if (id && name) {
        const isTail = id.startsWith('shot_tail_guide_') || name.startsWith('尾帧图');
        const labelShort = isTail ? '尾帧' : '首帧';
        list.push({
          id,
          name,
          type: 'guide',
          typeLabel: g.imageUrl ? `${labelShort}已出` : `${labelShort}空`,
          identity:
            g.identity ||
            (g.imageUrl ? `点击预览或重抽${labelShort}` : `点击生成${labelShort}图`),
          imageUrl: g.imageUrl,
          promptZh: g.promptZh,
        });
      }
    }
  }

  // 按名称长度降序排列
  return list.sort((a, b) => b.name.length - a.name.length);
}

/** 转义实体名并按长名优先拼接为正则分支 */
function buildNameAlternation(sorted: MentionEntityItem[]): string {
  return sorted.map((e) => e.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
}

/**
 * 构造实体标记匹配正则：
 * 严格只匹配显式标记（{实体名} 或 @实体名），绝不对无标记的纯文本做盲扫降级，
 * 确保空镜提及、台词口述以及用户手动删除最后一个 @ 芯片时不会误绑定或自动复活。
 * 捕获组：1 = {实体名}，2 = @实体名
 */
function buildMentionRegex(_text: string, sorted: MentionEntityItem[]): RegExp {
  const names = buildNameAlternation(sorted);
  return new RegExp(`\\{(${names})\\}|[@＠]+(${names})`, 'g');
}

/**
 * 2. 词法分词器：将任意输入文本精准切分为文本片段与实体命中片段（支持 {实体名} / @实体名 / 全名）
 */
export function parseTextToSegments(
  text: string,
  entities?: EntityContainer | null
): ParsedSegment[] {
  if (!text) return [];
  const sorted = extractSortedEntities(entities);
  if (sorted.length === 0) {
    return [{ type: 'text', content: text }];
  }

  const pattern = buildMentionRegex(text, sorted);

  const segments: ParsedSegment[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    const matchStart = match.index;
    const entityName = match[1] ?? match[2];

    if (matchStart > lastIndex) {
      segments.push({
        type: 'text',
        content: text.substring(lastIndex, matchStart),
      });
    }

    const entity = sorted.find((e) => e.name === entityName);
    if (entity) {
      segments.push({
        type: 'entity',
        content: entity.name,
        entity,
      });
    } else {
      segments.push({
        type: 'text',
        content: match[0],
      });
    }

    lastIndex = matchStart + match[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({
      type: 'text',
      content: text.substring(lastIndex),
    });
  }

  return segments;
}

/**
 * 3. 纯净展示文本 (To Pure Text)
 * 将已注册实体的 {实体名} / @实体名 标记还原为纯净全名（用于不需要高亮的纯文本场景）
 */
export function toPureText(text: string, entities?: EntityContainer | null): string {
  if (!text) return '';
  const sorted = extractSortedEntities(entities).filter((e) => !e.name.startsWith('link('));
  if (sorted.length === 0) return text;

  const names = buildNameAlternation(sorted);
  const pattern = new RegExp(`\\{(${names})\\}|[@＠]+(${names})`, 'g');
  return text.replace(pattern, (_m, braced, at) => braced ?? at);
}

/**
 * 3.1 视图展示转换 (To Mention Text)：服务端/存储统一使用 {实体名}，客户端编辑与展示统一投影为 @实体名。
 * - 文本含显式标记时，只把 {实体名} / @实体名 规约为单一 @实体名，未加标记的普通同名词保持原样；
 * - 文本无任何显式标记（旧数据）时，所有已注册全名统一加上 @。
 */
export function toMentionText(text: string, entities?: EntityContainer | null): string {
  if (!text) return '';
  const sorted = extractSortedEntities(entities);
  if (sorted.length === 0) return text;

  const pattern = buildMentionRegex(text, sorted);
  return text.replace(pattern, (_m, braced, at) => `@${braced ?? at}`);
}

/**
 * 3.2 存储转换 (To Storage Text)：创作者在输入框用 @ 选择实体，向服务端提交时统一规约为 {实体名}。
 * 只转换显式 @实体名 与已有 {实体名}，未加标记的普通词保持原样；全链路（服务端存储、提示词、视频编译）保持 {} 形式。
 */
export function toStorageText(text: string, entities?: EntityContainer | null): string {
  if (!text) return '';
  const sorted = extractSortedEntities(entities);
  if (sorted.length === 0) return text;

  const names = buildNameAlternation(sorted);
  const pattern = new RegExp(`\\{(${names})\\}|[@＠]+(${names})`, 'g');
  return text.replace(pattern, (_m, braced, at) => `{${braced ?? at}}`);
}

/**
 * 4. 视图投影转换：将文本投影为 Tiptap 富文本 HTML（{实体名} / @实体名 渲染为 @ 微胶囊）
 */
export function convertTextToTiptapHtml(
  text: string,
  sortedEntities: MentionEntityItem[]
): string {
  if (!text) return '<p></p>';
  const escapeHtml = (seg: string) =>
    seg.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  if (sortedEntities.length === 0) {
    return `<p>${escapeHtml(text).replace(/\n/g, '<br>')}</p>`;
  }

  const pattern = buildMentionRegex(text, sortedEntities);

  const lines = text.split('\n');
  const lineHtmls = lines.map((line) => {
    let html = '';
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    pattern.lastIndex = 0;

    while ((match = pattern.exec(line)) !== null) {
      const matchStart = match.index;
      const entityName = match[1] ?? match[2];

      if (matchStart > lastIndex) {
        html += escapeHtml(line.substring(lastIndex, matchStart));
      }

      const entity = sortedEntities.find((e) => e.name === entityName);
      if (entity) {
        html += `<span data-type="mention" data-id="${entity.id}" data-label="${entity.name}" data-entity-type="${entity.type}">@${entity.name}</span>`;
      } else {
        html += escapeHtml(match[0]);
      }

      lastIndex = matchStart + match[0].length;
    }

    if (lastIndex < line.length) {
      html += escapeHtml(line.substring(lastIndex));
    }

    return html || '<br>';
  });

  return `<p>${lineHtmls.join('<br>')}</p>`;
}

/**
 * 5. 提取正文中已被引用的实体对象列表（用于卡片底部已绑定资产徽标呈现）
 */
export function getBoundEntities(
  text: string,
  entities?: EntityContainer | null
): MentionEntityItem[] {
  if (!text) return [];
  const segments = parseTextToSegments(text, entities);
  const foundMap = new Map<string, MentionEntityItem>();

  for (const seg of segments) {
    if (seg.type === 'entity' && seg.entity) {
      foundMap.set(seg.entity.id, seg.entity);
    }
  }

  return Array.from(foundMap.values());
}
