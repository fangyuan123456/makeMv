import type { Agent } from '@mastra/core/agent';
import type { CoreMessage } from 'ai';
import { streamAgentWithCompat } from '../llm/compat/streamAgent.js';
import type { PlanScope, SessionActionIntent, ToolStateValidationResult } from './types.js';
import { buildPlanPhasesPreview, buildPlanStepDescriptor, formatPipelineEntityLabel } from './session-store.js';
/**
 * agents/runtime/intent/tool.ts
 * 制片意图策略、规则规约与 Mastra Tool 工厂单一事实来源 (SSOT)
 */

import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import type { SubmittableToolSpec } from './types.js';

export const INTENT_ACTIONS = ['propose', 'modify', 'approve', 'pause_plan', 'resume_plan', 'chat_only'] as const;
export type IntentActionType = (typeof INTENT_ACTIONS)[number];

export interface IntentToolContextOptions {
  hasPendingProposal?: boolean;
  hasRunningPlan?: boolean;
  hasPausedPlan?: boolean;
}

export class IntentPolicy {
  public static getToolDescription(allowPendingActions: boolean): string {
    return allowPendingActions
      ? '制片意图决策工具：按四层意图漏斗选定唯一 action（propose/modify/approve/pause_plan/resume_plan/chat_only），并在 reply 中给出简明专业对白。'
      : '制片意图决策工具：按四层意图漏斗选定唯一 action（propose/pause_plan/resume_plan/chat_only），提议方案统一填入 operations[]。';
  }

  public static renderFunnelMatrix(): string {
    return `### 【导演意图决策漏斗（四层收敛）】

1. **第 1 层 · 定动作 (\`action\`)**（仅从当前工具枚举中 1 选 1）
   - **纯讨论 / 咨询 / 犹豫**：\`chat_only\`（不打断后台计划；若否定旧方案但仍需澄清才改，设 \`invalidatePendingProposal: true\`）。
   - **暂停 / 恢复后台联合计划**：创作者要求暂缓或续跑时用 \`pause_plan\` / \`resume_plan\`（若喊停同时直接提出修改意见，直接走 \`propose\` / \`modify\`）。
   - **存在待审卡且创作者明确同意**：唯一用 \`approve\` 放行（零额外参数，1 句确认）。
   - **存在待审卡且创作者提出调整**：用 \`modify\`；无待审卡的新增或调整诉求统一用 \`propose\`（信息偏简略时自主推演最合理方案直接出卡，不反问）。

2. **第 2 层 · 定范围（\`plannedPhases\` 与 \`planScope\`）**（仅 \`propose\` / \`modify\`）
   - **单阶段 / 局部微调**（如“写个剧本”“改主角名字”“重画第 3 镜”）：不需要多阶段，\`plannedPhases\` 留空即可。
   - **跨阶段 / 全流程成品**（如空项目说“**民间恐怖游戏**”“帮我做个互动影游”“做到分镜台本为止，先不生视频”“做到游戏 PRD 为止”）：**必须填写 \`plannedPhases\`**，由你亲自列出从当前起点到目标终点要经历的全部阶段与工序 \`tool\`（动态多实例工序标 \`dynamic: true\`）。系统将严格执行到 \`plannedPhases\` 的最后一道工序自动收官。
   - 指定特定分幕填 \`planScope.targetClipIds\`；上游变更后补齐受影响脏资产填 \`planScope.onlyStale: true\`。

3. **第 3 层 · 装步骤 (\`operations[]\`)**（唯一执行结构）
   - 无论 1 个还是 N 个目标，执行步骤**统一放入 \`operations\` 数组**（1 个实体 1 条，N 个实体 N 条）；参数必须具体可执行，严禁占位符或未决变量。

4. **第 4 层 · 出对白 (\`reply\`)**
   - 直接在 \`reply\` 输出 **1~3 句**高信噪比中文，说清核心方案或结论（严禁先输出多余文本再调工具，严禁泄露内部工具名）。

#### 决策示例（仅作结构参考，严禁照抄占位名或题材）
- **待审放行**：\`emit_director_intent({ action: "approve", reply: "收到确认，方案已锁定，立即开跑。" })\`
- **单阶段创作**：用户“写个悬疑剧本” → \`emit_director_intent({ action: "propose", title: "全景剧本 · 《<片名>》", description: "构思三幕无合流悬疑互动剧本", operations: [{ tool: "planner.screenplay_writer", title: "全景剧本推演", params: { userPrompt: "..." } }], reply: "已构思剧本方案，请审阅确认。" })\`
- **跨阶段成品**：空项目用户“民间恐怖游戏” → \`emit_director_intent({ action: "propose", title: "互动影游 · 《<片名>》", description: "从剧本到游戏总装全流程推进", operations: [{ tool: "planner.screenplay_writer", title: "全景剧本推演", params: { userPrompt: "..." } }], plannedPhases: [{ phaseId: "phase_planner", phaseTitle: "阶段 1 · 互动全景剧本与拓扑", tools: [{ tool: "planner.screenplay_writer", label: "全景剧本与拓扑推演" }] }, { phaseId: "phase_lookdev", phaseTitle: "阶段 2 · 全剧资产清单、规格与定妆", tools: [{ tool: "film.asset_manifest", label: "全剧资产清单提取" }, { tool: "film.entity_spec", label: "单实体视觉规格推演", dynamic: true }, { tool: "film.lookdev", label: "视觉资产定妆", dynamic: true }] }, { phaseId: "phase_storyboard", phaseTitle: "阶段 3 · 分幕摄制台本与分镜", tools: [{ tool: "film.shooting_script", label: "分镜摄制台本", dynamic: true }, { tool: "film.shot_video", label: "视频生成", dynamic: true }] }, { phaseId: "phase_game", phaseTitle: "阶段 4 · 互动游戏 PRD 与总装", tools: [{ tool: "game.prd", label: "互动游戏 PRD 规格" }, { tool: "game.assembly", label: "互动游戏总装" }] }], reply: "已规划全流程方案卡片，请审阅授权。" })\`
- **多实体批量**：\`emit_director_intent({ action: "propose", title: "角色定妆 · <角色A> / <角色B>", description: "按落盘规格生成三视图定妆", operations: [{ tool: "film.lookdev", title: "定妆 · <角色A>", params: { targetKind: "character", targetId: "char_1" } }, { tool: "film.lookdev", title: "定妆 · <角色B>", params: { targetKind: "character", targetId: "char_2" } }], reply: "已编排两位角色的定妆方案，请审阅。" })\``;
  }
}

