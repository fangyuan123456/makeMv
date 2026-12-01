import React, { useState } from 'react';
import type {
  PlanPhasePreview,
  PlanStepArtifactRef,
  PlanStepRecord,
} from '../../../lib/DirectorConversation.js';

export interface PlanHierarchyTreeProps {
  planPhases?: PlanPhasePreview[];
  planSteps?: PlanStepRecord[];
  isRunning?: boolean;
  isStreamingSummary?: boolean;
  onRetryTask?: (taskId: string) => void;
  onNavigateArtifact?: (ref: PlanStepArtifactRef) => void;
  inferArtifactRef?: (toolName?: string) => PlanStepArtifactRef | undefined;
}

interface ToolBucket {
  tool: string;
  label: string;
  dynamic?: boolean;
  steps: PlanStepRecord[];
}

interface ShotTopologyNode {
  shotId: string;
  steps: PlanStepRecord[];
}

interface ClipTopologyNode {
  clipId: string;
  clipTitle: string;
  scriptStep?: PlanStepRecord;
  shots: ShotTopologyNode[];
  allSteps: PlanStepRecord[];
}

interface EntityTopologyNode {
  entityKey: string;
  label: string;
  steps: PlanStepRecord[];
}

interface PhaseNode {
  phaseId: string;
  phaseTitle: string;
  tools: ToolBucket[];
  clips?: ClipTopologyNode[];
  entities?: EntityTopologyNode[];
  allSteps: PlanStepRecord[];
}

const TOOL_LABELS: Record<string, string> = {
  'planner.screenplay_writer': '全景剧本与拓扑推演',
  'film.asset_manifest': '全剧资产清单提取',
  'film.entity_spec': '单实体视觉规格推演',
  'film.lookdev': '视觉资产定妆',
  'film.shooting_script': '分幕摄制台本',
  'film.shot_motion_prompt': '单镜视频动态推演',
  'film.shot_video': '镜头动态视频渲染',
  'film.image_upscale': '高清超分',
  'game.prd': '互动游戏 PRD 规格',
  'game.assembly': '互动游戏总装',
};

function isPlaceholderStep(step: PlanStepRecord): boolean {
  return step.taskId.startsWith('pending_phase_');
}

function buildStoryboardClips(realSteps: PlanStepRecord[]): ClipTopologyNode[] | undefined {
  if (realSteps.length === 0) return undefined;

  const clipMap = new Map<string, ClipTopologyNode>();
  const clips: ClipTopologyNode[] = [];

  const ensureClip = (clipId: string, fallbackTitle?: string): ClipTopologyNode => {
    let node = clipMap.get(clipId);
    if (!node) {
      node = {
        clipId,
        clipTitle: fallbackTitle || `分幕 ${clipId}`,
        shots: [],
        allSteps: [],
      };
      clipMap.set(clipId, node);
      clips.push(node);
    }
    return node;
  };

  for (const step of realSteps) {
    const clipId = step.artifactRef?.clipId || 'default';
    if (step.tool === 'film.shooting_script') {
      const title = step.artifactRef?.clipLabel || `分幕 ${clipId}`;
      const node = ensureClip(clipId, title);
      node.clipTitle = title;
      node.scriptStep = step;
      node.allSteps.push(step);
      continue;
    }

    const node = ensureClip(clipId);
    node.allSteps.push(step);
    const shotId = step.artifactRef?.shotId;
    if (shotId) {
      let shotNode = node.shots.find((s) => s.shotId === shotId);
      if (!shotNode) {
        shotNode = { shotId, steps: [] };
        node.shots.push(shotNode);
      }
      shotNode.steps.push(step);
    }
  }

  return clips.length > 0 ? clips : undefined;
}

