import type { Agent } from '@mastra/core/agent';
import type { CoreMessage } from 'ai';
import type { PlanScope, SessionActionIntent, ToolStateValidationResult } from '../types.js';
import {
  compileFixedPipelineIntent,
  FIXED_PIPELINE_NODES,
  isMeaningfulStoryBrief,
  resolveProjectStoryBrief,
  type FixedPipelineNode,
} from '../plan/fixed-pipeline.js';
import { buildOperationGroups, formatPipelineEntityLabel } from '../plan/plan-steps.js';
import { buildPlanPhasesPreview, findStageByTool, isKnownStopTool, PIPELINE_FINAL_STOP } from '../plan/pipeline-catalog.js';
/**
 * agents/runtime/intent/tool.ts
 * 制片意图策略、规则规约与 Mastra Tool 工厂单一事实来源 (SSOT)
 */

import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { ProjectStore } from '../../project-store/ProjectStore.js';
import type { SubmittableToolSpec } from '../types.js';

export const INTENT_ACTIONS = ['propose', 'modify', 'approve', 'pause_plan', 'resume_plan', 'chat_only'] as const;
export type IntentActionType = (typeof INTENT_ACTIONS)[number];

export interface IntentToolContextOptions {
  hasPendingProposal?: boolean;
  hasRunningPlan?: boolean;
  hasPausedPlan?: boolean;
}

export const REPLY_ONLY_TOOL_NAME = 'reply_only';
export const CONTROL_PLAN_TOOL_NAME = 'control_plan';
export const PLAN_PIPELINE_TOOL_NAME = 'plan_pipeline';
export const DIRECTOR_INTENT_TOOL_NAMES = [
  REPLY_ONLY_TOOL_NAME,
  CONTROL_PLAN_TOOL_NAME,
  PLAN_PIPELINE_TOOL_NAME,
] as const;

export function isDirectorIntentToolName(name: unknown): boolean {
  return typeof name === 'string' && (DIRECTOR_INTENT_TOOL_NAMES as readonly string[]).includes(name);
}

/** 将 3 个高内聚意图工具的参数归一化为内部统一的 { action, ... } 契约 */
export function normalizeIntentToolCallArgs(toolName: string, rawArgs: any): any {
  const args = rawArgs && typeof rawArgs === 'object' ? { ...rawArgs } : {};
  if (toolName === REPLY_ONLY_TOOL_NAME) {
    return { ...args, action: 'chat_only' };
  }
  if (toolName === CONTROL_PLAN_TOOL_NAME) {
    const rawAct = String(args.action || '').trim();
    const mapped =
      rawAct === 'pause' || rawAct === 'pause_plan'
        ? 'pause_plan'
        : rawAct === 'resume' || rawAct === 'resume_plan'
          ? 'resume_plan'
          : 'approve';
    return { ...args, action: mapped };
  }
  if (toolName === PLAN_PIPELINE_TOOL_NAME) {
    const mode = args.mode === 'modify' ? 'modify' : 'propose';
    const { mode: _omit, ...rest } = args;
    return { ...rest, action: mode };
  }
  return args;
}

