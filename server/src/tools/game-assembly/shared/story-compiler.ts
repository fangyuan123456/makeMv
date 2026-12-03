/**
 * tools/game-assembly/shared/story-compiler.ts
 * 互动影游静态剧本数据编译与底座同步器（供 assembly-tool 与 compile-story-tool 共同依赖）
 */

import fs from 'node:fs';
import path from 'node:path';
import { ProjectStore } from '../../../project-store/ProjectStore.js';
import { resolveProjectStorySource } from '../../../project-store/story-source.js';
import type { UniversalPrdSpec } from '../../../project-store/contracts/planner/index.js';
import { RUNTIME_FILES } from '../assembly-tool/steps/02-codegen/runtime-files.js';

export interface StoryBundle {
  projectId: string;
  title: string;
  subtitle: string;
  logline: string;
  startClipId: string;
  uiTheme: {
    genreMood: string;
    hudStyle: string;
    palette: {
      primary: string;
      accent: string;
      surface: string;
      danger: string;
    };
  };
  stateSchema: Record<
    string,
    { label: string; type: string; max?: number; visibleInHud?: boolean }
  >;
  initialState: Record<string, unknown>;
  clips: any[];
  endings: any[];
  wiring: any[];
}

export interface CompileStoryInput {
  projectId: string;
  title?: string;
  prd?: any;
  scenes?: any[];
  script?: any;
  startNodeId?: string;
}