/** 定妆阶段：把规格推演 + 定妆出图按实体分组，每个实体下是「提示词 / 生图」两步 */
function buildLookdevEntities(realSteps: PlanStepRecord[]): EntityTopologyNode[] | undefined {
  const entitySteps = realSteps.filter(
    (s) => s.tool === 'film.entity_spec' || s.tool === 'film.lookdev'
  );
  // 资产清单步骤挂了全量实体名单：先把所有实体建成待执行节点，步骤再按实体合并，
  // 这样清单一出就能看到全部角色，而不是派发一个才冒出一个
  const manifestEntities = realSteps.find((s) => s.tool === 'film.asset_manifest')?.artifactRef?.entities;
  if (entitySteps.length === 0 && !manifestEntities?.length) return undefined;

  const entityMap = new Map<string, EntityTopologyNode>();
  const entities: EntityTopologyNode[] = [];
  const ensureNode = (entityKey: string, label: string): EntityTopologyNode => {
    let node = entityMap.get(entityKey);
    if (!node) {
      node = { entityKey, label, steps: [] };
      entityMap.set(entityKey, node);
      entities.push(node);
    }
    return node;
  };

  for (const e of manifestEntities || []) {
    ensureNode(`${e.targetKind}:${e.targetId}`, e.label || e.targetId);
  }
  for (const step of entitySteps) {
    const kind = step.artifactRef?.targetKind;
    const targetId = step.artifactRef?.targetId;
    const entityKey = `${kind || 'entity'}:${targetId || ''}`;
    const node = ensureNode(
      entityKey,
      step.artifactRef?.entityLabel || targetId || '实体'
    );
    node.steps.push(step);
  }
  return entities.length > 0 ? entities : undefined;
}

function buildPhaseNodes(planPhases?: PlanPhasePreview[], planSteps?: PlanStepRecord[]): PhaseNode[] {
  const realSteps = (planSteps || []).filter((s) => !isPlaceholderStep(s));

  if (planPhases && planPhases.length > 0) {
    return planPhases.map((phase) => {
      const phaseRealSteps = realSteps.filter((s) => (s.phaseId || 'phase_default') === phase.phaseId);
      const clips = phase.phaseId === 'phase_storyboard' ? buildStoryboardClips(phaseRealSteps) : undefined;
      const entities = phase.phaseId === 'phase_lookdev' ? buildLookdevEntities(phaseRealSteps) : undefined;
      const buckets: ToolBucket[] = phase.tools.map((t) => ({
        tool: t.tool,
        label: t.label,
        dynamic: t.dynamic,
        steps: phaseRealSteps.filter((s) => s.tool === t.tool),
      }));

      for (const s of phaseRealSteps) {
        if (!buckets.some((b) => b.tool === s.tool)) {
          buckets.push({
            tool: s.tool,
            label: TOOL_LABELS[s.tool] || s.tool,
            steps: [s],
          });
        }
      }

      return {
        phaseId: phase.phaseId,
        phaseTitle: phase.phaseTitle,
        tools: buckets,
        ...(clips ? { clips } : {}),
        ...(entities ? { entities } : {}),
        allSteps: phaseRealSteps,
      };
    });
  }

  const groups: PhaseNode[] = [];
  for (const step of planSteps || []) {
    const phaseId = step.phaseId || 'phase_default';
    const phaseTitle = step.phaseTitle || '执行阶段';
    let group = groups.find((g) => g.phaseId === phaseId);
    if (!group) {
      group = { phaseId, phaseTitle, tools: [], allSteps: [] };
      groups.push(group);
    }
    const isReal = !isPlaceholderStep(step);
    if (isReal) {
      group.allSteps.push(step);
    }
    let bucket = group.tools.find((b) => b.tool === step.tool);
    if (!bucket) {
      bucket = {
        tool: step.tool,
        label: TOOL_LABELS[step.tool] || step.title || step.tool,
        dynamic: !isReal,
        steps: [],
      };
      group.tools.push(bucket);
    }
    if (isReal) {
      bucket.steps.push(step);
    }
  }

  for (const g of groups) {
    if (g.phaseId === 'phase_storyboard') {
      const clips = buildStoryboardClips(g.allSteps);
      if (clips) g.clips = clips;
    }
    if (g.phaseId === 'phase_lookdev') {
      const entities = buildLookdevEntities(g.allSteps);
      if (entities) g.entities = entities;
    }
  }
  return groups;
}

