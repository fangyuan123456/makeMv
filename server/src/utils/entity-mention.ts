/**
 * server/src/utils/entity-mention.ts
 * 实体引用语义工具 (Entity Mention SSOT)
 *
 * 全链路（存储、提示词、视频编译）统一使用 {实体名}；客户端展示为 @实体名，
 * 外部输入若仍携带 @实体名，在服务端边界自动规约为 {实体名}。
 */

export interface MentionEntityPool {
  characters?: Array<{ name?: string }>;
  locations?: Array<{ name?: string }>;
  items?: Array<{ name?: string }>;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 将文本中属于已注册实体的 @实体名 规约为 {实体名}（长名优先；已有的 {实体名} 原样保留）。
 */
export function normalizeAtMentionsToBraces(text: string, entities?: MentionEntityPool | null): string {
  if (!text) return '';
  const allNames = Array.from(
    new Set(
      [...(entities?.characters || []), ...(entities?.locations || []), ...(entities?.items || [])]
        .map((e) => e?.name?.trim())
        .filter((n): n is string => Boolean(n))
    )
  ).sort((a, b) => b.length - a.length);
  if (allNames.length === 0) return text;

  const pattern = new RegExp(`[@＠]+(${allNames.map(escapeRegExp).join('|')})`, 'g');
  return text.replace(pattern, '{$1}');
}
