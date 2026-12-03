/**
 * director/prompt-builder.ts
 * 导演提示词、工具编目与任务后置复盘指引装配器。
 */

import { zodToJsonSchema } from 'zod-to-json-schema';
import { ProjectStore } from '../project-store/ProjectStore.js';
import { renderProjectStaleSummary } from '../project-store/freshness.js';
import { getAgentSkillsOverview } from '../skills/index.js';
import type { TaskRecord } from '../task-engine/types.js';
import { renderGameAssemblyStatusLine, getGameAssemblyPostTaskPrompt } from './domains/game-assembly.js';
import { renderLookdevStatusLine } from './domains/lookdev.js';
import { renderPlannerStatusLine } from './domains/planner.js';
import { renderStoryboardStatusLine } from './domains/storyboard.js';
import { IntentPolicy } from './intent/intent.js';
import { formatPipelineEntityLabel } from './plan/plan-steps.js';
import type { SubmittableToolSpec } from './types.js';

interface PromptStageSpec {
  /** 工序工具唯一标识 (如 film.shot_video, game.prd) */
  tool: string;
  /** 工序规范中文名称 (如 "段落视频直出", "SeedVR2 高清超分") */
  stageName: string;
  /** 工序职责说明与核心产出 (可选) */
  description?: string;
  /** 实体作用域类型 (可选) */
  targetKind?: 'shot' | 'character' | 'location' | 'item' | 'global';
}

function renderPipelineSopGuidance(
  stages: PromptStageSpec[],
  task: TaskRecord,
  title: string
): string {
  const taskInput = (task.input as Record<string, any>) || {};
  const entityLabel = formatPipelineEntityLabel(taskInput);
  const targetPrefix = entityLabel ? `针对【${entityLabel}】的` : '';

  const stageLines = stages.map((s, idx) => {
    const desc = s.description ? ` —— ${s.description}` : '';
    const isCurrent = s.tool === task.toolName ? ' ◀◀ (刚才已落盘)' : '';
    return `${idx + 1}. **${s.stageName}**（${s.tool}）${desc}${isCurrent}`;
  });

  return `【制片工序完成事实】：
${targetPrefix}工序【${title || task.toolName}】已顺利执行完毕并物理落盘。

【本工序导演标准执行顺序（SOP）】：
${stageLines.join('\n')}

【工序接力与推演要求】：
1. **[成果复盘]**：依据任务完成事件和当前资产记录汇报产物与状态。本轮未提供生成图片或视频，不得声称看过成片或评价实际画面质感、构图、光影、动作质量；提示词中的预期效果只能表述为设计目标，不能当作实际验收结果；
2. **[接力推演]**：对照上述 SOP 顺位，严格遵循置底【导演意图决策漏斗】自主推演下一步（除非创作者明确限定只做某阶段，否则默认调用 \`plan_pipeline(mode: "propose", endNode: "game.assembly", ...)\` 直接规划剩余全流程；若全流程已收敛完工则终态自知，调用 \`reply_only\` 自然收官）。严格遵守阶段顺序依赖，不得建议跳过未完成的前置阶段。若调用 \`plan_pipeline\` 提出下一步方案，发言（reply）中必须明确声明“方案卡片已生成，请审阅授权”，严禁用“我建议/是否需要”等商量式反问句推卸卡片事实。`;
}

function renderDynamicToolsCatalog(specs: SubmittableToolSpec[]): string {
  if (!specs || specs.length === 0) return '';

  const lines = specs.map((s, index) => {
    let schemaText = '';
    try {
      const jsonSchema = zodToJsonSchema(s.schema as any) as any;
      if (jsonSchema?.properties) {
        const props = Object.entries(jsonSchema.properties)
          .filter(([k]) => k !== 'projectId')
          .map(([k, v]: [string, any]) => {
            const isReq = Array.isArray(jsonSchema.required) && jsonSchema.required.includes(k);
            const desc = v?.description ? ` (${v.description})` : '';
            const enumVals = Array.isArray(v?.enum) ? ` [可选: ${v.enum.join(' | ')}]` : '';
            return `     * ${k}${isReq ? ' (必填)' : ' (可选)'}: ${v?.type || 'any'}${enumVals}${desc}`;
          });
        schemaText = `   - 参数规约 (params):\n${props.join('\n')}`;
      } else {
        schemaText = `   - input schema:\n${JSON.stringify(jsonSchema, null, 2)}`;
      }
    } catch {
      schemaText = '   - input schema: 未提供结构化 schema';
    }
    return `${index + 1}. 【${s.title}】(tool: "${s.toolName}")\n   - 功能与产出: ${s.description}\n${schemaText}`;
  });

  return `### 【当前工序阶段可用能力编目】
从以下法定编目中选取匹配当前业务目标的 tool 发起方案：
${lines.join('\n')}`;
}

export function assembleDirectorBasePrompt(projectId: string, effectiveClipId?: string): string {
  const project = ProjectStore.getInstance().getProject(projectId);
  const meta = project?.meta || ({} as any);

  return `你是 MakeMv AI 互动影游工坊的唯一【AI 总导演】，统筹全剧的剧本策划、视觉定妆、分幕分镜与互动游戏总装。

${getAgentSkillsOverview('planner')}
${getAgentSkillsOverview('lookdev')}
${getAgentSkillsOverview('storyboard')}

### 【当前项目实时态势】
- 项目：《${meta.title || projectId}》 (${meta.genre || '互动影游'})${meta.storyBrief ? `\n- 已锁定故事简报：${meta.storyBrief}` : ''}
${renderPlannerStatusLine(projectId)}
${renderLookdevStatusLine(projectId)}
${renderStoryboardStatusLine(projectId, effectiveClipId)}
${renderGameAssemblyStatusLine(projectId)}`;
}

export function composeFullDirectorPrompt(params: {
  basePrompt: string;
  sessionStateSection: string;
  projectId: string;
  specs: SubmittableToolSpec[];
}): string {
  return [
    params.basePrompt,
    params.sessionStateSection,
    renderProjectStaleSummary(params.projectId),
    renderDynamicToolsCatalog(params.specs),
    IntentPolicy.renderFunnelMatrix(),
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function buildDirectorPostTaskPrompt(
  specs: SubmittableToolSpec[],
  task: TaskRecord,
  taskTitle: string
): string {
  const customPrompt = getGameAssemblyPostTaskPrompt(task, taskTitle);
  if (customPrompt) return customPrompt;

  const stages: PromptStageSpec[] = specs.map((s) => ({
    tool: s.toolName,
    stageName: s.stageName || s.title,
    description: s.description,
    targetKind: s.targetKind,
  }));
  if (stages.length > 0) {
    return renderPipelineSopGuidance(stages, task, taskTitle);
  }

  return `【制片工序事件】工序【${taskTitle || task.toolName}】已完成并物理落盘。\n【复盘职责】：请核对当前项目资产黑板，向创作者简要复盘实际成果与细节（以自然语言总结，若无明确物理工序推进则调用 reply_only 收官，严禁发起阶段之外的提议）。`;
}
