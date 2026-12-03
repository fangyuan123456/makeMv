/**
 * agents/runtime/types.ts
 * Agent 对话与任务消息契约。
 */

export interface PlanStepArtifactRef {
  tab: StudioActiveTab;
  label: string;
  targetKind?: 'character' | 'location' | 'item' | 'shot' | 'clip' | 'screenplay' | 'prd' | 'game';
  targetId?: string;
  /** 实体显示名（角色/场景/道具），由服务端随步骤给出，客户端不再从标题反解 */
  entityLabel?: string;
  /** 分幕显示名（第 N 幕 · 幕标题），由服务端随步骤给出，客户端不再从标题反解 */
  clipLabel?: string;
  /** 资产清单步骤携带的全量实体名单，供前端在实体步骤尚未派发时先渲染全部实体 */
  entities?: Array<{ targetKind: string; targetId: string; label: string }>;
  clipId?: string;
  shotId?: string;
}

export interface PlanStepRecord {
  stepIndex: number;
  taskId: string;
  tool: string;
  title: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  progress?: { current?: number; total?: number; message?: string; percent?: number };
  durationMs?: number;
  error?: string;
  phaseId?: string;
  phaseTitle?: string;
  summaryText?: string;
  artifactRef?: PlanStepArtifactRef;
}

export interface ChatImageAttachment {
  url: string;
  name?: string;
}

type StudioActiveTab = 'planner' | 'visual' | 'game';

export type MasterPlanLifecycle =
  | 'running'
  | 'awaiting_checkpoint'
  | 'paused'
  | 'summarizing'
  | 'settled';

export interface ConversationMessage<TIntent = any> {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  /** 分幕分镜二级精确打标：所属分幕 ID */
  clipId?: string;
  /** 开跑前言对白（方案锁定、授权开跑时的前置说明，与卡片上方对白绑定） */
  leadInSpeech?: string;
  /** 任务全部物理落盘后出具的阶段复盘对白（与卡片下方对白绑定） */
  postSummarySpeech?: string;
  attachments?: ChatImageAttachment[];
  createdAt: string;
  status?: 'streaming' | 'done' | 'error';
  errorMessage?: string;
  proposal?: TIntent;
  proposalResolved?: boolean;
  // ─── 任务绑定与真实生命周期契约 ───
  taskId?: string;
  taskTool?: string;
  taskTitle?: string;
  taskStatus?: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  taskProgress?: { current?: number; total?: number; message?: string; percent?: number };
  taskDurationMs?: number;
  taskOutputSummary?: string;
  taskError?: string;
  /** 多步 Plan 编排的子任务清单（1 条父消息统筹 N 个原子子 Task） */
  planSteps?: PlanStepRecord[];
  /** 由 TaskStore 与消息元数据统一投影出的单一计划生命周期状态（SSOT） */
  planLifecycle?: MasterPlanLifecycle;
  metadata?: Record<string, any>;
}

export interface ParsedIntentResult<TIntent = any> {
  cleanText: string;
  intent: TIntent | null;
  controlAction?: 'pause_plan' | 'resume_plan';
  messageId?: string;
  clipId?: string;
  task?: import('../task-engine/types.js').TaskRecord;
  dispatchError?: string;
}

interface AgentFocusTarget {
  /** 目标类别标识，如 'shot' | 'character' | 'location' | 'item' | 'prd_node' */
  kind: string;
  /** 目标唯一标识，如 'c1-01' | 'char_ailin' | 'I_c1' */
  id: string;
  /** 面向人类可读的目标名称，如 '镜头 01' | '艾琳' */
  label: string;
  /** 可选子步骤/子视图，如 '首帧处理' | '末帧处理' | '视频处理' */
  subview?: string;
}

export interface AgentFocusContext {
  /** 当前停留的界面/画布位置，如 '分镜画布' | '镜头处理页' | '定妆工坊' | 'PRD 故事拓扑图' */
  location: string;
  /** 可选：当前选中的具体目标对象 */
  target?: AgentFocusTarget;
  /** 可选：附带给后端反查详情用的结构化键值 */
  meta?: Record<string, string | number | boolean | undefined>;
}

export interface AgentStreamOptions<TIntent = any> {
  message: string;
  attachments?: ChatImageAttachment[];
  focus?: AgentFocusContext;
  clipId?: string;
  skipUserMessagePersist?: boolean;
  /** 检查点隐藏步骤：只产出意图，不新建对话气泡 */
  skipOutcomePersist?: boolean;
  isSystemTrigger?: boolean;
  targetMessageId?: string;
  abortSignal?: AbortSignal;
  onTextChunk?: (chunk: string) => void;
  onError?: (err: Error) => void;
}

import type { z } from 'zod';

interface ToolStateValidationContext {
  projectId: string;
  clipId?: string;
  allowPendingUpstream: boolean;
}