export const EMIT_DIRECTOR_INTENT_TOOL_NAME = 'emit_director_intent';

export function createIntentTools(
  specs: SubmittableToolSpec[],
  isSystemTrigger: boolean,
  pendingOrOptions: boolean | IntentToolContextOptions = true
): Record<string, any> | undefined {
  if (!specs.length) return undefined;

  const opts: IntentToolContextOptions =
    typeof pendingOrOptions === 'boolean'
      ? { hasPendingProposal: pendingOrOptions }
      : pendingOrOptions;
  const hasPendingProposal = opts.hasPendingProposal ?? true;
  const hasRunningPlan = opts.hasRunningPlan ?? false;
  const hasPausedPlan = opts.hasPausedPlan ?? false;

  const toolNames = specs.map((spec) => spec.toolName) as [string, ...string[]];
  const toolEnum = z.enum(toolNames);
  const allowPendingActions = !isSystemTrigger && hasPendingProposal;

  const operationSchema = z.object({
    tool: toolEnum.describe('当前步骤目标工具（必须与编目工具名一致）'),
    title: z.string().trim().min(1).describe('步骤简要标题（例如：角色定妆 · [目标实体名]）'),
    params: z.record(z.any()).describe('当前步骤的输入参数对象'),
  });

  const plannedPhaseSchema = z.object({
    phaseId: z.string().trim().min(1).describe('阶段唯一标识（如 phase_planner / phase_lookdev / phase_storyboard / phase_game）'),
    phaseTitle: z.string().trim().min(1).describe('阶段标题'),
    tools: z.array(z.object({
      tool: z.string().trim().min(1).describe('本阶段工序工具名'),
      label: z.string().trim().min(1).describe('工序中文名称'),
      dynamic: z.boolean().optional().describe('是否依赖上游产出后动态展开多个实例（审批前显示“待确定”）'),
    })).min(1).describe('本阶段按顺序执行的工序清单'),
  });

  const planScopeSchema = z.object({
    endPhase: z.enum(['planner', 'lookdev', 'storyboard', 'game']).optional()
      .describe('可选终点阶段（若已提供 plannedPhases 则自动由其末项推导）'),
    targetClipIds: z.array(z.string().trim().min(1)).optional()
      .describe('可选分幕作用域：仅推进指定分幕 ID 列表'),
    onlyStale: z.boolean().optional()
      .describe('可选增量重排开关：当上游修改产生脏资产（staleMap）且需按最新上游重跑受影响下游时设为 true'),
  });

  const allowedActions: IntentActionType[] = isSystemTrigger
    ? (hasPendingProposal ? ['chat_only'] : ['propose', 'chat_only'])
    : [
        'propose',
        ...(allowPendingActions ? (['modify', 'approve'] as const) : []),
        ...(hasRunningPlan ? (['pause_plan'] as const) : []),
        ...(hasPausedPlan ? (['resume_plan'] as const) : []),
        'chat_only',
      ];
  const actionEnum = z.enum(allowedActions as [IntentActionType, ...IntentActionType[]]);

  const intentInputSchema = z.object({
    action: actionEnum.describe(`选择制片意图动作（${allowedActions.join('/')}）`),
    reply: z.string().optional().describe('面向创作者的自然语言发言（1~3 句说清结论或方案要点）'),
    ...(allowPendingActions ? {
      invalidatePendingProposal: z.boolean().optional().describe('仅 chat_only 使用：用户明确否定旧方案但仍需澄清才能出新方案时设为 true'),
    } : {}),
    title: z.string().optional().describe('方案主标题（propose/modify 必填，严禁包含“复盘/自愈/已完成”等状态词）'),
    description: z.string().optional().describe('方案简明业务说明（propose/modify 必填，不含内部工具名）'),
    operations: z.array(operationSchema).optional().describe('执行步骤清单（propose/modify 必填，1 个目标填 1 条，N 个目标填 N 条）'),
    plannedPhases: z.array(plannedPhaseSchema).optional().describe('多阶段全流程计划骨架（跨阶段/全流程任务必填：依次列出从起点到目标终点的阶段与工序 Tool；单步/局部微调留空）'),
    planScope: planScopeSchema.optional().describe('跨阶段终点或增量作用域（仅 propose/modify 按需填写）'),
  }).refine((data) => {
    if (data.invalidatePendingProposal && data.action !== 'chat_only') return false;
    if (data.action === 'approve' || data.action === 'pause_plan' || data.action === 'resume_plan') {
      return !data.operations && !data.planScope && !data.plannedPhases;
    }
    return true;
  }, { message: 'invalidatePendingProposal 仅用于 chat_only；approve/pause_plan/resume_plan 不得附带执行步骤或范围' });

  const toolDescription = IntentPolicy.getToolDescription(allowPendingActions);

  return {
    [EMIT_DIRECTOR_INTENT_TOOL_NAME]: createTool({
      id: EMIT_DIRECTOR_INTENT_TOOL_NAME,
      description: toolDescription,
      inputSchema: intentInputSchema,
    }),
  };
}