export function generateIndexHtml(title: string): string {
  const safeTitle = String(title || '互动影游').replace(/[<>]/g, '');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <title>${safeTitle}</title>
  <link rel="stylesheet" href="./runtime/player.css" />
  <link rel="stylesheet" href="./style.css" />
</head>
<body>
  <div id="app"></div>
  <script type="module" src="./js/main.js"></script>
</body>
</html>
`;
}

function buildStateSchema(
  prd: any,
  initialState: Record<string, unknown>
): StoryBundle['stateSchema'] {
  const schema: StoryBundle['stateSchema'] = {};
  const prdSchema = Array.isArray(prd?.stateSchema) ? prd.stateSchema : [];

  for (const field of prdSchema) {
    const key = String(field?.key || '').replace(/^[+!-]/, '').trim();
    if (!key) continue;
    schema[key] = {
      label: field.label || key,
      type: typeof (field.initialValue ?? initialState[key]) === 'boolean' ? 'flag' : 'number',
      ...(typeof field.max === 'number' ? { max: field.max } : {}),
      visibleInHud: field.showInHud !== false,
    };
  }

  for (const [key, val] of Object.entries(initialState)) {
    if (!schema[key]) {
      schema[key] = {
        label: key,
        type: typeof val === 'boolean' ? 'flag' : 'number',
        visibleInHud: true,
      };
    }
  }
  return schema;
}

function buildStateChangeFromTag(stateTag?: string): { add: Record<string, number> } | undefined {
  if (!stateTag?.trim()) return undefined;
  const tagKeys = stateTag
    .split(/[+,，\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tagKeys.length === 0) return undefined;
  const add: Record<string, number> = {};
  for (const k of tagKeys) add[k] = 1;
  return { add };
}

export function compileStoryBundle(
  input: CompileStoryInput,
  store: ProjectStore
): StoryBundle {
  const effectivePrd: UniversalPrdSpec | undefined =
    input.prd || store.getArtifact(input.projectId, 'prd') || (resolveProjectStorySource(input.projectId) as any);
  const prdAny = (effectivePrd || {}) as any;

  const title = input.title || prdAny.gameTitle || prdAny.title || '未命名互动影游';
  const subtitle = prdAny.genre || '互动电影体验';
  const logline =
    prdAny.logline ||
    prdAny.premiseAndPerspective ||
    '每一个选择都将改写命运轨迹，请谨慎做出你的决定。';
  const startClipId = input.startNodeId || prdAny.startNodeId || prdAny.clips?.[0]?.id || 'c1';
  const initialState = input.script?.initialState || prdAny.initialState || {};

  const uiTheme = {
    genreMood: prdAny.uiTheme?.vibeKeywords || '电影级悬疑沉浸',
    hudStyle: 'minimal-cinematic',
    palette: {
      primary: prdAny.uiTheme?.primaryColor || '#e6eef8',
      accent: prdAny.uiTheme?.accentColor || '#f59e0b',
      surface: prdAny.uiTheme?.bgColor || 'rgba(12, 16, 24, 0.86)',
      danger: '#ef4444',
    },
  };

  const filmSpec: any = store.getArtifact(input.projectId, 'film_spec');
  const storyboards: any[] = Array.isArray(store.getArtifact(input.projectId, 'storyboards'))
    ? (store.getArtifact(input.projectId, 'storyboards') as any[])
    : Array.isArray(filmSpec?.clips)
      ? filmSpec.clips
      : [];
  const lookdevEntities: any = store.getArtifact(input.projectId, 'lookdev_entities');
  const storyData: any = store.getArtifact(input.projectId, 'story');

  const resolveRenderedMedia = (nodeId: string): { videoUrl?: string; background?: string } => {
    const board = storyboards.find((b: any) => b?.clipId === nodeId || b?.id === nodeId);
    const shots: any[] = Array.isArray(board?.shots) ? board.shots : [];
    const firstVideoShot = shots.find((s: any) => typeof s?.videoUrl === 'string' && s.videoUrl.trim());
    const firstImgShot = shots.find(
      (s: any) =>
        (typeof s?.imageUrl === 'string' && s.imageUrl.trim()) ||
        (typeof s?.keyframeUrl === 'string' && s.keyframeUrl.trim())
    );
    return {
      videoUrl: board?.mergedVideoUrl || firstVideoShot?.videoUrl || undefined,
      background: firstImgShot?.imageUrl || firstImgShot?.keyframeUrl || undefined,
    };
  };

  const itemImgByName = new Map<string, string>();
  for (const item of lookdevEntities?.items || []) {
    const img = item?.imageUrl || item?.url;
    if (item?.name && img) itemImgByName.set(String(item.name).trim(), img);
  }

  const endings: any[] = Array.isArray(prdAny.endings)
    ? prdAny.endings.map((ed: any) => {
        const rendered = resolveRenderedMedia(ed.id);
        return {
          id: ed.id,
          endingType: ed.endingType || 'BE',
          title: ed.title || '专有终局',
          summary: ed.summary || '',
          ...(ed.narrativeText ? { narrativeText: ed.narrativeText } : {}),
          ...(rendered.videoUrl ? { videoUrl: rendered.videoUrl } : {}),
          ...(rendered.background ? { background: rendered.background } : {}),
          rewindTargetClipId: ed.rewindTargetClipId || startClipId,
        };
      })
    : [];

  const endingMap = new Map<string, any>(endings.map((ed) => [ed.id, ed]));
  const wiring: any[] = Array.isArray(prdAny.wiring) ? prdAny.wiring : [];
  const interactionMap = new Map<string, any>(
    (prdAny.interactions || []).map((inter: any) => [inter.id, inter])
  );
  const providedById = new Map<string, any>(
    (input.scenes || []).filter((s: any) => s?.sceneId || s?.id).map((s: any) => [s.sceneId || s.id, s])
  );

  const clips: any[] = (prdAny.clips || []).map((c: any) => {
    const clipId = c.id;
    const rendered = resolveRenderedMedia(clipId);
    const storySection = storyData?.[clipId];
    const provided = providedById.get(clipId);

    const clipOutEdge = wiring.find((w: any) => w.from === clipId);
    let nextClipId: string | null = provided?.next || null;
    let attachedInteraction: any = provided?.interaction || null;
    let attachedEnding: any = provided?.ending || null;

    if (clipOutEdge) {
      if (interactionMap.has(clipOutEdge.to)) {
        const inter = interactionMap.get(clipOutEdge.to);
        const interEdges = wiring.filter((w: any) => w.from === inter.id);
        const mappedOutcomes = (inter.outcomes || []).map((o: any) => {
          const edge = interEdges.find((w: any) => w.onOutcome === o.key);
          const targetId = edge?.to;
          const targetEnding = targetId ? endingMap.get(targetId) : undefined;
          const effectiveStateChange = o.stateChange || buildStateChangeFromTag(o.stateTag);
          const requireStateTag =
            (typeof o.requireStateTag === 'string' && o.requireStateTag.trim()) ||
            (typeof edge?.condition === 'string' && edge.condition.trim()) ||
            undefined;
          return {
            key: o.key,
            label: o.label,
            ...(targetEnding
              ? { ending: targetEnding, endingId: targetEnding.id }
              : targetId
                ? { to: targetId }
                : {}),
            ...(effectiveStateChange ? { stateChange: effectiveStateChange } : {}),
            ...(requireStateTag ? { requireStateTag } : {}),
            ...(o.feedback ? { feedback: o.feedback } : {}),
          };
        });

        const hydratedConfig = inter.config
          ? {
              ...inter.config,
              targets: Array.isArray(inter.config.targets)
                ? inter.config.targets.map((t: any) => ({
                    ...t,
                    imageUrl: t.imageUrl || itemImgByName.get(String(t.name || '').trim()),
                  }))
                : undefined,
              decoys: Array.isArray(inter.config.decoys)
                ? inter.config.decoys.map((d: any) => ({
                    ...d,
                    imageUrl: d.imageUrl || itemImgByName.get(String(d.name || '').trim()),
                  }))
                : undefined,
            }
          : undefined;

        attachedInteraction = {
          id: inter.id,
          kind: inter.kind,
          isBranching: inter.isBranching,
          prompt: inter.prompt,
          timeoutSec: inter.timeoutSec ?? null,
          ...(inter.idleLoopPrompt ? { idleLoopPrompt: inter.idleLoopPrompt } : {}),
          ...(hydratedConfig ? { config: hydratedConfig } : {}),
          outcomes: mappedOutcomes,
        };
      } else if (endingMap.has(clipOutEdge.to)) {
        attachedEnding = endingMap.get(clipOutEdge.to);
      } else {
        nextClipId = clipOutEdge.to;
      }
    }

    return {
      id: clipId,
      title: c.title || provided?.title || clipId,
      text: storySection?.narrativeText || provided?.text || c.narrativeText || c.title || '',
      background: rendered.background || provided?.background || '',
      ...(rendered.videoUrl || provided?.videoUrl
        ? { videoUrl: rendered.videoUrl || provided?.videoUrl }
        : {}),
      ...(attachedInteraction ? { interaction: attachedInteraction } : {}),
      ...(nextClipId ? { next: nextClipId } : {}),
      ...(attachedEnding ? { ending: attachedEnding } : {}),
    };
  });

  return {
    projectId: input.projectId,
    title,
    subtitle,
    logline,
    startClipId,
    uiTheme,
    stateSchema: buildStateSchema(prdAny, initialState),
    initialState,
    clips,
    endings,
    wiring,
  };
}

export async function executeCompileStoryOnly(input: {
  projectId: string;
  title?: string;
}) {
  const store = ProjectStore.getInstance();
  const projectDir = store.getProjectDir(input.projectId);
  const gameAssemblyDir = path.resolve(projectDir, 'game-assembly');
  const bundle = compileStoryBundle({ projectId: input.projectId, title: input.title }, store);

  fs.mkdirSync(gameAssemblyDir, { recursive: true });
  const writtenFiles: string[] = [];

  for (const file of RUNTIME_FILES) {
    const rel = file.path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
    const target = path.resolve(gameAssemblyDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content, 'utf-8');
    writtenFiles.push(`game-assembly/${rel}`);
  }

  const storyPath = path.resolve(gameAssemblyDir, 'story.json');
  fs.writeFileSync(storyPath, JSON.stringify(bundle, null, 2), 'utf-8');
  writtenFiles.push('game-assembly/story.json');

  const indexHtmlPath = path.resolve(gameAssemblyDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    fs.writeFileSync(indexHtmlPath, generateIndexHtml(bundle.title), 'utf-8');
    writtenFiles.push('game-assembly/index.html');
  }

  return {
    projectId: input.projectId,
    generatedFiles: writtenFiles,
    rounds: 1,
    indexPath: path.relative(projectDir, indexHtmlPath).split(path.sep).join('/'),
    success: true,
  };
}
