import type { Agent } from '@mastra/core/agent';
import type { CoreMessage } from 'ai';
import { streamAgentWithCompat } from '../../llm/compat/streamAgent.js';
import type { PlanScope, SessionActionIntent, ToolStateValidationResult } from '../types.js';
import { compilePlan } from './plan-compile.js';
import { buildPlanStepDescriptor, formatPipelineEntityLabel } from '../plan/plan-steps.js';
import { buildPlanPhasesPreview, findStageByTool, isKnownStopTool, PIPELINE_FINAL_STOP, PIPELINE_STOP_TOOLS } from '../plan/pipeline-catalog.js';
/**
 * agents/runtime/intent/tool.ts
 * 制片意图策略、规则规约与 Mastra Tool 工厂单一事实来源 (SSOT)
 */

import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import type { SubmittableToolSpec } from '../types.js';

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
   - **存在待审卡且创作者明确同意**：唯一用 \`approve\` 放行（1 句确认；原样执行时零额外参数，要缩范围就带 \`planScope\`）。
   - **存在待审卡且创作者提出调整**：用 \`modify\`；无待审卡的新增或调整诉求统一用 \`propose\`（信息偏简略时自主推演最合理方案直接出卡，不反问）。

2. **第 2 层 · 定范围（\`planScope\`）**（\`propose\` / \`modify\`，以及放行待审方案时要缩范围的 \`approve\`）
   - 不填 = 只执行 \`operations\` 里列出的工序，跑完即停，不向后自动推进。
   - 创作者给出的是成品诉求（如“民间恐怖”“做个互动影游”）且没指定停点，就默认一路推演到成品，不要中途停下来等审阅。只有明确说“先出 X”“做到 X 为止”时才在对应处停。
   - **横向（跑到哪停）**：\`stopAfter\` 填流水线登记的工序名，执行到该工序全部完成后停下等创作者指示。常用对应：只出剧本 → \`planner.screenplay_writer\`；做到定妆 → \`film.lookdev\`；做到分幕台本 → \`film.shooting_script\`；做到分镜视频 → \`film.shot_video\`；到 PRD → \`game.prd\`；成品 → \`${PIPELINE_FINAL_STOP}\`。
   - **多轮检查点（依赖中间产物时）**：创作者要的最终结果若依赖尚未存在的中间产物（如“第一镜视频”依赖台本/镜头清单），不要在本轮硬填那个远期停点。把**现在就能到达的最近停点**填 \`stopAfter\`，剩余目标按顺序填 \`followUps\`（如“生成到第一幕第一镜视频” = \`stopAfter: "film.shooting_script"\` + \`followUps: ["film.shot_video"]\` + \`targetActs: [1]\`）。当前停点完成后，系统会自动带着最新上下文再进一轮意图识别，把 \`followUps\` 的第一项变成新的 \`stopAfter\`，无需创作者再次确认。
   - **纵向（只做哪几幕）**：\`targetActs\` 填幕序号数组（如 [1] 表示第 1 幕）。剧本还没生成也能填，系统会在剧本落盘后再对应到具体幕。
   - **实体范围（只定妆谁）**：\`targetEntities\` 只填**具体实体名**（如 \`["陈砚"]\`），名字从下方【当前会话提案与任务状态】的“资产清单实体”里读。**不要填 \`primary\` / \`supporting\` / \`minor\` 这类戏份层级**：层级对场景同样成立（主场景的 importance 也是 primary），填层级等于把场景一起定妆。清单还没提取、拿不到真名时不要把目标压成层级，而是**把停点提前一档**：\`stopAfter: "film.asset_manifest"\` + \`followUps: ["film.lookdev"]\`，清单落盘后检查点会自动再进一轮，那时用真名填 \`targetEntities\` 再定妆。
   - **幕 ≠ 阶段**：创作者说“第几幕”用 \`targetActs\`；说“做到某某为止 / 先出某某”用 \`stopAfter\`。两者可同时填（如“先做第一幕看看” = \`targetActs: [1]\` + \`stopAfter: "film.shot_video"\`）。
   - 上游改动后只想补跑受影响的下游资产填 \`onlyStale: true\`。
   - 范围说法有歧义（分不清是“先出剧本”还是“第一幕做到底”）时，用 \`chat_only\` 问一句再出方案，不要猜。

3. **第 3 层 · 装步骤（有序计划 \`plan[]\`）**
   - 用 \`plan\` 有序数组表达"先做什么、到哪停、对谁做"：元素是**工序编号**（从可用工序里取）或**名称**（实体真名、幕号）；最后一项若是数组，表示这一串跑完后系统带最新上下文自动再进一轮意图识别（子数组里写下一轮的工序编号）。实体元素必须写清单里的真名；只知道“主角/配角”而清单还没出来时，本轮停在清单、把定妆放进子数组：\`plan: ["planner.screenplay_writer", "film.asset_manifest", ["film.lookdev"]]\`，下一轮有了名字再定名。
   - 例："先出剧本，再做主角定妆，之后渲染第一镜" → \`plan: ["planner.screenplay_writer", "film.lookdev", "陈砚", ["film.shot_video"]]\`。系统编译后从起点按流水线自动推进到停点，中间工序（清单提取、视觉规格）按目录补齐，不用你逐条列。
   - **一项工序若含多个子任务（如定妆要逐个实体、视频要逐镜），不要自己展开**——系统先判断产物是否在：未就绪就等提取产物落盘，再按实际清单逐项串行生成。严禁凭旧编号预填 \`shotId\` / 实体 ID，产物重提后会变。
   - **只有一个确定工序**时也可用 \`operations\` 单步写法；两种写法等价，不要同时给。

4. **第 4 层 · 出对白 (\`reply\`)**
   - 直接在 \`reply\` 输出 **1~3 句**高信噪比中文，说清核心方案或结论（严禁先输出多余文本再调工具，严禁泄露内部工具名）。

#### 决策示例（仅作结构参考，严禁照抄占位名或题材）
- **待审放行**：\`emit_director_intent({ action: "approve", reply: "收到确认，方案已锁定，立即开跑。" })\`
- **单阶段创作**：用户“写个悬疑剧本” → \`emit_director_intent({ action: "propose", title: "全景剧本 · 《<片名>》", description: "构思三幕无合流悬疑互动剧本", operations: [{ tool: "planner.screenplay_writer", title: "全景剧本推演", params: { userPrompt: "..." } }], reply: "已构思剧本方案，请审阅确认。" })\`
- **跨阶段成品**：空项目用户“民间恐怖游戏” → \`emit_director_intent({ action: "propose", title: "互动影游 · 《<片名>》", description: "从剧本到游戏总装全流程推进", operations: [{ tool: "planner.screenplay_writer", title: "全景剧本推演", params: { userPrompt: "..." } }], planScope: { stopAfter: "${PIPELINE_FINAL_STOP}" }, reply: "已规划全流程方案卡片，请审阅授权。" })\`
- **缩范围后放行**：待审卡是全流程，用户“先只出剧本” → \`emit_director_intent({ action: "approve", planScope: { stopAfter: "planner.screenplay_writer" }, reply: "收到，先出剧本，完成后停下等你看。" })\`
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
  // 停点是流水线拓扑事实，不能随本轮挂载工具变化：否则“分镜视频”在台本出来前会被 schema 判非法。
  const stopToolEnum = z.enum(PIPELINE_STOP_TOOLS as [string, ...string[]]);
  const allowPendingActions = !isSystemTrigger && hasPendingProposal;

  const operationSchema = z.object({
    tool: toolEnum.describe('当前步骤目标工具（必须与编目工具名一致）'),
    title: z.string().trim().min(1).describe('步骤简要标题（例如：角色定妆 · [目标实体名]）'),
    params: z.record(z.any()).describe('当前步骤的输入参数对象'),
  });

  const planScopeSchema = z.object({
    stopAfter: stopToolEnum.optional()
      .describe('横向范围：当前这轮停在哪道工序。该工序全部完成后收官；不填则只执行 operations 里的工序'),
    followUps: z.array(stopToolEnum).optional()
      .describe('多轮检查点队列：当前停点完成后，系统自动带最新上下文再进一轮意图识别，依次把队列里的工序作为新停点；用于依赖中间产物的请求'),
    targetActs: z.array(z.number().int().min(1).max(12)).min(1).max(12).optional()
      .describe('纵向范围：只做第几幕（幕序号数组，从 1 起）。剧本未生成时也可填写，落盘后自动对应到具体幕'),
    targetClipIds: z.array(z.string().trim().min(1)).optional()
      .describe('可选分幕作用域：仅推进指定分幕 ID 列表（已知具体幕 ID 时使用，优先于 targetActs）'),
    targetShotIds: z.array(z.string().trim().min(1)).optional()
      .describe('可选镜头作用域：仅推进指定 shotId（如“第一镜”在台本落盘后才能对应到真实编号）'),
    targetEntities: z.array(z.string().trim().min(1)).optional()
      .describe('可选实体作用域：仅定妆指定实体，只填资产清单里的具体实体名（如“陈砚”）。不要填戏份层级——场景的主场景同为 primary，会被一起定妆；清单未就绪时改用 stopAfter:film.asset_manifest + followUps:[film.lookdev] 等下一轮再定名'),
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

  const planEntrySchema: z.ZodType<any> = z.lazy(() =>
    z.union([z.string().trim().min(1), z.array(planEntrySchema)])
  );

  const intentInputSchema = z.object({
    action: actionEnum.describe(`选择制片意图动作（${allowedActions.join('/')}）`),
    reply: z.string().optional().describe('面向创作者的自然语言发言（1~3 句说清结论或方案要点）'),
    plan: z.array(planEntrySchema).optional()
      .describe('有序计划：元素为工序编号或实体/幕名称，末项可为下一轮意图识别子数组；给出后系统自动编译成执行步骤与范围'),
    ...(allowPendingActions ? {
      invalidatePendingProposal: z.boolean().optional().describe('仅 chat_only 使用：用户明确否定旧方案但仍需澄清才能出新方案时设为 true'),
    } : {}),
    title: z.string().optional().describe('方案主标题（propose/modify 必填，严禁包含“复盘/自愈/已完成”等状态词）'),
    description: z.string().optional().describe('方案简明业务说明（propose/modify 必填，不含内部工具名）'),
    operations: z.array(operationSchema).optional().describe('执行步骤清单（propose/modify 必填，1 个目标填 1 条，N 个目标填 N 条）'),
    planScope: planScopeSchema.optional().describe('执行范围（propose/modify 按需填写；approve 要缩范围时填写，缺省继承待审方案）'),
  }).refine((data) => {
    if (data.invalidatePendingProposal && data.action !== 'chat_only') return false;
    if (data.action === 'pause_plan' || data.action === 'resume_plan') {
      return !data.operations && !data.planScope;
    }
    if (data.action === 'approve') {
      return !data.operations;
    }
    return true;
  }, { message: 'invalidatePendingProposal 仅用于 chat_only；approve 只能附带 planScope 缩范围；pause_plan/resume_plan 不得附带执行步骤或范围' });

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

/**
 * 范围归一：模型给的 stopAfter 折算为 endTool + endPhase 落库，编排器只认这两个字段。
 * 与待审方案的范围合并时，横向（停点）/ 纵向（幕）/ 增量三组各自整体替换：
 * 创作者提到了哪一组就换哪一组，没提到的沿用待审方案，避免旧停点残留到缩小后的范围里。
 */
export function normalizePlanScope(
  raw: any,
  inherited?: PlanScope | null,
  specs: SubmittableToolSpec[] = []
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
  const entities = Array.isArray(raw.targetEntities) ? raw.targetEntities.filter(Boolean) : [];
  const acts = Array.isArray(raw.targetActs)
    ? raw.targetActs.filter((n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 1)
    : [];

  let horizontal: PlanScope;
  if (stopAfter) {
    horizontal = { endTool: stopAfter, endPhase: findStageByTool(stopAfter).endPhase };
  } else if (endTool) {
    horizontal = { endTool };
  } else if (endPhase) {
    horizontal = { endPhase };
  } else {
    horizontal = inherit(horizontalOf);
  }

  // 横向整组替换：本次显式给了停点/检查点，就丢掉旧队列；完全没提才沿用待审方案
  const nextFollowUps = followUps.length
    ? followUps
    : horizontalSpecified
      ? []
      : (inherited?.followUps?.length ? [...inherited.followUps] : []);
  const vertical = clipIds.length || shotIds.length || entities.length || acts.length
    ? {
        ...(clipIds.length ? { targetClipIds: clipIds } : {}),
        ...(shotIds.length ? { targetShotIds: shotIds } : {}),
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
    `可用停点（planScope.stopAfter / followUps 只能取流水线登记值）：${PIPELINE_STOP_TOOLS.join('、')}`,
    '范围填法：横向（跑到哪停）用 planScope.stopAfter；依赖中间产物的远期目标放 planScope.followUps 队列；纵向（只做第几幕）用 planScope.targetActs = 幕序号数组，如 [1]。',
    '有待审方案且创作者同意执行：action 用 approve，不重复出卡；要缩范围就在 approve 上带 planScope。',
    'action 为 approve / pause_plan / resume_plan 时不得附带 operations；有歧义无法确定范围时改用 chat_only 提问。',
  ].join('\n');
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
    const { specs, pendingProposal } = ctx;
    if (!ctx.args || typeof ctx.args !== 'object') return null;

    // 有序计划数组 → operations + planScope：编译结果只在模型未显式给 operations 时注入，
    // 之后所有门禁校验、参数水合、停点归一都走原链路，执行层零改动。
    const args = { ...ctx.args };
    if (Array.isArray(args.plan) && args.plan.length > 0 && !args.operations?.length) {
      const compiled = compilePlan(args.plan);
      if (compiled) {
        args.operations = compiled.operations;
        args.planScope = { ...compiled.scope, ...(args.planScope || {}) };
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

    // 范围三组整体替换：approve / modify 沿用待审方案里没被创作者提到的组
    const effectivePlanScope: PlanScope | undefined =
      action === 'approve' || action === 'modify'
        ? normalizePlanScope(args.planScope, pendingProposal?.planScope, specs)
        : normalizePlanScope(args.planScope, undefined, specs);
    // 放行时缩了范围，待审卡上的阶段骨架随之失效，交给编排器按新范围重新生成
    const approveKeepsPendingPhases = action !== 'approve' || !args.planScope;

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
  /** 合法取值说明：纠偏时明确告诉模型范围与动作能怎么填，避免在同一个盲区里再错一次 */
  legalHints?: string;
}

export class IntentRepairEngine {
  public static async repair(ctx: IntentRepairContext): Promise<{ intent: any; reply?: string } | null> {
    const correctionPrompt = `【系统参数纠偏】刚才调用 emit_director_intent 未成功解析，原因：${ctx.errorMessage}。请严格依据系统提示词中的【导演意图决策漏斗】与工具参数 Schema 约束，重新调用 emit_director_intent 补全合法参数。${ctx.legalHints ? `\n\n${ctx.legalHints}` : ''}`;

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
