import { z } from 'zod';
import {
  assetManifestTool,
  entitySpecTool,
  lookdevTool,
} from '../../tools/film-production/index.js';
import { imageUpscaleTool } from '../../tools/media/index.js';
import { taskDispatcher, taskStore } from '../../task-engine/index.js';
import { buildPlanStepDescriptor } from '../session-store.js';
import type { AgentFocusContext, PlanStepRecord, SubmittableToolSpec } from '../types.js';
import type { VisionImageRef } from '../../llm/vision-perception.js';
import type { ProjectStaleMap } from '../../project-store/freshness.js';

export function lookdevCapabilities(): SubmittableToolSpec[] {
  return [
    {
      toolName: assetManifestTool.toolName,
      title: '提取与维护全剧资产清单',
      stageName: '全剧核心资产清单提取',
      description: assetManifestTool.description,
      schema: assetManifestTool.inputSchema || z.any(),
      targetKind: 'global',
    },
    {
      toolName: entitySpecTool.toolName,
      title: '单实体视觉规格精细推演与修改',
      stageName: '单实体视觉规格推演',
      description: entitySpecTool.description,
      schema: entitySpecTool.inputSchema || z.any(),
      targetKind: 'character',
    },
    {
      toolName: lookdevTool.toolName,
      title: '角色、场景与道具定妆',
      stageName: '视觉资产定妆',
      description: lookdevTool.description,
      schema: lookdevTool.inputSchema || z.any(),
      targetKind: 'character',
      producesTargetEntity: true,
      validateState: (params, ctx) => {
        const { targetKind, targetId } = params || {};
        if (!targetKind || !targetId) {
          return { ok: false, message: '定妆工序缺少目标类型 targetKind 或目标编号 targetId' };
        }
        const { characters, locations, items } = getLookdevContext(ctx.projectId);
        const poolMap: Record<string, { pool: any[]; idKey: string; label: string }> = {
          character: { pool: characters, idKey: 'characterId', label: '角色' },
          location: { pool: locations, idKey: 'locationId', label: '场景' },
          item: { pool: items, idKey: 'itemId', label: '道具' },
        };
        const targetMeta = poolMap[targetKind];
        if (targetMeta) {
          const found = targetMeta.pool.find((e: any) => e[targetMeta.idKey] === targetId || e.id === targetId);
          if (!found) {
            const valid = targetMeta.pool
              .map((e: any) => `${e.name || e[targetMeta.idKey]}(${e[targetMeta.idKey] || e.id})`)
              .join('、');
            return {
              ok: false,
              message: `在当前项目中未找到${targetMeta.label} [${targetId}]，当前合法${targetMeta.label}为：${valid || '暂无'}`,
            };
          }
        }
        return { ok: true, data: params };
      },
    },
    {
      toolName: imageUpscaleTool.toolName,
      title: '高清超分定妆资产（SeedVR2）',
      stageName: 'SeedVR2 高清超分',
      description: imageUpscaleTool.description,
      schema: imageUpscaleTool.inputSchema || z.any(),
      targetKind: 'character',
      validateState: (params, ctx) => {
        const { targetKind, targetId, multiplier = 2, force = false } = params || {};
        if (!targetKind || !targetId) {
          return { ok: false, message: '高清超分参数不完整，请指明目标类型 targetKind 与目标编号 targetId。' };
        }
        if (['character', 'location', 'item'].includes(targetKind)) {
          const { characters, locations, items } = getLookdevContext(ctx.projectId);
          const pool = targetKind === 'character' ? characters : targetKind === 'location' ? locations : items;
          const kindLabel = targetKind === 'character' ? '角色' : targetKind === 'location' ? '场景' : '道具';
          const matched = pool.find(
            (item: any) => (item.characterId || item.locationId || item.itemId || item.id) === targetId
          );
          if (!matched) {
            const valid = pool
              .map((item: any) => `${item.name || item.id}(${item.characterId || item.locationId || item.itemId || item.id})`)
              .join('、');
            return {
              ok: false,
              message: `在当前项目中未找到${kindLabel} [${targetId}]，当前合法资产为：${valid || '暂无'}`,
            };
          }
          if (!matched.imageUrl && !ctx.allowPendingUpstream) {
            return {
              ok: false,
              message: `${kindLabel}【${matched.name || targetId}】尚未生成定妆图，无法执行高清超分，请先进行视觉定妆。`,
            };
          }
          const upscaleMeta = getActiveEntityUpscale(matched);
          const alreadyProcessed = Boolean(!force && upscaleMeta && upscaleMeta.multiplier >= multiplier);
          return {
            ok: true,
            data: params,
            alreadyProcessed,
            ...(alreadyProcessed
              ? {
                  alreadyProcessedReply: `目标已完成 ${multiplier}× 高清超分，无需重复处理。如需升级更高倍率（如 4×）或强制重新超分，请明确告诉我。`,
                }
              : {}),
          };
        }
        return { ok: true, data: params };
      },
    },
  ];
}

