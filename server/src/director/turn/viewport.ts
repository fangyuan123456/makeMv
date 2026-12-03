/**
 * director/turn/viewport.ts
 * 实时视口焦点与多模态视觉上下文渲染：把创作者当前所在页面、聚焦对象、
 * 本轮附件图与后端识图结论拼成一段注入提示词的文本。
 * 无任何焦点信息时返回空串，调用方据此跳过整段。
 */

import { config } from '../../utils/config.js';
import {
  perceiveVisualContext,
  type ResolvedVisionImage,
} from '../../llm/vision-perception.js';
import type { AgentFocusContext } from '../types.js';

export interface RenderViewportOptions {
  projectId: string;
  focus?: AgentFocusContext;
  userMessage?: string;
  attachments?: Array<{ url: string; name?: string }>;
  images?: ResolvedVisionImage[];
  extraDetails?: string[];
  abortSignal?: AbortSignal;
}

export async function renderViewportContextSection(options: RenderViewportOptions): Promise<string> {
  const { projectId, focus, userMessage, attachments = [], images: resolvedImages = [], extraDetails = [], abortSignal } = options;
  const hasLocation = Boolean(focus?.location?.trim());

  if (!hasLocation && attachments.length === 0 && resolvedImages.length === 0) return '';

  const lines: string[] = [];

  if (hasLocation && focus) {
    const targetDesc = focus.target
      ? `（当前聚焦: ${focus.target.label || focus.target.id}${focus.target.subview ? ` · ${focus.target.subview}` : ''} [${focus.target.kind}:${focus.target.id}]）`
      : '';
    lines.push(`- 创作者实时视口：${focus.location.trim()}${targetDesc}`);

    for (const line of extraDetails) {
      const trimmed = String(line || '').trim();
      if (!trimmed) continue;
      lines.push(trimmed.startsWith('- ') ? trimmed : `- ${trimmed}`);
    }
  }

  if (attachments.length > 0) {
    const attDesc = attachments
      .map((att, idx) => `附件${idx + 1}(${att.name || '图片'}, url: ${att.url})`)
      .join('、');
    lines.push(
      `- 创作者本轮发送图片：${attDesc}（可作为参考底图直接引用）`
    );
  }

  if (resolvedImages.length > 0 && !config.llm.supportsVision) {
    const visualObservation = await perceiveVisualContext({
      projectId,
      images: resolvedImages,
      userMessage,
      contextHint: focus?.location,
      abortSignal,
    });
    if (visualObservation) {
      const titles = resolvedImages
        .map((img, i) => `图${i + 1}${img.role ? `[${img.role}]` : ''}:${img.label}`)
        .join('、');
      lines.push(`- 实时画面观察（${titles}）：\n${visualObservation}`);
    } else {
      lines.push(
        `- 实时画面观察失败：本轮视觉感知服务暂时不可用，你无法看到上述图片内容；若创作者依赖图片指代具体对象或局部画面，请如实告知当前无法看图并请文字指明目标，严禁猜测图内内容。`
      );
    }
  }

  return lines.join('\n');
}
