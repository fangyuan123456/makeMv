/**
 * director/plan/fixed-pipeline.ts
 * 固定流水线实时投影与确定性裁剪编译器。
 *
 * 核心原则：
 * 1. 流水线顺序固定、不可跳步，起点永远由 ProjectStore 实际产物的“首个未完成节点”自动推导；
 * 2. 一次意图识别只需给出终点 (endNode) + needsRefine (是否触发隐藏二次意图识别) + 可选局部作用域；
 * 3. 当 endNode 跨过隐藏 Step（refine_lookdev / refine_storyboard）且 needsRefine === true 时，
 *    自动把本轮停点设在隐藏 Step 之前，并将后续目标挂入 followUps，由隐藏 Step 静默收窄后同卡续跑。
 */

import { ProjectStore } from '../../project-store/ProjectStore.js';
import { computeProjectStaleMap } from '../../project-store/freshness.js';
import { resolveProjectStorySource } from '../../project-store/story-source.js';
import { taskStore } from '../../task-engine/task-store.js';
import { evaluateGameAssemblyPhase } from '../domains/game-assembly.js';
import { getPendingLookdevEntities } from '../domains/lookdev.js';
import { getClipShots } from '../domains/storyboard.js';
import type { PlanScope } from '../types.js';

export const DEFAULT_SCREENPLAY_USER_PROMPT = '创作互动影游剧本';

export function isMeaningfulStoryBrief(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed !== DEFAULT_SCREENPLAY_USER_PROMPT;
}

/**
 * 解析并回填项目级一等故事简报（project.meta.storyBrief）。
 * 优先级：显式传入的有效 userPrompt > 已落盘的 project.meta.storyBrief > fallbackHint > taskStore 最近一次剧本任务的 userPrompt。
 */
export function resolveProjectStoryBrief(
  projectId: string,
  explicitUserPrompt?: string,
  fallbackHint?: string
): string | undefined {
  if (!projectId) {
    return isMeaningfulStoryBrief(explicitUserPrompt)
      ? explicitUserPrompt.trim()
      : isMeaningfulStoryBrief(fallbackHint)
      ? fallbackHint.trim()
      : undefined;
  }

  const store = ProjectStore.getInstance();
  const project = store.getProject(projectId);
  const stored = isMeaningfulStoryBrief(project?.meta?.storyBrief)
    ? project.meta.storyBrief.trim()
    : undefined;

  if (isMeaningfulStoryBrief(explicitUserPrompt)) {
    const trimmed = explicitUserPrompt.trim();
    if (trimmed !== stored) {
      project.meta.storyBrief = trimmed;
      store.saveProject(project);
    }
    return trimmed;
  }

  if (stored) {
    return stored;
  }

  if (isMeaningfulStoryBrief(fallbackHint)) {
    const trimmed = fallbackHint.trim();
    project.meta.storyBrief = trimmed;
    store.saveProject(project);
    return trimmed;
  }

  const recentScreenplayTask = taskStore
    .getTasksByProject(projectId)
    .find(
      (task) =>
        task.toolName === 'planner.screenplay_writer' &&
        isMeaningfulStoryBrief((task.input as any)?.userPrompt)
    );
  if (recentScreenplayTask) {
    const recovered = String((recentScreenplayTask.input as any).userPrompt).trim();
    project.meta.storyBrief = recovered;
    store.saveProject(project);
    return recovered;
  }

  return undefined;
}

export const FIXED_PIPELINE_NODES = [
  'planner.screenplay_writer',
  'film.asset_manifest',
  'film.lookdev',
  'film.shooting_script',
  'film.shot_video',
  'game.prd',
  'game.assembly',
] as const;

export type FixedPipelineNode = (typeof FIXED_PIPELINE_NODES)[number];

export interface PipelineNodeState {
  node: FixedPipelineNode;
  completed: boolean;
}

export interface FixedPipelineProjection {
  nodes: PipelineNodeState[];
  firstIncompleteNode: FixedPipelineNode | null;
}

export interface CompileFixedPipelineInput {
  projectId: string;
  endNode: FixedPipelineNode;
  userPrompt?: string;
  clipId?: string;
  scope?: Partial<PlanScope>;
}

export interface CompiledFixedPipelinePlan {
  operations: Array<{ tool: string; title: string; params: Record<string, any> }>;
  planScope: PlanScope;
  startNode: FixedPipelineNode;
  effectiveStopNode: FixedPipelineNode;
  triggersHiddenRefine: boolean;
}