import { ProjectStore } from '../../project-store/ProjectStore.js';
import { computeProjectStaleMap } from '../../project-store/freshness.js';
import type { ImageUpscaleMeta } from '../../project-store/contracts/film-production/lookdev.js';
import { getTaskHealthSnapshot } from '../context.js';

export function getActiveEntityUpscale(entity: any): ImageUpscaleMeta | undefined {
  if (!entity?.imageUrl || !Array.isArray(entity.versions) || entity.versions.length === 0) {
    return undefined;
  }
  const activeVersion =
    (entity.selectedVersionId
      ? entity.versions.find((v: any) => v.versionId === entity.selectedVersionId)
      : undefined) ||
    entity.versions.find((v: any) => v.imageUrl === entity.imageUrl) ||
    entity.versions[entity.versions.length - 1];
  return activeVersion?.upscale;
}

function formatImageAndUpscaleStatus(entity: any, readyLabel: string): string {
  if (!entity?.imageUrl) return '待定妆';
  const up = getActiveEntityUpscale(entity);
  return up ? `${readyLabel}（已超分 ${up.multiplier}×）` : `${readyLabel}（未超分）`;
}

function summarizeVisualSpec(entity: any): string {
  const raw = String(entity?.promptZh || entity?.appearanceSummary || entity?.description || '').trim();
  if (!raw) return '未定';
  return raw.length > 150 ? `${raw.slice(0, 150)}...` : raw;
}

export function getLookdevContext(projectId: string) {
  const store = ProjectStore.getInstance();
  const project = store.getProject(projectId) as any;
  const entities = (store.getArtifact(projectId, 'lookdev_entities') as any) || project?.entities || {};
  const prd = (store.getArtifact(projectId, 'prd') as any) || project?.prd || {};
  const characters: any[] = Array.isArray(entities.characters) ? entities.characters : [];
  const locations: any[] = Array.isArray(entities.locations) ? entities.locations : [];
  const items: any[] = Array.isArray(entities.items) ? entities.items : [];
  const pendingChars = characters.filter((character) => !character.imageUrl);
  const pendingLocs = locations.filter((location) => !location.imageUrl);
  const pendingItems = items.filter((item) => !item.imageUrl);
  const unupscaledChars = characters.filter((character) => Boolean(character.imageUrl) && !getActiveEntityUpscale(character));
  const unupscaledLocs = locations.filter((location) => Boolean(location.imageUrl) && !getActiveEntityUpscale(location));
  const unupscaledItems = items.filter((item) => Boolean(item.imageUrl) && !getActiveEntityUpscale(item));

  // 4. 全链路感知：设定已重新提炼或手改、导致旧定妆图过期的脏实体
  const staleMap = computeProjectStaleMap(projectId);
  const staleEntities = Object.entries(staleMap.entities || {}).map(([id, s]) => ({ id, ...s }));
  const staleChars = staleEntities.filter((e) => e.kind === 'character');
  const staleLocs = staleEntities.filter((e) => e.kind === 'location');
  const staleItems = staleEntities.filter((e) => e.kind === 'item');

  // 5. 任务流水健康感知：失败任务与进行中任务实时快照
  const taskHealth = getTaskHealthSnapshot(projectId, 'film.');

  return {
    project, entities, prd, characters, locations, items, pendingChars, pendingLocs, pendingItems,
    unupscaledChars, unupscaledLocs, unupscaledItems,
    staleMap, staleEntities, staleChars, staleLocs, staleItems,
    taskHealth,
    pendingCharIds: pendingChars.map((character) => character.characterId || character.id),
    pendingLocIds: pendingLocs.map((location) => location.locationId || location.id),
    pendingItemIds: pendingItems.map((item) => item.itemId || item.id),
    charSummary: characters.map((character) =>
      `- 角色[${character.name}](ID: ${character.characterId || character.id}): 身份=${character.identity || '未知'}, 实图造型=${summarizeVisualSpec(character)}, 定妆图=${formatImageAndUpscaleStatus(character, '已定妆')}`
    ).join('\n'),
    locSummary: locations.map((location) => {
      const layout = location.spatialLayout;
      const layoutDesc = layout ? ` 空间蓝图=[${layout}]` : '';
      return `- 场景[${location.name}](ID: ${location.locationId || location.id}): 氛围=${location.atmosphere || '未知'}, 陈设=${location.appearanceSummary || '未知'}, 概念图=${formatImageAndUpscaleStatus(location, '已出图')}${layoutDesc}`;
    }).join('\n'),
    itemSummary: items.map((item) =>
      `- 道具[${item.name}](ID: ${item.itemId || item.id}): 实图设定=${summarizeVisualSpec(item)}, 特写=${formatImageAndUpscaleStatus(item, '已出图')}`
    ).join('\n'),
  };
}


