import { z } from 'zod';
import { screenplayTool } from '../../tools/planner/index.js';
import type { SubmittableToolSpec } from '../types.js';

export function plannerCapabilities(): SubmittableToolSpec[] {
  return [
    {
      toolName: screenplayTool.toolName,
      title: '推演互动全景剧本',
      stageName: '全景剧本推演',
      description: screenplayTool.description,
      schema: screenplayTool.inputSchema || z.any(),
      targetKind: 'global',
    },
  ];
}

import { ProjectStore } from '../../project-store/ProjectStore.js';
import { resolveProjectStorySource } from '../../project-store/story-source.js';

function buildTopologySummary(storySource: any): string {
  if (!storySource || !(storySource.clips?.length > 0)) {
    return '';
  }
  const clips: any[] = storySource.clips || [];
  const interactions: any[] = storySource.interactions || [];
  const endings: any[] = storySource.endings || [];

  const lines: string[] = [];
  const titlePart = storySource.title || storySource.gameTitle ? `《${storySource.title || storySource.gameTitle}》` : '';
  const genrePart = storySource.genre ? `（${storySource.genre}）` : '';
  lines.push(
    `已收敛结构化分幕与因果拓扑${titlePart}${genrePart}：共 ${clips.length} 个分幕、${interactions.length} 个互动节点、${endings.length} 个结局。`
  );

  if (clips.length > 0) {
    const clipList = clips
      .slice(0, 12)
      .map((c: any) => `${c.id}(${c.title || c.id})`)
      .join('、');
    lines.push(`- 分幕列表：${clipList}${clips.length > 12 ? ` 等 ${clips.length} 项` : ''}`);
  }

  if (endings.length > 0) {
    const endingList = endings
      .slice(0, 6)
      .map((e: any) => `[${e.endingType || 'BE'}] ${e.title || e.id}`)
      .join('；');
    lines.push(`- 分支结局：${endingList}`);
  }

  return lines.join('\n');
}

export function renderPlannerStatusLine(projectId: string): string {
  const store = ProjectStore.getInstance();
  const screenplay = store.getArtifact<string>(projectId, 'screenplay');
  const storySource = resolveProjectStorySource(projectId);
  const hasScreenplay = Boolean((screenplay && screenplay.trim().length > 100) || (storySource?.clips?.length > 0));
  const topologySummary = buildTopologySummary(storySource);
  return `- 阶段 1 · 剧本与拓扑：${hasScreenplay ? '已落盘' : '待生成'}${
    topologySummary ? `（${topologySummary.replace(/\s+/g, ' ').slice(0, 120)}）` : ''
  }`;
}
