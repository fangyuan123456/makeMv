/**
 * tools/game-assembly/prd-tool/steps/01-extract/step.ts
 * 步骤一：确定性直读结构化剧本 JSON (screenplay.json SSOT) 投影为 PRD 抽取结构
 * 零 Markdown 正则逆推、零 LLM 兜底、缺失资产直接 Fail-Fast。
 */

import { createStep } from '@mastra/core/workflows';
import { ProjectStore } from '../../../../../project-store/ProjectStore.js';
import { resolveProjectStorySource } from '../../../../../project-store/story-source.js';
import {
  ExtractStepInputSchema,
  ExtractedScriptStructureSchema,
  type ExtractStepInput,
  type ExtractedScriptStructure,
} from './schema.js';

export const extractScriptStep = createStep({
  id: 'extract-script-structure',
  description: '直接读取项目结构化剧本 screenplay.json 投影为分幕切片、互动节点与终局清单',
  inputSchema: ExtractStepInputSchema,
  outputSchema: ExtractedScriptStructureSchema,
  execute: async (context: any) => {
    const input = ((context as any)?.inputData || (context as any)) as ExtractStepInput;
    const projectId = input?.projectId;

    if (!projectId || typeof projectId !== 'string') {
      throw new Error('[extractScriptStep] 契约执行阻断：缺少必填参数 projectId');
    }

    const story = resolveProjectStorySource(projectId);
    if (!story || !Array.isArray(story.clips) || story.clips.length === 0) {
      throw new Error(
        `[extractScriptStep] 资产前置门禁阻断：项目 [${projectId}] 尚未生成结构化剧本 screenplay.json，请先完成剧本创作！`
      );
    }

    const store = ProjectStore.getInstance();
    const title = input.title || story.title || store.getProject(projectId)?.meta?.title || '未命名互动影游';

    const stateMap = new Map<
      string,
      { key: string; label: string; initialValue: boolean; showInHud: boolean; description: string }
    >();
    // 优先消费顶层 storyFlags 声明表的规范中文展示名与用途说明（彻底消灭 HUD 裸英文键）
    if (Array.isArray(story.storyFlags)) {
      for (const f of story.storyFlags) {
        const key = String(f?.key || '').trim();
        if (!key || stateMap.has(key)) continue;
        stateMap.set(key, {
          key,
          label: String(f.label || key).trim(),
          initialValue: false,
          showInHud: true,
          description: `第 ${f.obtainedInAct} 幕获取 → 第 ${f.consumedInAct} 幕引爆（${f.category}）`,
        });
      }
    }
    const registerTag = (rawExpr: string | undefined, label: string | undefined, description: string) => {
      if (!rawExpr?.trim()) return;
      for (const token of rawExpr.split(/[+,，&\s]+/)) {
        const key = token.trim().replace(/^[+!-]/, '');
        if (!key || stateMap.has(key)) continue;
        stateMap.set(key, {
          key,
          label: label?.trim() || key,
          initialValue: false,
          showInHud: true,
          description,
        });
      }
    };

    const clips: ExtractedScriptStructure['clips'] = story.clips.map((clip: any, idx: number) => {
      const nextClipId = story.clips[idx + 1]?.id;
      const inter = clip.interaction;

      if (inter) {
        for (const o of inter.outcomes || []) {
          registerTag(o.stateTag, undefined, `${clip.title || clip.id} 互动写入状态`);
          registerTag(o.requireStateTag, undefined, `${clip.title || clip.id} 前置解锁状态`);
        }
        for (const t of inter.config?.targets || []) {
          registerTag(t.stateTag, t.name, `搜证目标物【${t.name}】状态`);
        }
      }

      return {
        id: clip.id,
        title: clip.title || clip.id,
        narrativeText: String(clip.narrativeText || '').trim(),
        interaction: inter
          ? {
              kind: inter.kind,
              isBranching: Boolean(inter.isBranching),
              prompt: inter.prompt,
              timeoutSec: inter.timeoutSec ?? null,
              ...(inter.idleLoopPrompt?.trim() ? { idleLoopPrompt: inter.idleLoopPrompt.trim() } : {}),
              ...(inter.config ? { config: inter.config } : {}),
              outcomes: (inter.outcomes || []).map((o: any) => ({
                key: o.key,
                label: o.label,
                targetNodeId:
                  o.targetNodeId || (o.targetType === 'CONTINUE_MAINLINE' ? nextClipId : undefined),
                targetEndingId: o.targetEndingId,
                ...(o.stateTag ? { stateTag: o.stateTag } : {}),
                ...(o.requireStateTag?.trim() ? { requireStateTag: o.requireStateTag.trim() } : {}),
                ...(o.feedback ? { feedback: o.feedback } : {}),
              })),
            }
          : null,
      };
    });

    const endings: ExtractedScriptStructure['endings'] = Array.isArray(story.endings)
      ? story.endings.map((e: any) => ({
          id: e.id,
          title: e.title || '专有终局',
          endingType: (e.endingType || 'BE') as 'TE' | 'HE' | 'BE' | 'NE' | 'SE',
          summary: String(e.summary || e.narrativeText || '').trim(),
          ...(e.narrativeText ? { narrativeText: String(e.narrativeText).trim() } : {}),
          ...(e.location ? { location: e.location } : {}),
          ...(Array.isArray(e.characters) ? { characters: e.characters } : {}),
          ...(typeof e.targetDurationSec === 'number' ? { targetDurationSec: e.targetDurationSec } : {}),
        }))
      : [];

    const protagonist = Array.isArray(story.characters) ? story.characters[0] : undefined;

    return {
      title,
      genre: story.genre,
      playerIdentity: protagonist ? `${protagonist.name}（${protagonist.role}）` : undefined,
      premiseAndPerspective: story.logline,
      stateSchema: Array.from(stateMap.values()),
      clips,
      endings,
    };
  },
});