/**
 * 从 ProjectStore 实际产物实时投影固定流水线各节点的完成态（支持按 targetActs / targetEntities 作用域计算）。
 */
export function projectFixedPipelineState(
  projectId: string,
  scope?: Partial<PlanScope>
): FixedPipelineProjection {
  const store = ProjectStore.getInstance();
  const story = resolveProjectStorySource(projectId);
  const allClips: Array<{ id: string }> = story?.clips || [];
  const hasScreenplay = allClips.length > 0;

  const entities = store.getArtifact<any>(projectId, 'lookdev_entities');
  const allEntities: any[] = [
    ...(Array.isArray(entities?.characters) ? entities.characters : []),
    ...(Array.isArray(entities?.locations) ? entities.locations : []),
    ...(Array.isArray(entities?.items) ? entities.items : []),
  ];
  const hasManifest = allEntities.length > 0;
  const pendingLookdev = hasManifest
    ? getPendingLookdevEntities({
        projectId,
        onlyStale: true,
        targetEntityKinds: scope?.targetEntityKinds,
        targetEntities: scope?.targetEntities,
      })
    : [];
  const lookdevDone = hasManifest && pendingLookdev.length === 0;

  const storyboards = store.getArtifact<any[]>(projectId, 'storyboards');
  const filmSpec = store.getArtifact<any>(projectId, 'film_spec');
  const specClips: any[] = Array.isArray(storyboards) && storyboards.length > 0
    ? storyboards
    : Array.isArray(filmSpec?.clips)
    ? filmSpec.clips
    : [];
  const targetClipIds = scope?.targetClipIds?.length
    ? scope.targetClipIds
    : scope?.targetActs?.length
    ? scope.targetActs
        .map((actNum) => allClips[actNum - 1]?.id)
        .filter((id): id is string => Boolean(id))
    : allClips.map((c) => c.id);

  const scopedSpecClips = targetClipIds.length
    ? specClips.filter((c) => targetClipIds.includes(c.clipId || c.sourceNodeId || c.id))
    : specClips;

  const shootingScriptDone =
    hasScreenplay &&
    targetClipIds.length > 0 &&
    scopedSpecClips.length >= targetClipIds.length &&
    scopedSpecClips.every((c) => Array.isArray(c?.shots) && c.shots.length > 0);

  const staleMap = computeProjectStaleMap(projectId);
  const shotVideoDone =
    shootingScriptDone &&
    scopedSpecClips.every((c) =>
      c.shots.every((s: any) => Boolean(s?.videoUrl) && !staleMap.shotVideos[s.shotId])
    );

  const gameEval = evaluateGameAssemblyPhase(projectId);
  const prdDone = gameEval.hasPrd;
  const assemblyDone = gameEval.hasIndexHtml && gameEval.hasStoryJson;

  const nodes: PipelineNodeState[] = [
    { node: 'planner.screenplay_writer', completed: hasScreenplay },
    { node: 'film.asset_manifest', completed: hasManifest },
    { node: 'film.lookdev', completed: lookdevDone },
    { node: 'film.shooting_script', completed: shootingScriptDone },
    { node: 'film.shot_video', completed: shotVideoDone },
    { node: 'game.prd', completed: prdDone },
    { node: 'game.assembly', completed: assemblyDone },
  ];

  const firstIncomplete = nodes.find((n) => !n.completed)?.node ?? null;
  return { nodes, firstIncompleteNode: firstIncomplete };
}

function nodeIndex(node: FixedPipelineNode): number {
  return FIXED_PIPELINE_NODES.indexOf(node);
}

/**
 * 确定性裁剪编译器：根据项目当前产物投影自动定起点，根据 endNode + needsRefine 决定是否在隐藏 Step 处设检查点。
 */