export type ToolStateValidationResult =
  | {
      ok: true;
      data: any;
      alreadyProcessed?: boolean;
      alreadyProcessedReply?: string;
    }
  | {
      ok: false;
      message: string;
    };

export interface SubmittableToolSpec {
  /** 工具法定唯一标识，例如 planner.screenplay_writer */
  toolName: string;
  /** 卡片业务标题，例如“推演互动全景剧本” */
  title: string;
  /** 简明标准工序阶段名，例如“首帧关键帧渲染”，缺失时回退使用 title */
  stageName?: string;
  /** 工具制片职责说明 */
  description: string;
  /** 严格强类型的入参 Schema (Zod) */
  schema: z.ZodType<any>;
  /** 实体作用域类型（如 global, character, shot），用于流水线 SOP 顺位推导与实体绑定 */
  targetKind?: 'shot' | 'character' | 'location' | 'item' | 'global';
  /** 批量 Plan 中若本步骤会重排后续镜头/上游产物，后续同批次步骤可跳过已有前提校验 */
  unlocksDownstreamOnBatch?: boolean;
  /** 批量 Plan 中若本步骤产出新实体定妆图，后续同 targetId 的超分步骤可跳过已有前提校验 */
  producesTargetEntity?: boolean;
  /** 领域级参数实体存在性与状态校验钩子（SSOT） */
  validateState?: (params: any, ctx: ToolStateValidationContext) => ToolStateValidationResult;
}

export type PlanEndPhase = 'planner' | 'lookdev' | 'storyboard' | 'game';

export interface PlanPhaseToolSpec {
  tool: string;
  label: string;
  dynamic?: boolean;
}

export interface PlanPhasePreview {
  phaseId: string;
  phaseTitle: string;
  tools: PlanPhaseToolSpec[];
}

export interface PlanScope {
  /**
   * 横向范围的细粒度表达：停在哪道工序。该工序的全部实例完成后计划收官，不再向后推进。
   * 解析后折算为 endTool + endPhase 落库，编排器统一按 endTool（缺省取 endPhase 阶段末尾工序）判停。
   */
  stopAfter?: string;
  /**
   * 通用多轮检查点队列：当前 stopAfter 完成后，系统自动带着最新上下文再进一轮意图识别，
   * 依次以队列中的下一道工序作为新停点。用于“先出台本，再渲染第一镜”这类依赖中间产物的请求。
   */
  followUps?: string[];
  /** 横向范围的阶段粒度别名：停在哪个阶段末尾 */
  endPhase?: PlanEndPhase;
  /** 与 stopAfter 同义的落库字段（支持停在大阶段内的具体小步） */
  endTool?: string;
  /** 若创作者指定仅推进特定分幕（如 ['clip_1']），则分镜阶段仅展开这些分幕 */
  targetClipIds?: string[];
  /** 镜头级作用域：只推进指定 shotId（如创作者说“第一镜”时，台本落盘后才能解析出真实编号） */
  targetShotIds?: string[];
  /** 实体类别作用域：按大类筛选定妆资产（character 角色 / location 场景 / item 道具），清单落盘前即可确定性指定 */
  targetEntityKinds?: Array<'character' | 'location' | 'item'>;
  /** 实体级作用域：只定妆指定实体（可填实体名、实体 ID 或戏份层级 primary/supporting/minor） */
  targetEntities?: string[];
  /** 纵向范围按幕序号表达（第几幕，从 1 起）。剧本落盘前即可填写，编排时再对应到具体幕 */
  targetActs?: number[];
  /** 是否仅针对上游变更后标脏（stale）的下游资产做增量重排 */
  onlyStale?: boolean;
}

/**
 * 有序计划数组的一项：编号（工序名/幕号）或名称（实体名）。
 * 末项可以是意图识别子数组——当前序列跑完后，系统带最新上下文自动进下一轮。
 */
export type PlanEntry = string | PlanEntry[];

export interface SessionActionIntent {
  /**
   * 意图动作类型：
   * - propose: 出具新方案，等待创作者审核
   * - approve: 识别到创作者在自然语言中发出了明确授权（“同意/准了/开跑”），确认授权执行当前工序
   * - modify: 吸收创作者修改反馈，重塑参数提案
   */
  action: 'propose' | 'approve' | 'modify' | 'pause_plan' | 'resume_plan' | 'chat_only';
  tool?: string;
  stage?: string;
  title: string;
  params: Record<string, any>;
  /** 有序计划：元素为工序编号或实体/幕名称，末项可为下一轮意图识别子数组 */
  plan?: PlanEntry[];
  operations?: Array<{ tool: string; title: string; params: Record<string, any> }>;
  planScope?: PlanScope;
  planPhases?: PlanPhasePreview[];
  description?: string;
  reasoning?: string;
  reply?: string;
}