export interface LookdevEntityRef {
  targetKind: 'character' | 'location' | 'item';
  targetId: string;
  label: string;
}

/** 戏份层级别名：创作者说“主角/配角”与 schema 的 primary/supporting 视为同一范围 */
const IMPORTANCE_ALIASES: Record<string, string> = {
  主角: 'primary',
  主要角色: 'primary',
  配角: 'supporting',
  次要角色: 'minor',
};

/** targetEntities 里的一个值是否命中该实体：名字 / ID / 戏份层级 */
function entityMatchesScope(item: any, id: string, target: string): boolean {
  const value = target.trim();
  const importance = String(IMPORTANCE_ALIASES[value] || value).toLowerCase();
  return (
    value === id ||
    value === item.name ||
    value === item.characterId ||
    value === item.locationId ||
    value === item.itemId ||
    importance === String(item.importance || '').toLowerCase()
  );
}

/** 资产清单里待定妆的实体清单，按角色→场景→道具顺序；只筛选，不派发任务 */
export function getPendingLookdevEntities(params: {
  projectId: string;
  onlyStale?: boolean;
  staleMap?: ProjectStaleMap | null;
  targetEntities?: string[];
}): LookdevEntityRef[] {
  const { projectId, onlyStale, staleMap, targetEntities } = params;
  const { characters, locations, items } = getLookdevContext(projectId);
  const groups: Array<{ list: any[]; kind: LookdevEntityRef['targetKind']; idKey: string }> = [
    { list: characters, kind: 'character', idKey: 'characterId' },
    { list: locations, kind: 'location', idKey: 'locationId' },
    { list: items, kind: 'item', idKey: 'itemId' },
  ];

  const entities: LookdevEntityRef[] = [];
  for (const { list, kind, idKey } of groups) {
    for (const item of list) {
      const id = item[idKey] || item.id;
      if (!id) continue;
      const needsRun = !onlyStale || !item.imageUrl || !item.promptZh || Boolean(staleMap?.entities?.[id]);
      const inScope =
        !targetEntities?.length ||
        targetEntities.some((target) => entityMatchesScope(item, id, String(target)));
      if (needsRun && inScope) {
        entities.push({ targetKind: kind, targetId: id, label: item.name || id });
      }
    }
  }
  return entities;
}

/**
 * 展开单个实体的视觉规格 + 定妆两步。
 * 仅在 advanceMasterPlanIfNeeded 中按实体逐一调用，确保同一时刻只有一个实体进入任务队列。
 */
export async function expandNextEntityStep(params: {
  projectId: string;
  sessionId: string;
  messageId: string;
  parentTaskId?: string;
  entity: LookdevEntityRef;
  stopAfter?: string;
}): Promise<PlanStepRecord[]> {
  const { projectId, sessionId, messageId, parentTaskId, entity, stopAfter } = params;

  const specTask = await taskDispatcher.dispatch({
    projectId,
    toolName: 'film.entity_spec',
    parentTaskId,
    input: {
      projectId,
      targetKind: entity.targetKind,
      targetId: entity.targetId,
      name: entity.label,
      __chatContext: { sessionId, messageId },
    },
    idempotencyKey: `chat:${sessionId}:${messageId}:master:spec:${entity.targetKind}:${entity.targetId}`,
  });
  const specLive = taskStore.getTask(specTask.taskId) || specTask;
  const specDesc = buildPlanStepDescriptor('film.entity_spec', {
    targetKind: entity.targetKind,
    targetId: entity.targetId,
    name: entity.label,
  });
  const expandedSteps: PlanStepRecord[] = [{
    stepIndex: 0,
    taskId: specLive.taskId,
    tool: 'film.entity_spec',
    title: `视觉规格 · ${entity.label}`,
    status: specLive.status,
    phaseId: specDesc.phaseId,
    phaseTitle: specDesc.phaseTitle,
    gate: specDesc.gate,
    artifactRef: specDesc.artifactRef,
  }];
  if (stopAfter === 'film.entity_spec') return expandedSteps;

  const lookdevTask = await taskDispatcher.dispatch({
    projectId,
    toolName: 'film.lookdev',
    parentTaskId,
    input: {
      projectId,
      targetKind: entity.targetKind,
      targetId: entity.targetId,
      name: entity.label,
      __chatContext: { sessionId, messageId },
    },
    idempotencyKey: `chat:${sessionId}:${messageId}:master:lookdev:${entity.targetKind}:${entity.targetId}`,
    dependsOnTaskIds: [specLive.taskId],
  });
  const lookdevLive = taskStore.getTask(lookdevTask.taskId) || lookdevTask;
  const lookdevDesc = buildPlanStepDescriptor('film.lookdev', {
    targetKind: entity.targetKind,
    targetId: entity.targetId,
    name: entity.label,
  });
  expandedSteps.push({
    stepIndex: 0,
    taskId: lookdevLive.taskId,
    tool: 'film.lookdev',
    title: `定妆出图 · ${entity.label}`,
    status: lookdevLive.status,
    phaseId: lookdevDesc.phaseId,
    phaseTitle: lookdevDesc.phaseTitle,
    gate: lookdevDesc.gate,
    artifactRef: lookdevDesc.artifactRef,
  });
  return expandedSteps;
}