const StatusIcon: React.FC<{ status: 'completed' | 'running' | 'failed' | 'cancelled' | 'pending' }> = ({ status }) => {
  if (status === 'completed') {
    return <span className="text-emerald-600 font-bold shrink-0" title="已完成">✓</span>;
  }
  if (status === 'running') {
    return (
      <span
        className="w-2.5 h-2.5 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin shrink-0"
        title="执行中"
      />
    );
  }
  if (status === 'failed') {
    return <span className="text-rose-600 font-bold shrink-0" title="执行失败">✕</span>;
  }
  if (status === 'cancelled') {
    return <span className="text-amber-600 shrink-0" title="已取消">⏹</span>;
  }
  return <span className="text-slate-400 shrink-0" title="待执行">○</span>;
};

function summarizeStatus(steps: PlanStepRecord[]): 'completed' | 'running' | 'failed' | 'cancelled' | 'pending' {
  if (steps.length === 0) return 'pending';
  const completedCount = steps.filter((s) => s.status === 'completed').length;
  if (completedCount === steps.length) return 'completed';
  if (steps.some((s) => s.status === 'running')) return 'running';
  if (steps.some((s) => s.status === 'failed')) return 'failed';
  if (steps.some((s) => s.status === 'cancelled') && completedCount === 0) return 'cancelled';
  return 'pending';
}

