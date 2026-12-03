/**
 * llm/compat/jsonHealing.ts
 * 结构化对象生成（generateObject / json 模式）的 null 可选字段归一化与 JSON 自愈提取。
 */

import { JsonSanitizer } from '../../utils/JsonSanitizer.js';

/**
 * 结构化对象生成路径的 null 归一化：
 * 部分模型会把本轮不适用的可选字段写成 null，而业务契约使用 z.optional()，
 * 在模型文本进入 AI SDK Zod 校验前统一剥离 null 字段并修复 JSON 围栏。
 */
export function stripNullFieldsFromJsonText(
  text: string | undefined
): { text: string | undefined; changed: boolean } {
  if (!text || !text.trim()) return { text, changed: false };

  let changed = false;
  const walk = (value: any): any => {
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      const cleaned: Record<string, any> = {};
      for (const [key, child] of Object.entries(value)) {
        if (child === null) {
          changed = true;
          continue;
        }
        cleaned[key] = walk(child);
      }
      return cleaned;
    }
    return value;
  };

  // 1. 优先尝试直接快速 JSON.parse
  try {
    const cleaned = walk(JSON.parse(text));
    return changed ? { text: JSON.stringify(cleaned), changed: true } : { text, changed: false };
  } catch {
    // 2. 原生 parse 失败（常见于国产模型包含 ```json 围栏、<think> 思考标签或尾随杂质），通过 JsonSanitizer 自愈提取
    try {
      const repaired = JsonSanitizer.extractJsonFromText<any>(text);
      if (repaired && typeof repaired === 'object') {
        const cleaned = walk(repaired);
        // 成功提取并清洗，生成纯净合法的 JSON 字符串
        return { text: JSON.stringify(cleaned), changed: true };
      }
    } catch {
      // 自愈提取彻底失败，原样交回 AI SDK 自身报错
    }
    return { text, changed: false };
  }
}

/** 只处理对象生成模式；仅当确实剥离过 null 或修复过语法才改写结果，避免无谓重排文本。 */
export function healStructuredObjectText(result: any, options: any): any {
  const isObjectMode =
    options?.responseFormat?.type === 'json' ||
    options?.mode?.type === 'object-json' ||
    options?.mode?.type === 'object-tool' ||
    options?.mode?.type?.startsWith('object');
  if (!isObjectMode) return result;

  // LanguageModelV2: result.content 是内容数组
  if (Array.isArray(result?.content)) {
    let anyChanged = false;
    const nextContent = result.content.map((part: any) => {
      if (part?.type === 'text' && typeof part.text === 'string') {
        const { text, changed } = stripNullFieldsFromJsonText(part.text);
        if (changed && text !== undefined) {
          anyChanged = true;
          return { ...part, text };
        }
      }
      return part;
    });
    if (anyChanged) {
      console.warn('[mastra-compat/jsonHealing] 结构化输出已剥离 null 可选字段并自愈修复 JSON');
      return { ...result, content: nextContent };
    }
    return result;
  }

  // 兼容旧格式 result.text
  if (!result?.text) return result;
  const { text, changed } = stripNullFieldsFromJsonText(result.text);
  if (!changed || text === undefined) return result;
  console.warn('[mastra-compat/jsonHealing] 结构化输出已剥离 null 可选字段并自愈修复 JSON');
  return { ...result, text };
}