export function renderLookdevStatusLine(projectId: string): string {
  const lookdevCtx = getLookdevContext(projectId);
  const charList = lookdevCtx.characters.map((c: any) => `${c.name}(${c.characterId})`).join('、') || '暂无';
  const locList = lookdevCtx.locations.map((l: any) => `${l.name}(${l.locationId})`).join('、') || '暂无';
  const itemList = lookdevCtx.items.map((i: any) => `${i.name}(${i.itemId})`).join('、') || '暂无';
  return `- 阶段 2 · 视觉资产库：角色[${charList}] | 场景[${locList}] | 道具[${itemList}]（待定妆: 角色${lookdevCtx.pendingChars.length}/场景${lookdevCtx.pendingLocs.length}/道具${lookdevCtx.pendingItems.length}）`;
}

export function resolveLookdevFocusDetails(projectId: string, entityId: string): string[] {
  const { characters, locations, items } = getLookdevContext(projectId);
  const matched = [...characters, ...locations, ...items].find(
    (item: any) => (item.characterId || item.locationId || item.itemId) === entityId
  );
  if (!matched) return [];
  const upscaleMeta = getActiveEntityUpscale(matched);
  return [
    `当前状态：${matched.imageUrl ? '已定妆' : '待定妆'}${
      matched.imageUrl ? (upscaleMeta ? `（已超分 ${upscaleMeta.multiplier}×）` : '（未超分）') : ''
    }`,
  ];
}

export function resolveLookdevFocusImages(
  projectId: string,
  focus: AgentFocusContext,
  ctx?: { hasAttachments?: boolean }
): VisionImageRef[] {
  const { characters, locations, items } = getLookdevContext(projectId);
  const targetId = focus.target?.id;
  const targetKind = focus.target?.kind;
  const matched = targetId
    ? (targetKind === 'character'
        ? characters
        : targetKind === 'location'
        ? locations
        : targetKind === 'item'
        ? items
        : [...characters, ...locations, ...items]
      ).find((item: any) => (item.characterId || item.locationId || item.itemId) === targetId)
    : undefined;

  if (matched) {
    const label = focus.target?.label || matched.name || targetId || '当前资产';
    const note = matched.promptZh || matched.appearanceSummary;
    const images: VisionImageRef[] = [];
    if (matched.imageUrl) {
      images.push({
        mediaUrl: matched.imageUrl,
        label,
        role: '当前定妆实图',
        note,
      });
    }
    if (matched.referenceImageUrl && matched.referenceImageUrl !== matched.imageUrl) {
      images.push({
        mediaUrl: matched.referenceImageUrl,
        label,
        role: '原始参考底图',
      });
    }
    return images;
  }

  // 未点选具体卡片但创作者本轮主动发了截图/局部图时，依据结构化 focus.meta.activeTab 附带候选实体做“图对图”识别
  if (!ctx?.hasAttachments) return [];
  const activeTab = focus.meta?.activeTab;
  const candidatePool =
    activeTab === 'locations'
      ? locations.map((l: any) => ({ id: l.locationId, name: l.name, imageUrl: l.imageUrl, kind: '场景' }))
      : activeTab === 'items'
      ? items.map((i: any) => ({ id: i.itemId, name: i.name, imageUrl: i.imageUrl, kind: '道具' }))
      : characters.map((c: any) => ({ id: c.characterId, name: c.name, imageUrl: c.imageUrl, kind: '角色' }));

  return candidatePool
    .filter((item) => Boolean(item.imageUrl))
    .slice(0, 4)
    .map((item) => ({
      mediaUrl: item.imageUrl,
      label: `${item.name}(ID: ${item.id})`,
      role: `当前展台候选${item.kind}实图`,
    }));
}