export class IntentPolicy {
  public static renderFunnelMatrix(): string {
    return `### 【导演意图决策漏斗（3 工具职责分离）】

每轮**必须且仅调用以下 1 个意图工具**收口（严禁在工具之外重复长篇大论）：

1. **\`reply_only\`（纯沟通 / 咨询 / 讨论）**
   - 仅当用户在**提问、咨询或纯聊天讨论**（如“悬疑题材怎么设计分支？”“现在卡在哪了？”），或明确否定旧卡且未给出新方向时调用（此时设 \`invalidatePendingProposal: true\`）。
   - **重要**：空项目下只要用户给出了题材、风格或创作指令（哪怕只有简短几个字的题材关键词），**禁止反问设定**——直接由你自主构思一版完整高质感创意并调用 \`plan_pipeline\` 出全流程方案卡（用户若想改设定会直接改卡）。

2. **\`control_plan\`（纯审批 / 暂停 / 恢复 —— 仅存在待审卡或在跑/暂停计划时挂载）**
   - 待审卡获明确**纯同意**（无附加修改条件、无范围限定、无纠正或质疑）→ \`action: "approve"\`（仅传 \`action\` 与 \`reply\`）；
   - 凡包含范围限定、纠正、重申或质疑（如“同意，但只做第1幕”“我要你就做片段1”“我说的是 X”“先只定妆角色”）→ **严禁直接 approve**，必须改用 \`plan_pipeline(mode: "modify")\` 刷新方案卡待确认；
   - 暂停 / 恢复当前后台计划 → \`action: "pause"\` / \`action: "resume"\`。

3. **\`plan_pipeline\`（全流程规划 / 修改提案 / 局部微调）**
   - 存在待审卡要调整时 \`mode: "modify"\`，其余新提案用 \`mode: "propose"\`。
   - **主线推进（推荐：只填 \`endNode\`，禁止手写 \`operations\`）**：
     * 固定顺序：\`planner.screenplay_writer → film.asset_manifest → film.lookdev → film.shooting_script → film.shot_video → game.prd → game.assembly\`（系统自动从首个未完成节点起跑，绝不跳步）。
     * **默认全流程（\`endNode: "${PIPELINE_FINAL_STOP}"\`）**：除非创作者明确限定停在某中间阶段（如“先只出剧本”“先做到角色定妆”），否则**一律填 \`"${PIPELINE_FINAL_STOP}"\`**；严禁用 \`reply_only\` 劝用户先跑前置阶段。
     * \`planScope\`（可选筛选）：按需填 \`targetActs\`（第几幕）、\`targetEntityKinds\`（\`["character" | "location" | "item"]\`，如“只定妆角色”填 \`["character"]\`）、\`targetEntities\`（指定实体名或 \`"主角"\`）、\`targetClipIds\`、\`targetShotIds\`、\`onlyStale\`。
   - **局部微调（仅回头改已完成实体/镜头）**：填写单步 \`operations\`（不填 \`endNode\`）。

4. **对白要求（\`reply\`）**：1~3 句高信噪比中文，严禁泄露内部工具名。

#### 决策示例
- **待审纯放行**：\`control_plan({ action: "approve", reply: "收到确认，方案已锁定，立即开跑。" })\`
- **空项目全流程成品**：\`plan_pipeline({ mode: "propose", title: "互动影游 · 《<片名>》", description: "从剧本到可玩成品全流程推进", endNode: "${PIPELINE_FINAL_STOP}", userPrompt: "...", reply: "已规划全流程方案卡片，请审阅授权。" })\`
- **空项目只做到角色定妆**：\`plan_pipeline({ mode: "propose", title: "互动剧本与角色定妆 · 《<片名>》", description: "先出剧本与清单，落盘后仅完成角色定妆即收工", endNode: "film.lookdev", planScope: { targetEntityKinds: ["character"] }, userPrompt: "...", reply: "已规划至角色定妆的方案卡片，请审阅授权。" })\`
- **调整待审卡为仅主角定妆**：\`plan_pipeline({ mode: "modify", title: "互动剧本与主角定妆", description: "收窄至主角定妆即收工", endNode: "film.lookdev", planScope: { targetEntities: ["主角"] }, reply: "已按要求收窄至主角定妆，请审阅授权。" })\``;
  }
}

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

  // 面向模型的范围筛选只保留业务级筛选字段；stopAfter / followUps 属于固定流水线编译器内部产物，不再暴露给模型拼装
  const planScopeSchema = z.object({
    targetActs: z.array(z.number().int().min(1).max(12)).min(1).max(12).nullish()
      .describe('纵向范围：只做第几幕（幕序号数组，从 1 起）'),
    targetClipIds: z.array(z.string().trim().min(1)).nullish()
      .describe('可选分幕作用域：仅推进指定分幕/结局 ID 列表'),
    targetShotIds: z.array(z.string().trim().min(1)).nullish()
      .describe('可选镜头作用域：仅推进指定 shotId'),
    targetEntityKinds: z.array(z.enum(['character', 'location', 'item'])).nullish()
      .describe('可选实体类别筛选：仅定妆角色(character) / 场景(location) / 道具(item)'),
    targetEntities: z.array(z.string().trim().min(1)).nullish()
      .describe('可选实体作用域：仅定妆指定实体，可填实体名、ID 或戏份（如“主角”）'),
    onlyStale: z.boolean().nullish()
      .describe('可选增量重排开关：当上游修改产生脏资产（staleMap）且需按最新上游重跑受影响下游时设为 true'),
  });

  const tools: Record<string, any> = {};

  // 1. 纯沟通 / 澄清工具（始终挂载）
  const replyOnlySchema = z.object({
    reply: z.string().describe('面向创作者的自然语言回复（1~3 句说清结论或澄清问题）'),
    ...(allowPendingActions
      ? {
          invalidatePendingProposal: z
            .boolean()
            .nullish()
            .describe('仅当用户明确否定旧方案但仍需澄清才能出新方案时设为 true'),
        }
      : {}),
  });
  tools[REPLY_ONLY_TOOL_NAME] = createTool({
    id: REPLY_ONLY_TOOL_NAME,
    description: '纯文字沟通、回答疑问、汇报终态或请求澄清（不创建或改动执行方案）。',
    inputSchema: replyOnlySchema,
    execute: async () => ({ accepted: true, action: 'chat_only' }),
  });

  // 2. 计划控制工具（仅存在待审卡 / 在跑计划 / 暂停计划时挂载；职责严格限定为纯控制，不含范围修改）
  const controlActions: Array<'approve' | 'pause' | 'resume'> = !isSystemTrigger
    ? [
        ...(allowPendingActions ? (['approve'] as const) : []),
        ...(hasRunningPlan ? (['pause'] as const) : []),
        ...(hasPausedPlan ? (['resume'] as const) : []),
      ]
    : [];
  if (controlActions.length > 0) {
    const controlActionEnum = z.enum(
      controlActions as ['approve' | 'pause' | 'resume', ...Array<'approve' | 'pause' | 'resume'>]
    );
    const controlPlanSchema = z.object({
      action: controlActionEnum.describe(`选择控制动作（${controlActions.join('/')}）`),
      reply: z.string().describe('面向创作者的简明确认回复（1~2 句）'),
    });
    tools[CONTROL_PLAN_TOOL_NAME] = createTool({
      id: CONTROL_PLAN_TOOL_NAME,
      description: '控制已有方案或运行中计划：仅当创作者明确纯同意且无任何范围限定、纠正或质疑时批准待审卡（approve），或暂停（pause）/恢复（resume）。凡含“只做/就做/我说的是 X”等范围限定或纠正，严禁调用本工具，应改调 plan_pipeline(mode: "modify")。',
      inputSchema: controlPlanSchema,
      execute: async (input) => ({ accepted: true, action: (input as any)?.action || 'approve' }),
    });
  }

  // 3. 制片规划 / 修改方案工具（系统复盘且已有待审卡时不挂载，防止覆盖用户待审卡）
  const allowPlanPipeline = !(isSystemTrigger && hasPendingProposal);
  if (allowPlanPipeline) {
    const allowedModes: Array<'propose' | 'modify'> = allowPendingActions ? ['modify'] : ['propose'];
    const modeEnum = z.enum(allowedModes as ['propose' | 'modify', ...Array<'propose' | 'modify'>]);
    const planPipelineSchema = z.object({
      mode: modeEnum.describe(
        allowPendingActions ? '存在待审卡时调整方案统一填 modify' : '发起新制片方案统一填 propose'
      ),
      title: z.string().describe('方案主标题（严禁包含“复盘/自愈/已完成”等状态词）'),
      description: z.string().describe('方案简明业务说明（不含内部工具名）'),
      reply: z.string().describe('面向创作者的自然语言发言（1~3 句说清方案要点）'),
      endNode: z
        .enum(FIXED_PIPELINE_NODES)
        .nullish()
        .describe(
          `主线推进推荐写法：填固定流水线终点（除非创作者明确要求停在某中间阶段，否则一律默认填 "${PIPELINE_FINAL_STOP}" 规划全流程），系统自动从当前首个未完成节点起跑，严禁跳步，无需手写 operations`
        ),
      userPrompt: z
        .string()
        .nullish()
        .describe(
          '空项目首次定题材或用户明确改写故事设定时填写；仅调整执行范围（如“先做到主角定妆”）时必须留空，系统直接读取已落盘的 project.meta.storyBrief，严禁填入流程范围说明'
        ),
      planScope: planScopeSchema
        .nullish()
        .describe('可选范围筛选（targetActs / targetEntityKinds / targetEntities / targetShotIds / onlyStale）'),
      operations: z
        .array(operationSchema)
        .nullish()
        .describe('仅局部修改已完成实体/镜头时填写；主线推进只填 endNode'),
    });
    tools[PLAN_PIPELINE_TOOL_NAME] = createTool({
      id: PLAN_PIPELINE_TOOL_NAME,
      description: '规划新的全流程/阶段制片方案（propose），调整待审方案（modify），或对已完成实体/镜头发起单步微调。',
      inputSchema: planPipelineSchema,
      execute: async (input) => ({ accepted: true, action: (input as any)?.mode || 'propose' }),
    });
  }

  return tools;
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

