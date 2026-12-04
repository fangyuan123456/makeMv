/**
 * tools/film-production/shot-motion-prompt-tool/index.ts
 * 单镜视频时序动态推演与微调工具 (Shot Motion Prompt Tool SSOT)
 */

import { BaseTaskTool } from '../../../base/task-tool.js';
import {
  createShotMotionPromptWorkflow,
} from './workflow.js';
import {
  createShotMotionPromptModifierWorkflow,
} from './modifier/workflow.js';
import {
  ShotMotionPromptInputSchema,
  ShotMotionPromptOutputSchema,
  type ShotMotionPromptInput,
  type ShotMotionPromptOutput,
} from './steps/01-motion-prompt/index.js';
import { type ShotMotionPromptModifierInput } from './modifier/index.js';

export * from './steps/01-motion-prompt/index.js';
export * from './modifier/index.js';
export * from './workflow.js';

export class ShotMotionPromptTool extends BaseTaskTool<
  ShotMotionPromptInput | ShotMotionPromptModifierInput,
  ShotMotionPromptOutput
> {
  public readonly toolName = 'film.shot_motion_prompt';
  public readonly description = '单镜多机位视频时序动态与运镜推演工具（Ref2V）。默认按分幕剧情、场景空间布局、前序落幅与出场资产从零推演完整段落多机位动态提示词（可附带 instruction 指导）；仅当显式传入 mode: "modify" 或 customVideoPrompt 时在既有提示词上局部微调。';
  public readonly inputSchema = ShotMotionPromptInputSchema;
  public readonly outputSchema = ShotMotionPromptOutputSchema;

  /** 镜头级并发隔离锁 */
  public override resolveConcurrencyKey(projectIdOrParams: any, maybeInput?: Record<string, any>): string | null {
    const projectId = typeof projectIdOrParams === 'string' ? projectIdOrParams : projectIdOrParams?.projectId;
    const input = typeof projectIdOrParams === 'object' ? projectIdOrParams : maybeInput;
    const clipId = input?.clipId;
    const shotId = input?.shotId;
    if (!projectId || !clipId || !shotId) return null;
    return `${projectId}:${clipId}:${shotId}`;
  }

  /**
   * 双轨正交解耦路由分发：
   * 1. 仅当显式传入 mode === 'modify' 或 customVideoPrompt 时，派发至既有提示词微调手术轨；
   * 2. 默认（含带 instruction 的重新生成/重推）均走从 0 到 1 的完整推演流水线，避免沿用旧提示词里的错误方位或结构。
   */
  protected buildWorkflow(input?: any) {
    if (
      input?.mode === 'modify' ||
      (input?.customVideoPrompt && input.customVideoPrompt.trim())
    ) {
      return createShotMotionPromptModifierWorkflow();
    }
    return createShotMotionPromptWorkflow();
  }
}

/** 单例导出 */
export const shotMotionPromptTool = new ShotMotionPromptTool();