/**
 * agents/runtime/intent/resolver.ts
 * 专职导演意图解析、多层客观门禁校验与异常静默自愈纠偏引擎 (SSOT)
 */


export interface ResolveIntentContext {
  args: any;
  projectId: string;
  specs: SubmittableToolSpec[];
  pendingProposal?: SessionActionIntent | null;
  clipId?: string;
  sessionId?: string;
}

export class DirectorIntentResolver {
  public static hydrateParams(toolName: string, rawParams: any, ctx: ResolveIntentContext): Record<string, any> {
    const params: Record<string, any> = {
      ...(rawParams || {}),
      projectId: ctx.projectId,
    };
    if (ctx.clipId && !params.clipId) {
      params.clipId = ctx.clipId;
    }
    return params;
  }

  public static checkEntityAndState(
    toolName: string,
    params: any,
    ctx: ResolveIntentContext,
    allowPendingUpstream = false
  ): ToolStateValidationResult {
    if (!ctx.projectId) return { ok: true, data: params };
    const spec = ctx.specs.find((s) => s.toolName === toolName);
    if (spec?.validateState) {
      return spec.validateState(params, {
        projectId: ctx.projectId,
        clipId: ctx.clipId,
        allowPendingUpstream,
      });
    }
    return { ok: true, data: params };
  }