export const PlanHierarchyTree: React.FC<PlanHierarchyTreeProps> = ({
  planPhases,
  planSteps,
  isRunning = false,
  isStreamingSummary = false,
  onRetryTask,
  onNavigateArtifact,
  inferArtifactRef,
}) => {
  const isExecutionMode = Boolean(planSteps && planSteps.length > 0);
  const nodes = buildPhaseNodes(planPhases, planSteps);

  const [phaseOverrides, setPhaseOverrides] = useState<Record<string, boolean>>({});
  const [subOverrides, setSubOverrides] = useState<Record<string, boolean>>({});
  const [stepOverrides, setStepOverrides] = useState<Record<string, boolean>>({});

  if (nodes.length === 0) return null;

  const renderLeafStep = (step: PlanStepRecord, displayLabel?: string) => {
    const stepKey = `${step.taskId}-${step.stepIndex}`;
    const stepSec = step.durationMs ? `${(step.durationMs / 1000).toFixed(1)}s` : '';
    const canRetryStep =
      !isRunning &&
      !isStreamingSummary &&
      (step.status === 'failed' || step.status === 'cancelled') &&
      Boolean(onRetryTask);
    const artifactRef =
      step.status === 'completed'
        ? step.artifactRef || inferArtifactRef?.(step.tool)
        : undefined;
    const isStepExpanded = stepOverrides[stepKey] ?? step.status === 'failed';

    return (
      <div key={stepKey} className="py-0.5">
        <div
          onClick={() => setStepOverrides((prev) => ({ ...prev, [stepKey]: !isStepExpanded }))}
          className="flex items-center justify-between gap-2 text-[11px] cursor-pointer"
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <StatusIcon status={step.status} />
            <span
              className={`truncate ${
                step.status === 'pending'
                  ? 'text-slate-500'
                  : step.status === 'failed'
                  ? 'text-rose-700 font-medium'
                  : 'text-slate-700'
              }`}
              title={displayLabel || step.title}
            >
              {displayLabel || step.title}
            </span>
          </div>
          <div className="shrink-0 flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
            {step.status === 'running' && step.progress?.percent !== undefined && (
              <span className="text-[10px] font-mono text-indigo-600">
                {Math.round(step.progress.percent)}%
              </span>
            )}
            {step.status === 'completed' && stepSec && (
              <span className="text-[10px] font-mono text-slate-400">{stepSec}</span>
            )}
            {step.status === 'pending' && <span className="text-[10px] text-slate-400">排队中</span>}
            {artifactRef && onNavigateArtifact && (
              <button
                type="button"
                onClick={() => onNavigateArtifact(artifactRef)}
                className="px-1.5 py-0.5 rounded bg-indigo-50 hover:bg-indigo-100 border border-indigo-200/80 text-indigo-700 text-[10px] font-semibold cursor-pointer transition"
              >
                {artifactRef.label} ↗
              </button>
            )}
            {canRetryStep && (
              <button
                type="button"
                onClick={() => onRetryTask?.(step.taskId)}
                className="px-1.5 py-0.5 rounded bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-600 text-[10px] font-semibold cursor-pointer transition"
              >
                重试
              </button>
            )}
          </div>
        </div>

        {isStepExpanded && (
          <div className="mt-1 ml-4 pl-2 border-l-2 border-slate-200 text-[10px] text-slate-500 space-y-0.5">
            <div className="font-mono text-slate-400">
              {step.tool} · ID: {step.taskId.slice(-8)}
            </div>
            {step.status === 'running' && step.progress?.message && (
              <div className="text-indigo-600">{step.progress.message}</div>
            )}
            {step.summaryText && <div className="text-slate-600">{step.summaryText}</div>}
            {step.status === 'failed' && step.error && (
              <div className="text-rose-600 break-words">{step.error}</div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="rounded-lg border border-slate-200/80 bg-white divide-y divide-slate-200/70 max-h-80 overflow-y-auto">
      {nodes.map((phase) => {
        const steps = phase.allSteps;
        const completedCount = steps.filter((s) => s.status === 'completed').length;
        const hasRunning = steps.some((s) => s.status === 'running');
        const hasFailed = steps.some((s) => s.status === 'failed');
        const hasClipsDone =
          phase.phaseId === 'phase_storyboard'
            ? Boolean(phase.clips?.every((c) => c.scriptStep?.status === 'completed' && c.shots.length > 0))
            : true;
        const allToolsHaveSteps = phase.clips
          ? hasClipsDone && completedCount === steps.length
          : phase.tools.every((t) => t.steps.length > 0);
        const allDone = steps.length > 0 && allToolsHaveSteps && completedCount === steps.length;
        const phaseDurationMs = steps.reduce((sum, s) => sum + (s.durationMs || 0), 0);

        const phaseStatus = allDone
          ? 'completed'
          : hasRunning
          ? 'running'
          : hasFailed
          ? 'failed'
          : summarizeStatus(steps);

        const defaultPhaseExpanded =
          isExecutionMode && (hasRunning || hasFailed || (nodes.length === 1 && !allDone));
        const isPhaseExpanded = phaseOverrides[phase.phaseId] ?? defaultPhaseExpanded;

        // 定妆分组：清单产出入实体前只是占位，出了实体才成为可折叠的父节点
        const lookdevGroupKey = `lookdev-group:${phase.phaseId}`;
        const hasLookdevEntities = Boolean(phase.entities && phase.entities.length > 0);
        const isLookdevGroupExpanded = subOverrides[lookdevGroupKey] ?? true;

        return (
          <div key={phase.phaseId} className="bg-white">
            {/* Level 1: 阶段行 */}
            <button
              type="button"
              onClick={() => setPhaseOverrides((prev) => ({ ...prev, [phase.phaseId]: !isPhaseExpanded }))}
              className="w-full px-2.5 py-2 flex items-center justify-between gap-2 text-[11px] hover:bg-slate-50/80 transition cursor-pointer text-left"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[9px] text-slate-400 shrink-0 w-3 text-center">
                  {isPhaseExpanded ? '▼' : '▶'}
                </span>
                {isExecutionMode ? (
                  <StatusIcon status={phaseStatus} />
                ) : (
                  <span className="w-1.5 h-1.5 rounded-full bg-slate-300 shrink-0" />
                )}
                <span className="font-semibold text-slate-800 truncate">{phase.phaseTitle}</span>
              </div>
              <div className="shrink-0 flex items-center gap-2 text-[10px] text-slate-500">
                {isExecutionMode ? (
                  steps.length > 0 ? (
                    <span className="font-mono">
                      {completedCount}/{steps.length}
                    </span>
                  ) : (
                    <span className="text-slate-400">{phase.tools.length} 工序 · 待确定</span>
                  )
                ) : (
                  <span className="text-slate-400">{phase.tools.length} 工序</span>
                )}
                {allDone && phaseDurationMs > 0 && (
                  <span className="font-mono text-slate-400">{(phaseDurationMs / 1000).toFixed(1)}s</span>
                )}
              </div>
            </button>

            {/* 阶段内：若分镜阶段已有分幕拓扑，按 分幕 -> 分镜 -> 提示词提取/视频制作 展示 */}
            {isPhaseExpanded && phase.clips && phase.clips.length > 0 && (
              <div className="border-t border-slate-100 divide-y divide-slate-100 bg-slate-50/40">
                {phase.clips.map((clip) => {
                  const clipKey = `clip:${clip.clipId}`;
                  const clipStatus = summarizeStatus(clip.allSteps);
                  const clipRunning = clip.allSteps.some((s) => s.status === 'running');
                  const clipFailed = clip.allSteps.some((s) => s.status === 'failed');
                  const clipDone = clip.allSteps.filter((s) => s.status === 'completed').length;
                  const defaultClipExpanded = clipRunning || clipFailed || phase.clips!.length === 1;
                  const isClipExpanded = subOverrides[clipKey] ?? defaultClipExpanded;

                  return (
                    <div key={clipKey} className="pl-5 pr-2.5 py-1.5">
                      <div
                        onClick={() => setSubOverrides((prev) => ({ ...prev, [clipKey]: !isClipExpanded }))}
                        className="flex items-center justify-between gap-2 text-[11px] cursor-pointer"
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-[9px] text-slate-400 shrink-0 w-3 text-center">
                            {isClipExpanded ? '▼' : '▶'}
                          </span>
                          <StatusIcon status={clipStatus} />
                          <span className="font-medium text-slate-800 truncate">{clip.clipTitle}</span>
                        </div>
                        <span className="text-[10px] font-mono text-slate-500 shrink-0">
                          {clip.allSteps.length > 0
                            ? `${clipDone}/${clip.allSteps.length}`
                            : '台本执行中'}
                        </span>
                      </div>

                      {isClipExpanded && (
                        <div className="mt-1.5 ml-4 pl-2.5 border-l border-slate-200 space-y-1.5">
                          {clip.scriptStep && renderLeafStep(clip.scriptStep, '分幕摄制台本')}

                          {clip.shots.length === 0 ? (
                            clip.allSteps.some((s) => s !== clip.scriptStep) ? (
                              // 全幕级工序（如重跑整幕视频）没有 shotId 分组，直接展示真实步骤状态
                              clip.allSteps
                                .filter((s) => s !== clip.scriptStep)
                                .map((s) => renderLeafStep(s, TOOL_LABELS[s.tool] || s.title))
                            ) : (
                              <div className="flex items-center justify-between text-[11px] text-slate-400 py-0.5">
                                <span>镜头动态推演 & 视频渲染</span>
                                <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 text-[10px]">
                                  待台本完成后展开
                                </span>
                              </div>
                            )
                          ) : (
                            clip.shots.map((shot) => {
                              const shotKey = `shot:${clip.clipId}:${shot.shotId}`;
                              const shotStatus = summarizeStatus(shot.steps);
                              const shotRunning = shot.steps.some((s) => s.status === 'running');
                              const shotFailed = shot.steps.some((s) => s.status === 'failed');
                              const shotDone = shot.steps.filter((s) => s.status === 'completed').length;
                              const defaultShotExpanded = shotRunning || shotFailed;
                              const isShotExpanded = subOverrides[shotKey] ?? defaultShotExpanded;

                              return (
                                <div key={shotKey} className="py-0.5">
                                  <div
                                    onClick={() =>
                                      setSubOverrides((prev) => ({ ...prev, [shotKey]: !isShotExpanded }))
                                    }
                                    className="flex items-center justify-between gap-2 text-[11px] cursor-pointer"
                                  >
                                    <div className="flex items-center gap-1.5 min-w-0">
                                      <span className="text-[9px] text-slate-400 shrink-0 w-3 text-center">
                                        {isShotExpanded ? '▼' : '▶'}
                                      </span>
                                      <StatusIcon status={shotStatus} />
                                      <span className="font-medium text-slate-700 truncate">
                                        镜头 {shot.shotId}
                                      </span>
                                    </div>
                                    <span className="text-[10px] font-mono text-slate-400 shrink-0">
                                      {shotDone}/{shot.steps.length}
                                    </span>
                                  </div>

                                  {isShotExpanded && (
                                    <div className="mt-1 ml-4 pl-2 border-l border-slate-200 space-y-0.5">
                                      {shot.steps.map((step) =>
                                        renderLeafStep(
                                          step,
                                          step.tool === 'film.shot_motion_prompt'
                                            ? '视频动态提示词提取'
                                            : step.tool === 'film.shot_video'
                                            ? '镜头视频制作'
                                            : step.title
                                        )
                                      )}
                                    </div>
                                  )}
                                </div>
                              );
                            })
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* 资产清单工序 + 其他阶段：按 Tool 工序清单展示 */}
            {isPhaseExpanded && (!phase.clips || phase.clips.length === 0) && (
              <div className="border-t border-slate-100 divide-y divide-slate-100 bg-slate-50/40">
                {phase.tools
                  .filter(
                    (b) =>
                      !(
                        phase.phaseId === 'phase_lookdev' &&
                        (b.tool === 'film.entity_spec' || b.tool === 'film.lookdev')
                      )
                  )
                  .map((bucket) => {
                  const toolKey = `${phase.phaseId}:${bucket.tool}`;
                  const bSteps = bucket.steps;
                  const bCompleted = bSteps.filter((s) => s.status === 'completed').length;
                  const bRunning = bSteps.some((s) => s.status === 'running');
                  const bFailed = bSteps.some((s) => s.status === 'failed');
                  const bAllDone = bSteps.length > 0 && bCompleted === bSteps.length;
                  const bDurationMs = bSteps.reduce((sum, s) => sum + (s.durationMs || 0), 0);

                  const toolStatus = bAllDone
                    ? 'completed'
                    : bRunning
                    ? 'running'
                    : bFailed
                    ? 'failed'
                    : 'pending';

                  const defaultToolExpanded =
                    bSteps.length > 0 && (bRunning || bFailed || (phase.tools.length === 1 && !bAllDone));
                  const isToolExpanded = subOverrides[toolKey] ?? defaultToolExpanded;

                  // 单子任务：工序下只有一个步骤时直接显示该步骤，不再套可展开的工序父节点
                  if (bSteps.length === 1) {
                    return (
                      <div key={toolKey} className="pl-5 pr-2.5 py-0.5">
                        {renderLeafStep(bSteps[0])}
                      </div>
                    );
                  }

                  return (
                    <div key={toolKey} className="pl-5 pr-2.5 py-1.5">
                      <div
                        onClick={() => {
                          if (bSteps.length > 0) {
                            setSubOverrides((prev) => ({ ...prev, [toolKey]: !isToolExpanded }));
                          }
                        }}
                        className={`flex items-center justify-between gap-2 text-[11px] ${
                          bSteps.length > 0 ? 'cursor-pointer' : ''
                        }`}
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          {bSteps.length > 0 ? (
                            <span className="text-[9px] text-slate-400 shrink-0 w-3 text-center">
                              {isToolExpanded ? '▼' : '▶'}
                            </span>
                          ) : (
                            <span className="w-3 shrink-0" />
                          )}
                          {isExecutionMode ? (
                            <StatusIcon status={toolStatus} />
                          ) : (
                            <span className="w-1 h-1 rounded-full bg-slate-400 shrink-0" />
                          )}
                          <span className="font-medium text-slate-700 truncate" title={`${bucket.label} (${bucket.tool})`}>
                            {bucket.label}
                          </span>
                        </div>
                        <div className="shrink-0 flex items-center gap-1.5 text-[10px]">
                          {bSteps.length > 0 ? (
                            <>
                              <span className="font-mono text-slate-500">
                                {bCompleted}/{bSteps.length}
                              </span>
                              {bAllDone && bDurationMs > 0 && (
                                <span className="font-mono text-slate-400">
                                  {(bDurationMs / 1000).toFixed(1)}s
                                </span>
                              )}
                            </>
                          ) : (
                            <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 font-medium">
                              {bucket.dynamic ? '待确定' : isExecutionMode ? '待排队' : '1 步'}
                            </span>
                          )}
                        </div>
                      </div>

                      {bSteps.length > 0 && isToolExpanded && (
                        <div className="mt-1.5 ml-4 pl-2.5 border-l border-slate-200 space-y-1">
                          {bSteps.map((step) => renderLeafStep(step))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* 定妆阶段：清单提取之后，按实体列「提示词 / 生图」；未提取时占位 */}
            {isPhaseExpanded && phase.phaseId === 'phase_lookdev' && (
              <div className="border-t border-slate-100 bg-slate-50/40">
                <div
                  onClick={() => {
                    if (hasLookdevEntities) {
                      setSubOverrides((prev) => ({ ...prev, [lookdevGroupKey]: !isLookdevGroupExpanded }));
                    }
                  }}
                  className={`pl-5 pr-2.5 py-1.5 flex items-center justify-between gap-2 text-[11px] ${
                    hasLookdevEntities ? 'cursor-pointer' : ''
                  }`}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    {hasLookdevEntities ? (
                      <span className="text-[9px] text-slate-400 shrink-0 w-3 text-center">
                        {isLookdevGroupExpanded ? '▼' : '▶'}
                      </span>
                    ) : (
                      <span className="w-3 shrink-0" />
                    )}
                    <span className="font-medium text-slate-700">定妆</span>
                  </div>
                  {!phase.entities || phase.entities.length === 0 ? (
                    <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 text-[10px]">
                      待资产清单完成后按实体展开
                    </span>
                  ) : phase.entities.length > 1 ? (
                    <span className="text-[10px] font-mono text-slate-400">
                      {phase.entities.reduce((n, e) => n + e.steps.filter((s) => s.status === 'completed').length, 0)}/
                      {phase.entities.reduce((n, e) => n + e.steps.length, 0)}
                    </span>
                  ) : null}
                </div>
                {hasLookdevEntities && isLookdevGroupExpanded && phase.entities && (
                  <div className="ml-8 pl-2 border-l border-slate-200 divide-y divide-slate-100">
                    {phase.entities.map((entity) => {
                      const entityKey = `entity:${entity.entityKey}`;
                      const entityStatus = summarizeStatus(entity.steps);
                      const entityRunning = entity.steps.some((s) => s.status === 'running');
                      const entityFailed = entity.steps.some((s) => s.status === 'failed');
                      const entityDone = entity.steps.filter((s) => s.status === 'completed').length;
                      const defaultEntityExpanded = entityRunning || entityFailed;
                      const isEntityExpanded = subOverrides[entityKey] ?? defaultEntityExpanded;

                      // 单子任务：实体下只有一个步骤时直接显示，不再套可展开的实体父节点
                      if (entity.steps.length === 1) {
                        const only = entity.steps[0];
                        return (
                          <div key={entityKey} className="pr-2.5 py-0.5">
                            {renderLeafStep(
                              only,
                              only.tool === 'film.entity_spec'
                                ? '视觉规格提示词'
                                : only.tool === 'film.lookdev'
                                ? '定妆生图'
                                : only.title
                            )}
                          </div>
                        );
                      }

                      return (
                        <div key={entityKey} className="pr-2.5 py-1.5">
                          <div
                            onClick={() => setSubOverrides((prev) => ({ ...prev, [entityKey]: !isEntityExpanded }))}
                            className="flex items-center justify-between gap-2 text-[11px] cursor-pointer"
                          >
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-[9px] text-slate-400 shrink-0 w-3 text-center">
                                {isEntityExpanded ? '▼' : '▶'}
                              </span>
                              <StatusIcon status={entityStatus} />
                              <span className="font-medium text-slate-700 truncate" title={entity.entityKey}>
                                {entity.label}
                              </span>
                            </div>
                            <span className="text-[10px] font-mono text-slate-400 shrink-0">
                              {entity.steps.length === 0 ? '待定妆' : `${entityDone}/${entity.steps.length}`}
                            </span>
                          </div>

                          {isEntityExpanded && (
                            <div className="mt-1 ml-4 pl-2 border-l border-slate-200 space-y-0.5">
                              {entity.steps.map((step) =>
                                renderLeafStep(
                                  step,
                                  step.tool === 'film.entity_spec'
                                    ? '视觉规格提示词'
                                    : step.tool === 'film.lookdev'
                                    ? '定妆生图'
                                    : step.title
                                )
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};
