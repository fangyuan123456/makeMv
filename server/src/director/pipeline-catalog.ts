/**
 * director/pipeline-catalog.ts
 * 流水线拓扑唯一事实来源：阶段顺序、每阶段工序、占位步骤与工序归类。
 * 加一道工序或调整阶段顺序只改这张表，编排器按表推进，不认识具体工序名。
 */

import type {
  PlanEndPhase,
  PlanPhasePreview,
  PlanPhaseToolSpec,
  PlanStepRecord,
} from './types.js';

/** 阶段占位步骤去掉运行期字段后的静态骨架，编排时再补 stepIndex / status / gate */
export type PipelinePlaceholderSpec = Omit<PlanStepRecord, 'stepIndex' | 'status' | 'gate' | 'phaseId' | 'phaseTitle'>;

export interface PipelineStageSpec {
  phaseId: string;
  /** 与 PlanScope.endPhase 同名，供「阶段」粒度的范围表达使用 */
  endPhase: PlanEndPhase;
  phaseTitle: string;
  /** 计划卡上按顺序展示的工序 */
  tools: PlanPhaseToolSpec[];
  /** 本阶段要等上游产出才能展开时，计划卡上先放的占位步骤 */
  placeholder?: PipelinePlaceholderSpec;
  /** 计划卡上不单列、但归属本阶段的工序 */
  alsoMatch?: string[];
  /** 按工具名前缀归入本阶段的工序族 */
  toolPrefixes?: string[];
}

export const PIPELINE_STAGES: PipelineStageSpec[] = [
  {
    phaseId: 'phase_planner',
    endPhase: 'planner',
    phaseTitle: '阶段 1 · 互动全景剧本与拓扑',
    tools: [{ tool: 'planner.screenplay_writer', label: '全景剧本与拓扑推演' }],
    toolPrefixes: ['planner.'],
  },
  {
    phaseId: 'phase_lookdev',
    endPhase: 'lookdev',
    phaseTitle: '阶段 2 · 全剧资产清单、规格与定妆',
    tools: [
      { tool: 'film.asset_manifest', label: '全剧资产清单提取' },
      { tool: 'film.entity_spec', label: '单实体视觉规格推演', dynamic: true },
      { tool: 'film.lookdev', label: '视觉资产定妆', dynamic: true },
    ],
    placeholder: {
      taskId: 'pending_phase_lookdev_manifest',
      tool: 'film.asset_manifest',
      title: '全剧资产清单提炼',
      artifactRef: { tab: 'visual', label: '查看资产清单' },
    },
    alsoMatch: ['film.image_upscale'],
  },
  {
    phaseId: 'phase_storyboard',
    endPhase: 'storyboard',
    phaseTitle: '阶段 3 · 分幕摄制台本与分镜',
    tools: [
      { tool: 'film.shooting_script', label: '分镜摄制台本', dynamic: true },
      { tool: 'film.shot_video', label: '视频生成', dynamic: true },
    ],
    placeholder: {
      taskId: 'pending_phase_storyboard_script',
      tool: 'film.shooting_script',
      title: '分幕摄制台本与分镜',
      artifactRef: { tab: 'visual', label: '查看分幕台本', targetKind: 'clip' },
    },
    toolPrefixes: ['film.shot_'],
  },
  {
    phaseId: 'phase_game',
    endPhase: 'game',
    phaseTitle: '阶段 4 · 互动游戏总装',
    tools: [
      { tool: 'game.prd', label: '互动游戏 PRD 规格' },
      { tool: 'game.assembly', label: '互动影游总装' },
    ],
    placeholder: {
      taskId: 'pending_phase_game_assembly',
      tool: 'game.assembly',
      title: '互动游戏 PRD 与总装',
      artifactRef: { tab: 'game', label: '试玩互动成片', targetKind: 'game' },
    },
    toolPrefixes: ['game.'],
  },
];

export const PHASE_ORDER: readonly string[] = PIPELINE_STAGES.map((stage) => stage.phaseId);

/** 未登记的工序默认归入最后一个阶段（沿用历史兜底行为） */
export function findStageByTool(toolName?: string): PipelineStageSpec {
  const name = String(toolName || '');
  const matched = PIPELINE_STAGES.find(
    (stage) =>
      stage.tools.some((tool) => tool.tool === name) ||
      Boolean(stage.alsoMatch?.includes(name)) ||
      Boolean(stage.toolPrefixes?.some((prefix) => name.startsWith(prefix)))
  );
  return matched || PIPELINE_STAGES[PIPELINE_STAGES.length - 1];
}

export function findStageByPhase(phaseId?: string): PipelineStageSpec | undefined {
  return PIPELINE_STAGES.find((stage) => stage.phaseId === phaseId);
}

export function findStageByEndPhase(endPhase?: PlanEndPhase): PipelineStageSpec | undefined {
  return PIPELINE_STAGES.find((stage) => stage.endPhase === endPhase);
}

export function stageIndexOfPhase(phaseId?: string): number {
  const idx = PHASE_ORDER.indexOf(String(phaseId || ''));
  return idx >= 0 ? idx : -1;
}

export function stageIndexOfEndPhase(endPhase?: PlanEndPhase): number {
  const stage = findStageByEndPhase(endPhase);
  return stage ? stageIndexOfPhase(stage.phaseId) : -1;
}

/** 某阶段计划卡上的最后一道工序，用作 endPhase 的细粒度等价停点 */
export function lastToolOfPhase(endPhase?: PlanEndPhase): string | undefined {
  const stage = findStageByEndPhase(endPhase);
  if (!stage || stage.tools.length === 0) return undefined;
  return stage.tools[stage.tools.length - 1].tool;
}

/** 某道工序之后、直到终点阶段为止，各阶段的占位步骤 */
export function buildTrailingPhasePlaceholders(
  afterPhaseId: string,
  endPhase: PlanEndPhase = 'game'
): PlanStepRecord[] {
  const afterIdx = stageIndexOfPhase(afterPhaseId);
  const maxIdx = stageIndexOfEndPhase(endPhase);
  if (afterIdx < 0 || maxIdx < 0) return [];
  return PIPELINE_STAGES.filter(
    (stage, idx) => idx > afterIdx && idx <= maxIdx && Boolean(stage.placeholder)
  ).map((stage) => ({
    ...stage.placeholder!,
    phaseId: stage.phaseId,
    phaseTitle: stage.phaseTitle,
    stepIndex: 0,
    status: 'pending' as const,
    gate: 'auto' as const,
  }));
}

/** 起始工序所在阶段到终点阶段的计划骨架；单阶段不出骨架 */
export function buildPlanPhasesPreview(
  startToolName?: string,
  endPhase?: PlanEndPhase
): PlanPhasePreview[] | undefined {
  if (!endPhase) return undefined;
  const startIdx = startToolName ? stageIndexOfPhase(findStageByTool(startToolName).phaseId) : 0;
  const endIdx = stageIndexOfEndPhase(endPhase);
  if (endIdx <= startIdx) return undefined;
  return PIPELINE_STAGES.slice(startIdx, endIdx + 1).map((stage) => ({
    phaseId: stage.phaseId,
    phaseTitle: stage.phaseTitle,
    tools: stage.tools,
  }));
}
