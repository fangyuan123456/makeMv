import { z } from 'zod';
import { gameAssemblyTool, gameCompileStoryTool, gamePrdTool } from '../../tools/game-assembly/index.js';
import { taskDispatcher, taskStore } from '../../task-engine/index.js';
import { buildPlanStepDescriptor } from '../session-store.js';
import type { PlanStepRecord, SubmittableToolSpec } from '../types.js';

export function gameAssemblyCapabilities(): SubmittableToolSpec[] {
  return [
    {
      toolName: gamePrdTool.toolName,
      title: '生成游戏产品 PRD 规格',
      stageName: '游戏 PRD 规格生成',
      description: gamePrdTool.description,
      schema: gamePrdTool.inputSchema || z.any(),
      targetKind: 'global',
    },
    {
      toolName: gameAssemblyTool.toolName,
      title: '总装或修改互动影游工程',
      stageName: '游戏总装与调优',
      description: gameAssemblyTool.description,
      schema: gameAssemblyTool.inputSchema || z.any(),
      targetKind: 'global',
    },
    {
      toolName: gameCompileStoryTool.toolName,
      title: '同步剧本与媒体数据到游戏',
      stageName: '数据层同步',
      description: gameCompileStoryTool.description,
      schema: gameCompileStoryTool.inputSchema || z.any(),
      targetKind: 'global',
    },
  ];
}

/**
 * agents/game-assembly/context.ts
 * 游戏总装状态评估器
 */

import fs from 'node:fs';
import path from 'node:path';
import { ProjectStore } from '../../project-store/ProjectStore.js';
import { resolveProjectStorySource } from '../../project-store/story-source.js';

export type GameAssemblyPhase =
  | 'READY_FOR_PRD'
  | 'READY_TO_BUILD'
  | 'ASSEMBLED_READY_TO_MODIFY'
  | 'WAITING_FOR_PRD';

export interface GameAssemblyEvaluation {
  phase: GameAssemblyPhase;
  hasStorySource: boolean;
  hasPrd: boolean;
  hasIndexHtml: boolean;
  hasStoryJson: boolean;
  existingFiles: string[];
  clipCount: number;
}

export function evaluateGameAssemblyPhase(projectId: string): GameAssemblyEvaluation {
  const store = ProjectStore.getInstance();
  const storySource = resolveProjectStorySource(projectId) as any;
  const hasStorySource = Boolean(storySource && Array.isArray(storySource.clips) && storySource.clips.length > 0);
  const prd = store.getArtifact(projectId, 'prd') as any;
  const hasPrd = Boolean(prd && Array.isArray(prd.clips) && prd.clips.length > 0);

  const projectDir = store.getProjectDir(projectId);
  const gameDir = path.resolve(projectDir, 'game-assembly');
  const hasIndexHtml = fs.existsSync(path.join(gameDir, 'index.html'));
  const hasStoryJson = fs.existsSync(path.join(gameDir, 'story.json'));

  const existingFiles: string[] = [];
  if (fs.existsSync(gameDir)) {
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          existingFiles.push(path.relative(gameDir, full).replace(/\\/g, '/'));
        }
      }
    };
    walk(gameDir);
  }

  let phase: GameAssemblyPhase = 'WAITING_FOR_PRD';
  if (hasIndexHtml && hasStoryJson) {
    phase = 'ASSEMBLED_READY_TO_MODIFY';
  } else if (hasPrd) {
    phase = 'READY_TO_BUILD';
  } else if (hasStorySource) {
    phase = 'READY_FOR_PRD';
  }

  return {
    phase,
    hasStorySource,
    hasPrd,
    hasIndexHtml,
    hasStoryJson,
    existingFiles,
    clipCount: Array.isArray(prd?.clips)
      ? prd.clips.length
      : Array.isArray(storySource?.clips)
        ? storySource.clips.length
        : 0,
  };
}


export async function expandGameAssemblyPhaseSteps(params: {
  projectId: string;
  sessionId: string;
  messageId: string;
  parentTaskId?: string;
  /** 计划停在「PRD」时不派发总装 */
  stopAfter?: string;
}): Promise<PlanStepRecord[]> {
  const { projectId, sessionId, messageId, parentTaskId, stopAfter } = params;
  const prdTask = await taskDispatcher.dispatch({
    projectId,
    toolName: 'game.prd',
    parentTaskId,
    input: { projectId, __chatContext: { sessionId, messageId } },
    idempotencyKey: `chat:${sessionId}:${messageId}:master:prd`,
  });
  const prdLive = taskStore.getTask(prdTask.taskId) || prdTask;
  const prdDesc = buildPlanStepDescriptor('game.prd', {});

  const prdStep: PlanStepRecord = {
    stepIndex: 0,
    taskId: prdLive.taskId,
    tool: 'game.prd',
    title: '游戏产品 PRD 规格',
    status: prdLive.status,
    phaseId: prdDesc.phaseId,
    phaseTitle: prdDesc.phaseTitle,
    gate: prdDesc.gate,
    artifactRef: prdDesc.artifactRef,
  };
  if (stopAfter === 'game.prd') return [prdStep];

  const assemblyTask = await taskDispatcher.dispatch({
    projectId,
    toolName: 'game.assembly',
    parentTaskId,
    input: { projectId, __chatContext: { sessionId, messageId } },
    idempotencyKey: `chat:${sessionId}:${messageId}:master:assembly`,
    dependsOnTaskIds: [prdLive.taskId],
  });
  const assemblyLive = taskStore.getTask(assemblyTask.taskId) || assemblyTask;
  const assemblyDesc = buildPlanStepDescriptor('game.assembly', {});

  return [
    prdStep,
    {
      stepIndex: 0,
      taskId: assemblyLive.taskId,
      tool: 'game.assembly',
      title: '互动影游总装打包',
      status: assemblyLive.status,
      phaseId: assemblyDesc.phaseId,
      phaseTitle: assemblyDesc.phaseTitle,
      gate: assemblyDesc.gate,
      artifactRef: assemblyDesc.artifactRef,
    },
  ];
}


export function renderGameAssemblyStatusLine(projectId: string): string {
  const gameEval = evaluateGameAssemblyPhase(projectId);
  return `- 阶段 4 · 互动游戏总装：${gameEval.phase}`;
}

export function getGameAssemblyPostTaskPrompt(task: any, taskTitle: string): string | null {
  if (task?.toolName === 'game.compile_story' || task?.toolName === 'game.assembly') {
    return `【系统通知】工序「${taskTitle}」（${task.toolName}）已执行完毕并物理落盘。请以 action="chat_only" 出具简明收官总结。`;
  }
  return null;
}