  public static resolve(ctx: ResolveIntentContext): SessionActionIntent | null {
    const { args, specs, pendingProposal } = ctx;
    if (!args || typeof args !== 'object') return null;

    const action = args.action;
    if (!(INTENT_ACTIONS as readonly string[]).includes(action)) {
      throw new Error('意图动作无效');
    }
    if (args.invalidatePendingProposal === true && action !== 'chat_only') {
      throw new Error('旧提案失效标记仅可用于澄清对话，不能同时批准执行');
    }

    if (action === 'chat_only' || action === 'pause_plan' || action === 'resume_plan') {
      return {
        action,
        title: '',
        params: {},
        reply: args.reply || '',
      };
    }

    let description = typeof args.description === 'string' ? args.description.trim() : '';
    if ((action === 'propose' || action === 'modify') && !description) {
      description = typeof args.title === 'string' && args.title.trim()
        ? args.title.trim()
        : '执行当前制片工序方案';
    }

    if (action === 'approve' && !pendingProposal) {
      return {
        action: 'chat_only',
        title: '',
        params: {},
        reply: '当前没有待确认的方案。请说明要执行的内容，我会先提交方案供你确认。',
      };
    }

    const hasExplicitOps = Array.isArray(args.operations) && args.operations.length > 0;
    const hasExplicitTool = Boolean(args.tool || args.targetTool);
    const inheritPendingOps = action === 'approve' || (action === 'modify' && !hasExplicitOps && !hasExplicitTool);
    const rawOperations = inheritPendingOps
      ? pendingProposal?.operations
      : args.operations;
    const hasOperations = Array.isArray(rawOperations) && rawOperations.length > 0;
    const requestedToolName = inheritPendingOps
      ? pendingProposal?.tool
      : (args.tool || args.targetTool);

    if ((action === 'propose' || action === 'modify') && !requestedToolName && !hasOperations) {
      throw new Error('当前提案缺少明确的目标工具，已阻止执行，请先澄清要修改或生成的具体内容');
    }

    const matchedSpec = specs.find((s) => s.toolName === requestedToolName);
    if (requestedToolName && !matchedSpec) {
      throw new Error(`当前阶段不支持工序: ${requestedToolName}`);
    }

    let operations: Array<{ tool: string; title: string; params: any }> | undefined;

    if (hasOperations) {
      const filteredOps: Array<{ tool: string; title: string; params: any }> = [];
      let skippedCount = 0;
      let plannedReplan = false;
      const plannedLookdevIds = new Set<string>();

      let lastSkippedReply: string | undefined;
      for (const operation of rawOperations) {
        const operationTool = operation.tool || operation.targetTool;
        const spec = specs.find((item) => item.toolName === operationTool);
        if (!spec) throw new Error(`当前阶段不支持工序: ${operationTool}`);

        const hydrated = DirectorIntentResolver.hydrateParams(operationTool, operation.params, ctx);

        if (spec.unlocksDownstreamOnBatch) {
          plannedReplan = true;
        } else if (spec.producesTargetEntity && hydrated.targetId) {
          plannedLookdevIds.add(hydrated.targetId);
        }

        const allowUpstream = plannedReplan ||
          Boolean(hydrated.targetId && plannedLookdevIds.has(hydrated.targetId));

        const check = DirectorIntentResolver.checkEntityAndState(operationTool, hydrated, ctx, allowUpstream);
        if (!check.ok) {
          return {
            action: 'chat_only',
            title: '',
            params: {},
            reply: check.message,
          };
        }
        if (check.alreadyProcessed) {
          skippedCount++;
          lastSkippedReply = check.alreadyProcessedReply;
          continue;
        }

        const parsed = spec.schema.safeParse(check.data);
        if (!parsed.success) {
          throw new Error(`${spec.title} 参数不完整: ${parsed.error.issues.map((issue) => issue.path.join('.')).join('、')}`);
        }

        filteredOps.push({
          tool: spec.toolName,
          title: operation.title || spec.title,
          params: parsed.data,
        });
      }

      if (filteredOps.length === 0 && skippedCount > 0) {
        return {
          action: 'chat_only',
          title: '',
          params: {},
          reply: lastSkippedReply || '所选目标均已处理完成，无需重复执行。',
        };
      }

      operations = filteredOps;
    }

    const toolName = requestedToolName || matchedSpec?.toolName;
    const title = args.title || pendingProposal?.title || matchedSpec?.title || '制片工序任务';

    const rawPlanScope: PlanScope | undefined =
      args.planScope && typeof args.planScope === 'object'
        ? {
            ...(args.planScope.endPhase ? { endPhase: args.planScope.endPhase } : {}),
            ...(Array.isArray(args.planScope.targetClipIds) && args.planScope.targetClipIds.length > 0
              ? { targetClipIds: args.planScope.targetClipIds }
              : {}),
            ...(args.planScope.onlyStale === true ? { onlyStale: true } : {}),
          }
        : undefined;
    const effectivePlanScope: PlanScope | undefined =
      action === 'approve'
        ? pendingProposal?.planScope
        : action === 'modify'
        ? (rawPlanScope && Object.keys(rawPlanScope).length > 0
            ? { ...(pendingProposal?.planScope || {}), ...rawPlanScope }
            : pendingProposal?.planScope)
        : (rawPlanScope && Object.keys(rawPlanScope).length > 0 ? rawPlanScope : undefined);

    if (action === 'approve') {
      if (!pendingProposal) {
        throw new Error('当前没有可批准的待审提案');
      }

      if (operations && operations.length > 0) {
        return {
          action: 'approve',
          ...(toolName ? { tool: toolName } : {}),
          title: pendingProposal.title || title,
          params: DirectorIntentResolver.hydrateParams(toolName || '', pendingProposal.params || {}, ctx),
          operations,
          ...(effectivePlanScope ? { planScope: effectivePlanScope } : {}),
          ...(pendingProposal.planPhases ? { planPhases: pendingProposal.planPhases } : {}),
          description: pendingProposal.description,
        };
      }

      const finalParams = DirectorIntentResolver.hydrateParams(toolName || '', pendingProposal.params || {}, ctx);
      if (!matchedSpec) throw new Error('当前待审方案缺少有效的目标工序');
      const validatedParams = matchedSpec.schema.safeParse(finalParams);
      if (!validatedParams.success) {
        const details = validatedParams.error.issues
          .map((issue) => issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message)
          .join('；');
        throw new Error(`${matchedSpec.title} 提案参数已失效，请重新生成方案：${details}`);
      }

      return {
        action: 'approve',
        tool: toolName,
        title: pendingProposal.title || title,
        params: validatedParams.data,
        ...(effectivePlanScope ? { planScope: effectivePlanScope } : {}),
        description: pendingProposal.description,
      };
    }

    if (action === 'modify') {
      const sameTool = Boolean(toolName && pendingProposal?.tool && toolName === pendingProposal.tool);
      let mergedParams: Record<string, any> = DirectorIntentResolver.hydrateParams(
        toolName || '',
        {
          ...(sameTool ? (pendingProposal?.params || {}) : {}),
          ...(args.params || {}),
        },
        ctx
      );

      if (!operations && matchedSpec) {
        const check = DirectorIntentResolver.checkEntityAndState(toolName || '', mergedParams, ctx, false);
        if (!check.ok) {
          return {
            action: 'chat_only',
            title: '',
            params: {},
            reply: check.message,
          };
        }
        const validated = matchedSpec.schema.safeParse(check.data);
        if (!validated.success) {
          const details = validated.error.issues
            .map((issue) => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
            .join('；');
          throw new Error(`${matchedSpec.title} 参数不完整：${details}`);
        }
        mergedParams = validated.data;
      }
      const cleanTitle = title.replace(/^【修改方案】\s*/, '');

      const finalOps = operations && operations.length > 0
        ? operations
        : (toolName && matchedSpec ? [{ tool: toolName, title: `【修改方案】${cleanTitle}`, params: mergedParams }] : undefined);
      const { planPhases: modifyPhases, planScope: modifyScope } = resolvePlannedPhasesAndScope(
        args.plannedPhases,
        specs,
        finalOps?.[0]?.tool || toolName,
        effectivePlanScope
      );

      return {
        action: 'modify',
        tool: toolName,
        title: `【修改方案】${cleanTitle}`,
        params: mergedParams,
        ...(finalOps ? { operations: finalOps } : {}),
        ...(modifyScope ? { planScope: modifyScope } : {}),
        ...(modifyPhases ? { planPhases: modifyPhases } : {}),
        description,
      };
    }

    let finalProposeParams: Record<string, any> = DirectorIntentResolver.hydrateParams(
      toolName || '',
      args.params || {},
      ctx
    );

    if (!operations && matchedSpec) {
      const check = DirectorIntentResolver.checkEntityAndState(toolName || '', finalProposeParams, ctx, false);
      if (!check.ok) {
        return {
          action: 'chat_only',
          title: '',
          params: {},
          reply: check.message,
        };
      }
      if (check.alreadyProcessed) {
        return {
          action: 'chat_only',
          title: '',
          params: {},
          reply: check.alreadyProcessedReply || '目标已处理完成，无需重复执行。',
        };
      }
      const validated = matchedSpec.schema.safeParse(check.data);
      if (!validated.success) {
        const details = validated.error.issues
          .map((issue) => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
          .join('；');
        throw new Error(`${matchedSpec.title} 参数不完整：${details}`);
      }
      finalProposeParams = validated.data;
    }

    let cleanProposeTitle = title;
    if (/复盘|自愈|待审/.test(cleanProposeTitle)) {
      const entityLabel = formatPipelineEntityLabel(finalProposeParams);
      const stageName = matchedSpec?.stageName || matchedSpec?.title || '制片工序任务';
      cleanProposeTitle = entityLabel ? `${entityLabel} · ${stageName}` : stageName;
    }

    const finalOperations = operations && operations.length > 0
      ? operations
      : (toolName && matchedSpec ? [{ tool: toolName, title: cleanProposeTitle, params: finalProposeParams }] : undefined);
    const { planPhases: proposePhases, planScope: proposeScope } = resolvePlannedPhasesAndScope(
      args.plannedPhases,
      specs,
      finalOperations?.[0]?.tool || toolName,
      effectivePlanScope
    );

    return {
      action: 'propose',
      tool: toolName,
      title: cleanProposeTitle,
      params: finalProposeParams,
      ...(finalOperations ? { operations: finalOperations } : {}),
      ...(proposeScope ? { planScope: proposeScope } : {}),
      ...(proposePhases ? { planPhases: proposePhases } : {}),
      description,
    };
  }
}

function resolvePlannedPhasesAndScope(
  rawPhases: any,
  specs: SubmittableToolSpec[],
  startTool: string | undefined,
  baseScope: PlanScope | undefined
): { planPhases?: any[]; planScope?: PlanScope } {
  const phaseIdToEndPhase: Record<string, 'planner' | 'lookdev' | 'storyboard' | 'game'> = {
    phase_planner: 'planner',
    phase_lookdev: 'lookdev',
    phase_storyboard: 'storyboard',
    phase_game: 'game',
  };

  if (Array.isArray(rawPhases) && rawPhases.length > 0) {
    const validTools = new Set(specs.map((s) => s.toolName));
    const isKnownDirectorTool = (t: string) =>
      validTools.has(t) || t.startsWith('planner.') || t.startsWith('film.') || t.startsWith('game.');
    const normalizedPhases = rawPhases
      .filter((p) => p && typeof p.phaseTitle === 'string' && Array.isArray(p.tools) && p.tools.length > 0)
      .map((p) => {
        const tools = p.tools
          .filter((t: any) => t && typeof t.tool === 'string' && isKnownDirectorTool(t.tool))
          .map((t: any) => ({
            tool: t.tool,
            label: String(t.label || t.tool),
            ...(t.dynamic ? { dynamic: true } : {}),
          }));
        const canonicalPhaseId = tools[0]?.tool ? buildPlanStepDescriptor(tools[0].tool).phaseId : String(p.phaseId || '');
        return {
          phaseId: canonicalPhaseId || String(p.phaseId || 'phase_custom'),
          phaseTitle: String(p.phaseTitle).trim(),
          tools,
        };
      })
      .filter((p) => p.tools.length > 0);

    if (normalizedPhases.length > 0) {
      const lastPhase = normalizedPhases[normalizedPhases.length - 1];
      const lastTool = lastPhase.tools[lastPhase.tools.length - 1]?.tool;
      const derivedEndPhase = phaseIdToEndPhase[lastPhase.phaseId] || baseScope?.endPhase;
      const nextScope: PlanScope | undefined =
        normalizedPhases.length > 1 || (derivedEndPhase && derivedEndPhase !== 'planner') || baseScope
          ? {
              ...(baseScope || {}),
              ...(derivedEndPhase ? { endPhase: derivedEndPhase } : {}),
              ...(lastTool ? { endTool: lastTool } : {}),
            }
          : baseScope;
      return {
        planPhases: normalizedPhases.length > 1 || (derivedEndPhase && derivedEndPhase !== 'planner') ? normalizedPhases : undefined,
        planScope: nextScope && Object.keys(nextScope).length > 0 ? nextScope : undefined,
      };
    }
  }

  const fallbackPhases = buildPlanPhasesPreview(startTool, baseScope?.endPhase);
  return {
    planPhases: fallbackPhases,
    planScope: baseScope,
  };
}

export interface IntentRepairContext {
  sessionId: string;
  agent: Agent;
  workingMessages: CoreMessage[];
  existingSpeech: string;
  errorMessage: string;
  resolveIntent: (args: any) => any;
  abortSignal?: AbortSignal;
}

export class IntentRepairEngine {
  public static async repair(ctx: IntentRepairContext): Promise<{ intent: any; reply?: string } | null> {
    const correctionPrompt = `【系统参数纠偏】刚才调用 emit_director_intent 未成功解析，原因：${ctx.errorMessage}。请严格依据系统提示词中的【导演意图决策漏斗】与工具参数 Schema 约束，重新调用 emit_director_intent 补全合法参数。`;

    let repairMessages: CoreMessage[];
    if (ctx.existingSpeech) {
      repairMessages = [
        ...ctx.workingMessages,
        { role: 'assistant', content: ctx.existingSpeech },
        { role: 'user', content: correctionPrompt },
      ];
    } else if (ctx.workingMessages.length > 0) {
      const cloned = [...ctx.workingMessages];
      const last = cloned[cloned.length - 1];
      if (last.role === 'user' && typeof last.content === 'string') {
        cloned[cloned.length - 1] = { role: 'user', content: `${last.content}\n\n${correctionPrompt}` };
        repairMessages = cloned;
      } else {
        repairMessages = [
          ...cloned,
          { role: 'assistant', content: '我需要补齐可执行方案的结构化参数。' },
          { role: 'user', content: correctionPrompt },
        ];
      }
    } else {
      repairMessages = [{ role: 'user', content: correctionPrompt }];
    }

    const retryResult = await streamAgentWithCompat(ctx.agent, repairMessages, {
      maxSteps: 1,
      toolChoice: 'required',
      abortSignal: ctx.abortSignal,
    });

    for await (const _chunk of retryResult.textStream) {
      // 静默消费流，确保 toolCalls 收敛完成且不向前端重复推字
    }

    const retryToolCalls = await retryResult.toolCalls;
    if (!Array.isArray(retryToolCalls) || retryToolCalls.length === 0) return null;
    const retryCall = retryToolCalls[0];
    if (retryCall.toolName !== EMIT_DIRECTOR_INTENT_TOOL_NAME) return null;

    const intent = ctx.resolveIntent(retryCall.args);
    const reply = typeof retryCall.args?.reply === 'string' ? retryCall.args.reply.trim() : undefined;
    console.log(`[IntentRepairEngine:${ctx.sessionId}] 静默自愈纠偏成功，已自动补全合法提案`);
    return { intent, reply };
  }
}
