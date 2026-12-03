import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import { Agent } from '@mastra/core/agent';
import { ProjectStore } from '../../project-store/ProjectStore.js';
import { recordScreenplayUpdated } from '../../project-store/freshness.js';
import { LLMProvider } from '../../llm/provider.js';
import { generateStructured } from '../../utils/llm-diagnostics.js';
import { PremiseOutputSchema } from '../../tools/planner/screenplay-tool/steps/01-premise/schema.js';
import {
  getReviewWithFreshness,
  markReviewRunning,
} from '../../tools/review/shared/review-store.js';
import {
  SCREENPLAY_REVIEW_KEY,
  triggerScreenplayReviewAsync,
} from '../../tools/review/screenplay-review/index.js';
import { sendError } from '../helpers.js';
import {
  buildStructuredScreenplayDocument,
  parseScreenplayMarkdownToStructured,
} from '../../tools/planner/screenplay-tool/steps/02-screenplay/renderer.js';
import { renderScreenplayMarkdownFromDocument } from '../../project-store/story-source.js';

const store = ProjectStore.getInstance();

/** 提取 Markdown 中代表拓扑结构的锚点行，用于判断用户是否改动了结构 */
function extractStructureSignature(markdown: string): string {
  return String(markdown || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        /^##\s+第\s*\d+\s*幕/.test(line) ||
        /^###\s*【互动钩子/.test(line) ||
        /^【互动抉择点/.test(line) ||
        /^-\s*(选项|超时)/.test(line) ||
        /^【终局[:：]/.test(line)
    )
    .join('\n');
}

/** 当用户在 Markdown 中改动了分幕/互动钩子/终局结构时，调用 LLM 按 PremiseOutputSchema 重建合法 outline */
async function parseOutlineFromMarkdownWithLLM(
  markdown: string,
  previousOutline?: any
): Promise<any> {
  const agent = new Agent({
    id: 'screenplay-markdown-outline-parser',
    name: 'screenplay-markdown-outline-parser',
    instructions: `你是互动影游剧本结构解析器。请严格依据创作者修改后的剧本 Markdown，将其分幕结构、互动节点（单线 SEARCH/HOLD/QTE_TAP/TIMING/CLICK 或分支 TIMED_CHOICE）及各结局走向，忠实解析为符合 PremiseOutputSchema 的结构化 JSON。
铁律：
1. 必须 100% 忠实于创作者最新 Markdown 中的幕数、幕标题、互动类型、选项文字与终局归属；
2. 未被改动的视觉风格、人物设定、世界观等元信息优先沿用旧 outline；
3. 严禁虚构 Markdown 中不存在的新幕或新分支。`,
    model: LLMProvider.getModel(),
  });

  const prevMeta = previousOutline
    ? JSON.stringify(
        {
          title: previousOutline.title,
          genre: previousOutline.genre,
          logline: previousOutline.logline,
          visualStyle: previousOutline.visualStyle,
          characters: previousOutline.characters,
        },
        null,
        2
      )
    : '无';

  return generateStructured({
    agent,
    prompt: `【旧大纲元信息参考（未改动部分可沿用）】：\n${prevMeta}\n\n【创作者最新剧本 Markdown】：\n\`\`\`markdown\n${markdown}\n\`\`\`\n\n请解析输出最新的结构化 PremiseOutputSchema JSON。`,
    schema: PremiseOutputSchema,
    stage: 'planner-edit',
    step: 'markdown-to-outline',
    label: '手改剧本结构解析',
  });
}