/**
 * 范围归一：模型给的 stopAfter 折算为 endTool + endPhase 落库，编排器只认这两个字段。
 * 与待审方案的范围合并时，横向（停点）/ 纵向（幕）/ 增量三组各自整体替换：
 * 创作者提到了哪一组就换哪一组，没提到的沿用待审方案，避免旧停点残留到缩小后的范围里。
 */
export function normalizePlanScope(
  raw: any,
  inherited?: PlanScope | null,
  _specs: SubmittableToolSpec[] = []
): PlanScope | undefined {
  if (!raw || typeof raw !== 'object') {
    return inherited && Object.keys(inherited).length > 0 ? { ...inherited } : undefined;
  }
  const inherit = (pick: (scope: PlanScope) => PlanScope): PlanScope =>
    inherited ? pick(inherited) : {};
  const horizontalOf = (scope: PlanScope): PlanScope => ({
    ...(scope.endPhase ? { endPhase: scope.endPhase } : {}),
    ...(scope.endTool ? { endTool: scope.endTool } : {}),
    ...(scope.followUps?.length ? { followUps: [...scope.followUps] } : {}),
  });
  const verticalOf = (scope: PlanScope): PlanScope => ({
    ...(scope.targetClipIds?.length ? { targetClipIds: scope.targetClipIds } : {}),
    ...(scope.targetShotIds?.length ? { targetShotIds: scope.targetShotIds } : {}),
    ...(scope.targetEntityKinds?.length ? { targetEntityKinds: scope.targetEntityKinds } : {}),
    ...(scope.targetEntities?.length ? { targetEntities: scope.targetEntities } : {}),
    ...(scope.targetActs?.length ? { targetActs: scope.targetActs } : {}),
  });

  const stopAfter = typeof raw.stopAfter === 'string' ? raw.stopAfter.trim() : '';
  const endPhase = typeof raw.endPhase === 'string' ? (raw.endPhase.trim() as PlanScope['endPhase']) : undefined;
  const endTool = typeof raw.endTool === 'string' ? raw.endTool.trim() : '';
  const rawFollowUps = Array.isArray(raw.followUps) ? raw.followUps : [];
  const followUps = rawFollowUps
    .filter((value: unknown): value is string => typeof value === 'string' && Boolean(value.trim()))
    .map((value: string) => value.trim());
  for (const stop of [stopAfter, ...followUps]) {
    if (stop && !isKnownStopTool(stop)) throw new Error(`当前流水线不支持停点: ${stop}`);
  }
  const horizontalSpecified = Boolean(stopAfter || endTool || endPhase || followUps.length);
  const clipIds = Array.isArray(raw.targetClipIds) ? raw.targetClipIds.filter(Boolean) : [];
  const shotIds = Array.isArray(raw.targetShotIds) ? raw.targetShotIds.filter(Boolean) : [];
  const entityKinds = Array.isArray(raw.targetEntityKinds)
    ? raw.targetEntityKinds.filter((k: unknown): k is 'character' | 'location' | 'item' =>
        k === 'character' || k === 'location' || k === 'item'
      )
    : [];
  const entities = Array.isArray(raw.targetEntities) ? raw.targetEntities.filter(Boolean) : [];
  const acts = Array.isArray(raw.targetActs)
    ? raw.targetActs.filter((n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 1)
    : [];

  const inheritedFinalTarget =
    inherited?.followUps?.length
      ? inherited.followUps[inherited.followUps.length - 1]
      : inherited?.endTool;
  const echoesInheritedHorizontal =
    Boolean(inherited) &&
    followUps.length === 0 &&
    !endPhase &&
    Boolean(stopAfter || endTool) &&
    (stopAfter || endTool) === inheritedFinalTarget;

  let horizontal: PlanScope;
  if (echoesInheritedHorizontal) {
    // 模型在 approve 时常顺手复述待审卡的最终停点（如 stopAfter: "film.lookdev"），
    // 若与待审卡的终点/检查点终标完全一致，不得破坏原有的 endTool + followUps 隐藏检查点拆段。
    horizontal = inherit(horizontalOf);
  } else if (stopAfter) {
    horizontal = { endTool: stopAfter, endPhase: findStageByTool(stopAfter).endPhase };
  } else if (endTool) {
    horizontal = { endTool, endPhase: findStageByTool(endTool).endPhase };
  } else if (endPhase) {
    horizontal = { endPhase };
  } else {
    horizontal = inherit(horizontalOf);
  }

  // 横向整组替换：本次显式给了不同停点/检查点，就丢掉旧队列；完全没提或仅复述原终标则沿用待审方案
  const nextFollowUps = followUps.length
    ? followUps
    : horizontalSpecified && !echoesInheritedHorizontal
      ? []
      : (inherited?.followUps?.length ? [...inherited.followUps] : []);
  const vertical = clipIds.length || shotIds.length || entityKinds.length || entities.length || acts.length
    ? {
        ...(clipIds.length ? { targetClipIds: clipIds } : {}),
        ...(shotIds.length ? { targetShotIds: shotIds } : {}),
        ...(entityKinds.length ? { targetEntityKinds: entityKinds } : {}),
        ...(entities.length ? { targetEntities: entities } : {}),
        ...(acts.length ? { targetActs: acts } : {}),
      }
    : inherit(verticalOf);
  const incremental = raw.onlyStale === true || inherited?.onlyStale === true ? { onlyStale: true } : {};

  const next: PlanScope = {
    ...horizontal,
    ...(nextFollowUps.length ? { followUps: nextFollowUps } : {}),
    ...vertical,
    ...incremental,
  };
  return Object.keys(next).length > 0 ? next : undefined;
}

/** 自愈纠偏时附给模型的合法取值，让它知道范围能怎么填 */
export function renderIntentRepairHints(specs: SubmittableToolSpec[]): string {
  const tools = specs.map((spec) => `${spec.toolName}（${spec.title}）`).join('、');
  return [
    `可用工序（operations[].tool 只能取以下值）：${tools}`,
    `主线终点（endNode 只能取以下值）：${FIXED_PIPELINE_NODES.join('、')}`,
    '范围填法：主线推进只填 endNode + 可选 planScope（targetActs / targetEntityKinds / targetEntities / targetShotIds / onlyStale），不要手写 operations。',
    '有待审方案且创作者纯同意执行：调 control_plan({ action: "approve", reply })；若附带修改范围或条件，改调 plan_pipeline(mode: "modify") 刷新方案卡。',
    '纯提问、咨询或需求有歧义时调用 reply_only。',
  ].join('\n');
}

export class DirectorIntentResolver {
  public static hydrateParams(_toolName: string, rawParams: any, ctx: ResolveIntentContext): Record<string, any> {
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
    const { specs, pendingProposal } = ctx;
    if (!ctx.args || typeof ctx.args !== 'object') return null;

    // 有序计划数组 → operations + planScope：编译结果只在模型未显式给 operations 时注入，
    // 之后所有门禁校验、参数水合、停点归一都走原链路，执行层零改动。
    const args = { ...ctx.args };

    // 无论模型走 endNode 还是手写 operations，只要携带有效的剧本 userPrompt，一律同步落盘至 project.meta.storyBrief，
    // 避免首轮手写 operations 导致后续改范围或失败复盘时丢失原始题材简报。
    const extractScreenplayBrief = (ops?: any[], directParams?: any): string | undefined => {
      if (Array.isArray(ops)) {
        for (const op of ops) {
          if (op?.tool === 'planner.screenplay_writer' && !op?.params?.instruction?.trim()) {
            if (isMeaningfulStoryBrief(op?.params?.userPrompt)) {
              return op.params.userPrompt.trim();
            }
          }
        }
      }
      if (!directParams?.instruction?.trim() && isMeaningfulStoryBrief(directParams?.userPrompt)) {
        return directParams.userPrompt.trim();
      }
      return undefined;
    };

    const explicitStoryBrief = isMeaningfulStoryBrief(args.userPrompt)
      ? args.userPrompt.trim()
      : extractScreenplayBrief(args.operations, args.params);
    const pendingStoryBrief = extractScreenplayBrief(pendingProposal?.operations, pendingProposal?.params);
    const resolvedStoryBrief = resolveProjectStoryBrief(ctx.projectId, explicitStoryBrief, pendingStoryBrief);

    // 若模型手写了 planner.screenplay_writer 且 userPrompt 被填成空/占位词，自动补回已锁定的故事简报
    if (Array.isArray(args.operations) && resolvedStoryBrief) {
      args.operations = args.operations.map((op: any) => {
        if (
          op?.tool === 'planner.screenplay_writer' &&
          !op?.params?.instruction?.trim() &&
          !isMeaningfulStoryBrief(op?.params?.userPrompt)
        ) {
          return {
            ...op,
            params: { ...(op.params || {}), userPrompt: resolvedStoryBrief },
          };
        }
        return op;
      });
    }

    // 固定流水线极简主线模式：模型只给 endNode，由确定性编译器自动推导起点与隐藏检查点
    // 故事创意简报作为项目级一等状态落盘在 project.meta.storyBrief，绝不拿流程 description 冒充故事题材
    if (args.endNode && !args.operations?.length) {
      const compiledFixed = compileFixedPipelineIntent({
        projectId: ctx.projectId,
        endNode: args.endNode as FixedPipelineNode,
        userPrompt: resolvedStoryBrief,
        clipId: ctx.clipId,
        scope: args.planScope,
      });
      if (compiledFixed) {
        args.operations = compiledFixed.operations;
        args.planScope = { ...(args.planScope || {}), ...compiledFixed.planScope };
      }
    }
    ctx.args = args;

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

    const rawOperations = action === 'approve'
      ? pendingProposal?.operations
      : args.operations;
    const hasOperations = Array.isArray(rawOperations) && rawOperations.length > 0;
    const requestedToolName = action === 'approve'
      ? pendingProposal?.tool
      : (args.tool || args.targetTool);

    if ((action === 'propose' || action === 'modify') && !requestedToolName && !hasOperations) {
      throw new Error('当前提案缺少明确的目标工具，已阻止执行，请先澄清要修改或生成的具体内容');
    }

    // 范围继承规则：
    // - approve 沿用待审方案未提及的组；
    // - modify 若通过 endNode 重排主线，或显式给出局部 operations（如单镜/单实体重做），均不偷偷继承旧卡的跨阶段 endPhase / targetShotIds。
    const isExplicitLocalOpsModify = action === 'modify' && !args.endNode && hasOperations;
    const shouldInheritPendingScope =
      action === 'approve' || (action === 'modify' && !args.endNode && !isExplicitLocalOpsModify);
    const effectivePlanScope: PlanScope | undefined = shouldInheritPendingScope
      ? normalizePlanScope(args.planScope, pendingProposal?.planScope, specs)
      : normalizePlanScope(args.planScope, undefined, specs);
    // 放行时仅当范围相对待审方案发生实质变更，待审卡上的阶段骨架才失效并交给编排器重新生成
    const canonicalPendingScope = normalizePlanScope(undefined, pendingProposal?.planScope, specs);
    const approveKeepsPendingPhases =
      action !== 'approve' || isSamePlanScope(effectivePlanScope, canonicalPendingScope);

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
      for (const operation of rawOperations as Array<{ tool: string; title: string; params: any }>) {
        const operationTool = operation.tool;
        const spec = specs.find((item) => item.toolName === operationTool);
        if (!spec) throw new Error(`当前阶段不支持工序: ${operationTool}`);

        const hydrated = DirectorIntentResolver.hydrateParams(operationTool, operation.params, ctx);

        // 必须先基于“前序已完成/已排队的上游步骤”计算 allowUpstream，再记录当前步骤产出，
        // 避免 film.lookdev 自己把自己加入 plannedLookdevIds 从而绕过前置 promptZh 校验。
        const allowUpstream = plannedReplan ||
          Boolean(hydrated.targetId && plannedLookdevIds.has(hydrated.targetId));

        const check = DirectorIntentResolver.checkEntityAndState(operationTool, hydrated, ctx, allowUpstream);
        if (!check.ok) {
          // 抛错触发 IntentRepairEngine 静默自愈纠偏（例如模型漏排前置 film.entity_spec 时自动补齐再出卡）
          throw new Error(check.message || `${spec.title} 前置条件未满足`);
        }

        if (spec.unlocksDownstreamOnBatch) {
          plannedReplan = true;
        } else if (spec.producesTargetEntity && hydrated.targetId) {
          plannedLookdevIds.add(hydrated.targetId);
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

    if (action === 'approve' && pendingProposal) {
      if (operations && operations.length > 0) {
        return {
          action: 'approve',
          ...(toolName ? { tool: toolName } : {}),
          title: pendingProposal.title || title,
          params: DirectorIntentResolver.hydrateParams(toolName || '', pendingProposal.params || {}, ctx),
          operations,
          ...(effectivePlanScope ? { planScope: effectivePlanScope } : {}),
          ...(approveKeepsPendingPhases && pendingProposal.planPhases ? { planPhases: pendingProposal.planPhases } : {}),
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
        ...(() => {
          const groups = !modifyPhases && finalOps ? buildOperationGroups(finalOps, ctx.specs) : undefined;
          return groups ? { operationGroups: groups } : {};
        })(),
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
      ...(() => {
        const groups = !proposePhases && operations ? buildOperationGroups(operations, ctx.specs) : undefined;
        return groups ? { operationGroups: groups } : {};
      })(),
      description,
    };
  }
}

function isSamePlanScope(a?: PlanScope, b?: PlanScope): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const sameArr = (x?: readonly unknown[], y?: readonly unknown[]) => {
    const ax = x || [];
    const ay = y || [];
    return ax.length === ay.length && ax.every((v, i) => v === ay[i]);
  };
  return (
    (a.endPhase || undefined) === (b.endPhase || undefined) &&
    (a.endTool || undefined) === (b.endTool || undefined) &&
    Boolean(a.onlyStale) === Boolean(b.onlyStale) &&
    sameArr(a.followUps, b.followUps) &&
    sameArr(a.targetActs, b.targetActs) &&
    sameArr(a.targetClipIds, b.targetClipIds) &&
    sameArr(a.targetShotIds, b.targetShotIds) &&
    sameArr(a.targetEntityKinds, b.targetEntityKinds) &&
    sameArr(a.targetEntities, b.targetEntities)
  );
}

function resolvePlannedPhasesAndScope(
  startTool: string | undefined,
  baseScope: PlanScope | undefined
): { planPhases?: any[]; planScope?: PlanScope } {
  const lastFollowUp =
    Array.isArray(baseScope?.followUps) && baseScope.followUps.length > 0
      ? baseScope.followUps[baseScope.followUps.length - 1]
      : undefined;
  const previewEndPhase = lastFollowUp
    ? findStageByTool(lastFollowUp).endPhase
    : baseScope?.endPhase;
  const fallbackPhases = buildPlanPhasesPreview(startTool, previewEndPhase);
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
  /** 合法取值说明：纠偏时明确告诉模型范围与动作能怎么填，避免在同一个盲区里再错一次 */
  legalHints?: string;
}

export class IntentRepairEngine {
  public static async repair(ctx: IntentRepairContext): Promise<{ intent: any; reply?: string } | null> {
    const correctionPrompt = `【系统参数纠偏】刚才调用意图工具未成功解析，原因：${ctx.errorMessage}。请严格依据系统提示词中的【导演意图决策漏斗】与工具参数 Schema，重新调用正确的意图工具（reply_only / control_plan / plan_pipeline）补全合法参数。${ctx.legalHints ? `\n\n${ctx.legalHints}` : ''}`;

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

    const agentTools = (ctx.agent as any)?.tools || {};
    const repairIntentTools = Object.keys(agentTools).filter(isDirectorIntentToolName);
    const retryResult = await ctx.agent.stream(repairMessages as any, {
      maxSteps: 1,
      ...(repairIntentTools.length > 0 ? { activeTools: repairIntentTools } : {}),
      toolChoice: 'required',
      abortSignal: ctx.abortSignal,
    } as any);

    for await (const _chunk of retryResult.textStream) {
      // 静默消费流，确保 toolCalls 收敛完成且不向前端重复推字
    }

    const retryToolCalls = (await retryResult.toolCalls) as any[];
    if (!Array.isArray(retryToolCalls) || retryToolCalls.length === 0) return null;
    const rawRetryCall = retryToolCalls[0];
    const retryToolName = rawRetryCall?.payload?.toolName ?? rawRetryCall?.toolName;
    const retryArgs = rawRetryCall?.payload?.args ?? rawRetryCall?.args ?? rawRetryCall?.input;
    if (!isDirectorIntentToolName(retryToolName)) return null;

    const normalizedArgs = normalizeIntentToolCallArgs(retryToolName, retryArgs);
    const intent = ctx.resolveIntent(normalizedArgs);
    const reply = typeof normalizedArgs?.reply === 'string' ? normalizedArgs.reply.trim() : undefined;
    console.log(`[IntentRepairEngine:${ctx.sessionId}] 静默自愈纠偏成功，已自动补全合法提案`);
    return { intent, reply };
  }
}