export function compileFixedPipelineIntent(
  input: CompileFixedPipelineInput
): CompiledFixedPipelinePlan | null {
  const { projectId, endNode, userPrompt, clipId, scope } = input;
  const projection = projectFixedPipelineState(projectId, scope);
  let startNode = projection.firstIncompleteNode;
  const endIdx = nodeIndex(endNode);
  const hasExplicitRedoTarget = Boolean(
    scope?.targetEntityKinds?.length ||
      scope?.targetEntities?.length ||
      scope?.targetShotIds?.length ||
      scope?.targetClipIds?.length
  );
  if (!startNode || endIdx < nodeIndex(startNode)) {
    if (!hasExplicitRedoTarget) return null;
    startNode = endNode;
  }

  const startIdx = nodeIndex(startNode);

  // 隐藏的二次意图识别 Step 触发条件（纯确定性，零额外 LLM 参数）：
  // 只有 endNode 恰好落在对应阶段且尚未给出确定性类别筛选时才触发（例如“只做主角定妆”需待清单出炉后挑出主角）；
  // 若已通过 targetEntityKinds（如只做角色定妆）明确大类筛选，或 endNode 直达游戏成品，则全量直通不额外停顿。
  let effectiveStopNode: FixedPipelineNode = endNode;
  let followUps: FixedPipelineNode[] | undefined;
  let triggersHiddenRefine = false;

  const manifestIdx = nodeIndex('film.asset_manifest');
  const scriptIdx = nodeIndex('film.shooting_script');

  // 仅当只做了纯大类筛选（如 targetEntityKinds: ['character']）且未指定具体/自然语言 targetEntities 时才跳过检查点；
  // 只要带了 targetEntities（如“主角”“反派”“某角色”）且清单尚未落盘，必须停在资产清单后由检查点结合真实清单落成真名。
  const isPureEntityKindFilter =
    Boolean(scope?.targetEntityKinds?.length) && !scope?.targetEntities?.length;

  if (endNode === 'film.lookdev' && startIdx <= manifestIdx && !isPureEntityKindFilter) {
    effectiveStopNode = 'film.asset_manifest';
    followUps = [endNode];
    triggersHiddenRefine = true;
  } else if (endNode === 'film.shot_video' && startIdx <= scriptIdx) {
    effectiveStopNode = 'film.shooting_script';
    followUps = [endNode];
    triggersHiddenRefine = true;
  }

  // 根据起点自动构造首个合法执行步骤（定妆阶段永远从第一个未提词/未定妆实体起步，绝不跳步）
  const operations: Array<{ tool: string; title: string; params: Record<string, any> }> = [];
  if (startNode === 'planner.screenplay_writer') {
    const resolvedBrief = resolveProjectStoryBrief(projectId, userPrompt);
    operations.push({
      tool: 'planner.screenplay_writer',
      title: '全景剧本推演',
      params: { projectId, userPrompt: resolvedBrief || DEFAULT_SCREENPLAY_USER_PROMPT },
    });
  } else if (startNode === 'film.asset_manifest') {
    operations.push({
      tool: 'film.asset_manifest',
      title: '全剧资产清单提炼',
      params: { projectId },
    });
  } else if (startNode === 'film.lookdev') {
    const store = ProjectStore.getInstance();
    const entities = store.getArtifact<any>(projectId, 'lookdev_entities') || {};
    const poolByKind = {
      character: Array.isArray(entities.characters) ? entities.characters : [],
      location: Array.isArray(entities.locations) ? entities.locations : [],
      item: Array.isArray(entities.items) ? entities.items : [],
    };
    const pending = getPendingLookdevEntities({
      projectId,
      onlyStale: true,
      targetEntityKinds: scope?.targetEntityKinds,
      targetEntities: scope?.targetEntities,
    });
    for (const ref of pending) {
      const entity = poolByKind[ref.targetKind].find(
        (item: any) => (item.characterId || item.locationId || item.itemId || item.id) === ref.targetId
      );
      if (!entity?.promptZh?.trim()) {
        operations.push({
          tool: 'film.entity_spec',
          title: `视觉规格 · ${ref.label}`,
          params: { projectId, targetKind: ref.targetKind, targetId: ref.targetId, name: ref.label },
        });
      }
      operations.push({
        tool: 'film.lookdev',
        title: `定妆 · ${ref.label}`,
        params: { projectId, targetKind: ref.targetKind, targetId: ref.targetId },
      });
    }
  } else if (startNode === 'film.shooting_script') {
    const allClips = resolveProjectStorySource(projectId)?.clips || [];
    const targetClips = scope?.targetClipIds?.length
      ? scope.targetClipIds
      : scope?.targetActs?.length
      ? scope.targetActs.map((n) => allClips[n - 1]?.id).filter((id): id is string => Boolean(id))
      : allClips.map((c: any) => c.id);

    // 若终点覆盖到视频渲染，先补齐「已有台本但尚有未成片镜头」的分幕（如 c1-05），防止跨幕续跑时漏镜
    if (endIdx >= nodeIndex('film.shot_video')) {
      for (const cid of targetClips) {
        const shots = getClipShots(projectId, cid);
        if (shots.length === 0) continue;
        const missingShots = shots.filter(
          (s) =>
            !s.videoUrl &&
            (!scope?.targetShotIds?.length || scope.targetShotIds.includes(s.shotId))
        );
        for (const shot of missingShots) {
          if (!shot?.shotId) continue;
          operations.push({
            tool: 'film.shot_motion_prompt',
            title: `动态推演 · ${shot.title || shot.shotId}`,
            params: { projectId, clipId: cid, shotId: shot.shotId },
          });
          operations.push({
            tool: 'film.shot_video',
            title: `视频渲染 · ${shot.title || shot.shotId}`,
            params: { projectId, clipId: cid, shotId: shot.shotId, force: true },
          });
        }
      }
    }

    const pendingClips = targetClips.filter((cid: string) => getClipShots(projectId, cid).length === 0);
    const selectedClips =
      pendingClips.length > 0
        ? pendingClips
        : operations.length > 0
        ? []
        : clipId
        ? [clipId]
        : targetClips.slice(0, 1);
    for (const cid of selectedClips) {
      const clipObj = allClips.find((c: any) => c.id === cid);
      operations.push({
        tool: 'film.shooting_script',
        title: `分幕摄制台本 · ${clipObj?.title || cid}`,
        params: { projectId, clipId: cid },
      });
    }
  } else if (startNode === 'film.shot_video') {
    const allClips = resolveProjectStorySource(projectId)?.clips || [];
    const targetClips = scope?.targetClipIds?.length
      ? scope.targetClipIds
      : scope?.targetActs?.length
      ? scope.targetActs.map((n) => allClips[n - 1]?.id).filter((id): id is string => Boolean(id))
      : allClips.map((c: any) => c.id);
    const staleMap = computeProjectStaleMap(projectId);
    for (const targetClip of targetClips) {
      const shots = getClipShots(projectId, targetClip);
      const scopedShots = scope?.targetShotIds?.length
        ? shots.filter((s) => scope.targetShotIds!.includes(s.shotId))
        : shots;
      const pendingShots = scopedShots.filter(
        (s) => !s.videoUrl || Boolean(staleMap.shotVideos[s.shotId])
      );
      // 显式点名 targetShotIds，或仅针对指定幕重做视频（endNode === 'film.shot_video' 且未限定 onlyStale）时，
      // 严格执行范围内全部镜头，绝不因已有旧 videoUrl 静默丢弃 c1-01~c1-04 只剩 c1-05
      const hasExplicitClipRedo =
        endNode === 'film.shot_video' &&
        Boolean(scope?.targetClipIds?.length || scope?.targetActs?.length);
      const selectedShots =
        (Boolean(scope?.targetShotIds?.length) || hasExplicitClipRedo) && !scope?.onlyStale
          ? scopedShots
          : pendingShots.length > 0
          ? pendingShots
          : scopedShots;
      for (const shot of selectedShots) {
        if (!shot?.shotId) continue;
        operations.push({
          tool: 'film.shot_motion_prompt',
          title: `动态推演 · ${shot.title || shot.shotId}`,
          params: { projectId, clipId: targetClip, shotId: shot.shotId },
        });
        operations.push({
          tool: 'film.shot_video',
          title: `视频渲染 · ${shot.title || shot.shotId}`,
          params: { projectId, clipId: targetClip, shotId: shot.shotId, force: true },
        });
      }
    }
  } else if (startNode === 'game.prd') {
    operations.push({
      tool: 'game.prd',
      title: '游戏产品 PRD 规格',
      params: { projectId },
    });
  } else if (startNode === 'game.assembly') {
    operations.push({
      tool: 'game.assembly',
      title: '互动影游总装',
      params: { projectId },
    });
  }

  if (operations.length === 0) return null;

  const planScope: PlanScope = {
    ...(scope || {}),
    stopAfter: effectiveStopNode,
    ...(followUps ? { followUps } : {}),
  };

  return {
    operations,
    planScope,
    startNode,
    effectiveStopNode,
    triggersHiddenRefine,
  };
}