export const saveScreenplay = async (req: Request, res: Response) => {
  try {
    const projectId = req.params.id;
    const { screenplay, actUpdate, endingUpdates } = req.body || {};

    const projectDir = store.getProjectDir(projectId);
    const existingJson =
      store.getArtifact<any>(projectId, 'screenplay_json') ||
      (() => {
        const p = path.join(projectDir, 'screenplay.json');
        if (!fs.existsSync(p)) return undefined;
        try {
          return JSON.parse(fs.readFileSync(p, 'utf-8'));
        } catch {
          return undefined;
        }
      })();

    const outline =
      store.getArtifact<any>(projectId, 'outline') ||
      (() => {
        const p = path.join(projectDir, 'outline.json');
        if (!fs.existsSync(p)) return undefined;
        try {
          return JSON.parse(fs.readFileSync(p, 'utf-8'));
        } catch {
          return undefined;
        }
      })() ||
      existingJson;

    // 方式 1：前端结构化单幕 / 终局卡片保存（直接更新 screenplay.json）
    if (actUpdate && typeof actUpdate.actNumber === 'number' && outline && Array.isArray(outline.actOutlines)) {
      const baseMarkdown =
        (existingJson ? renderScreenplayMarkdownFromDocument(existingJson) : '') ||
        store.getArtifact<string>(projectId, 'screenplay') ||
        '';
      const baseStructured =
        existingJson && Array.isArray(existingJson.acts)
          ? {
              acts: existingJson.acts,
              endings: (existingJson.endings || []).map((e: any) => ({
                actNumber: e.actNumber,
                outcomeKey: e.outcomeKey,
                endingTitle: e.title || e.endingTitle,
                endingType: e.endingType,
                narrativeText: e.summary || e.narrativeText || '',
              })),
            }
          : parseScreenplayMarkdownToStructured(baseMarkdown, outline);

      const updatedActs = baseStructured.acts.map((a: any) =>
        a.actNumber === actUpdate.actNumber
          ? {
              ...a,
              sceneHeader: typeof actUpdate.sceneHeader === 'string' && actUpdate.sceneHeader.trim()
                ? actUpdate.sceneHeader.trim()
                : a.sceneHeader,
              narrativeBody: typeof actUpdate.narrativeBody === 'string'
                ? actUpdate.narrativeBody.trim()
                : a.narrativeBody,
            }
          : a
      );

      const endingPatchList: any[] = Array.isArray(endingUpdates) ? endingUpdates : [];
      const updatedEndings = baseStructured.endings.map((e: any) => {
        const match = endingPatchList.find(
          (u) =>
            u.actNumber === e.actNumber &&
            String(u.outcomeKey || '').trim().toUpperCase() === String(e.outcomeKey || '').trim().toUpperCase()
        );
        return match && typeof match.narrativeText === 'string'
          ? { ...e, narrativeText: match.narrativeText.trim() }
          : e;
      });

      const screenplayDocument = buildStructuredScreenplayDocument(outline, {
        acts: updatedActs,
        endings: updatedEndings,
      });
      const { scriptMarkdown: renderedMarkdown, ...persistedScreenplayJson } = screenplayDocument;

      store.setArtifact(projectId, 'screenplay_json', persistedScreenplayJson);
      fs.writeFileSync(path.join(projectDir, 'screenplay.json'), JSON.stringify(persistedScreenplayJson, null, 2), 'utf-8');
      store.setArtifact(projectId, 'screenplay', renderedMarkdown);
      recordScreenplayUpdated(projectId);

      const screenplayReview = getReviewWithFreshness(projectId, SCREENPLAY_REVIEW_KEY, renderedMarkdown);
      return res.json({
        success: true,
        screenplay: renderedMarkdown,
        screenplayJson: persistedScreenplayJson,
        storyGraph: persistedScreenplayJson.storyGraph,
        screenplayReview,
      });
    }

    // 方式 2：全文 Markdown 保存（正文微调走 0ms 本地解析；检测到结构改动自动调 LLM 重建 outline.json + screenplay.json）
    if (typeof screenplay !== 'string' || !screenplay.trim()) {
      return sendError(res, 400, '剧本正文不能为空');
    }

    let finalMarkdown = screenplay;
    let savedJson = existingJson;
    const prevRendered = existingJson ? renderScreenplayMarkdownFromDocument(existingJson) : '';
    const structureChanged =
      !outline ||
      !Array.isArray(outline.actOutlines) ||
      !Array.isArray(outline.interactions) ||
      (Boolean(prevRendered) &&
        extractStructureSignature(screenplay) !== extractStructureSignature(prevRendered));

    let effectiveOutline = outline;
    if (structureChanged) {
      effectiveOutline = await parseOutlineFromMarkdownWithLLM(screenplay, outline);
      store.setArtifact(projectId, 'outline', effectiveOutline);
      fs.writeFileSync(
        path.join(projectDir, 'outline.json'),
        JSON.stringify(effectiveOutline, null, 2),
        'utf-8'
      );
    }

    if (effectiveOutline && Array.isArray(effectiveOutline.actOutlines) && Array.isArray(effectiveOutline.interactions)) {
      const parsed = parseScreenplayMarkdownToStructured(screenplay, effectiveOutline);
      const screenplayDocument = buildStructuredScreenplayDocument(effectiveOutline, parsed);
      const { scriptMarkdown: renderedMarkdown, ...persistedScreenplayJson } = screenplayDocument;
      finalMarkdown = renderedMarkdown;
      savedJson = persistedScreenplayJson;
      store.setArtifact(projectId, 'screenplay_json', persistedScreenplayJson);
      fs.writeFileSync(path.join(projectDir, 'screenplay.json'), JSON.stringify(persistedScreenplayJson, null, 2), 'utf-8');
    }

    store.setArtifact(projectId, 'screenplay', finalMarkdown);
    recordScreenplayUpdated(projectId);

    const screenplayReview = getReviewWithFreshness(projectId, SCREENPLAY_REVIEW_KEY, finalMarkdown);

    res.json({
      success: true,
      screenplay: finalMarkdown,
      screenplayJson: savedJson,
      storyGraph: savedJson?.storyGraph,
      screenplayReview,
    });
  } catch (err: any) {
    sendError(res, 500, err.message);
  }
};

export const triggerScreenplayReview = (req: Request, res: Response) => {
  try {
    const projectId = req.params.id;
    const bodyScreenplay = typeof req.body?.screenplay === 'string' ? req.body.screenplay : undefined;
    const content = (
      bodyScreenplay ??
      store.getArtifact<string>(projectId, 'screenplay') ??
      ''
    ).trim();

    if (!content) {
      return sendError(res, 400, '当前项目暂无剧本正文，无法发起审查');
    }

    markReviewRunning(projectId, SCREENPLAY_REVIEW_KEY, content);
    triggerScreenplayReviewAsync(projectId, content);

    const screenplayReview = getReviewWithFreshness(projectId, SCREENPLAY_REVIEW_KEY, content);
    res.json({
      success: true,
      screenplayReview,
    });
  } catch (err: any) {
    sendError(res, 500, err.message);
  }
};
