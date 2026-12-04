/**
 * tools/film-production/shot-frame-prompt-tool/index.ts
 * 单镜首帧静态构图提示词推演工具 (Shot Frame Prompt Tool SSOT)
 */

import { Agent } from '@mastra/core/agent';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { BaseTaskTool } from '../../../base/task-tool.js';
import { LLMProvider } from '../../../../llm/index.js';
import { ProjectStore } from '../../../../project-store/ProjectStore.js';
import { generateStructured } from '../../../../utils/llm-diagnostics.js';
import { normalizeAtMentionsToBraces } from '../../../../utils/entity-mention.js';

export const ShotFramePromptInputSchema = z.object({
  projectId: z.string().describe('项目唯一标识'),
  clipId: z.string().describe('分幕唯一标识，格式如 c1'),
  shotId: z.string().describe('镜头唯一标识，格式如 c1-01'),
  guideKey: z.string().optional().describe('可选引导帧槽位编号（如 1, 2, 3...，默认 1）'),
  instruction: z.string().optional().describe('创作者对首帧构图/景别/角度的微调诉求'),
});

export type ShotFramePromptInput = z.infer<typeof ShotFramePromptInputSchema>;

export const ShotFramePromptOutputSchema = z.object({
  projectId: z.string(),
  clipId: z.string(),
  shotId: z.string(),
  guideKey: z.string().optional(),
  firstFramePrompt: z.string(),
});

export type ShotFramePromptOutput = z.infer<typeof ShotFramePromptOutputSchema>;

const FramePromptGenSchema = z.object({
  firstFramePrompt: z
    .string()
    .describe('电影实拍首帧静态构图提示词（80~180字，出镜角色/场景用 `{实体名}` 标注，只写第0秒瞬间的景别、机位构图、光影与人物姿态）'),
});

function buildFramePromptSystemPrompt(): string {
  return `你是一名电影摄影指导，负责编写适配多图参考生图（character_ref2i）的单镜静态构图提示词。
请严格对齐以下三段式写法与三大机位范式（纯通用电影语言，不写跨秒连续动作、运镜词或声音描写，资产名必须用英文花括号 {} 包裹）：

一、固定起手式（必须严格遵守）：
“电影实拍剧照，{全剧画风质感}。以 {角色名} 为唯一人物基准（脸型、五官、发型、服装及左/右手随身特征保持一致），以 {场景名} 为空间陈设、材质与光影影调基准。”

二、按机位类型套用对应空间构图范式：
1. 【近景 / 特写虚化】：写清“人物正面/半侧面肩部以上近景 + 瞬间神态；背景为极度浅景深虚化的大光圈散景，隐约可见{虚化背景轮廓}，明确声明不拍出主空间大件地标；主光源自前下方/侧方勾勒面部轮廓”。
2. 【90°正侧面同框】：写清“严格90度正侧面水平构图：画面左/右侧为 {角色名} 正侧面轮廓，面朝画右/画左；画面另一侧为目标地标正侧面，且地标表面所有立面摆件/画框均正侧面立于表面、朝向人物（绝不把正面画框贴在后墙上，否则透视会撕裂）；中间地面道具明确写‘贴地居中夹在人物与目标地标之间’；背景为老墙与该场景原有的侧面陈设”。
3. 【左/右后侧45°或斜后方过肩】：写清“机位位于人物左/右后侧45度中景：画面左/右下方为侧背对镜头的人物（背影与侧脸轮廓），明确写出人物手部向目标递出/交互的瞬间；前方中央为目标地标与环境陈设，主光源在背景墙投出人影”。

三、单瞬间静态定格：
只写该瞬间的静态姿态、视线与手部握持细节（手拿道具写清手臂伸向与手指捏持状态），严禁写“画外XXX”等否定地标名词。`;
}

const shotFramePromptStep = createStep({
  id: 'shot-frame-prompt-step',
  description: '基于镜头事件、空间站位与机位设计推演首帧静态构图提示词',
  inputSchema: ShotFramePromptInputSchema,
  outputSchema: ShotFramePromptOutputSchema,
  execute: async (context: any) => {
    const ctx = (context as any) || {};
    const input = (ctx.inputData || ctx || {}) as ShotFramePromptInput;
    const store = ProjectStore.getInstance();
    const abortSignal = (input as any)?.abortSignal || (input as any)?._context?.abortSignal;

    const filmSpec = store.getArtifact<any>(input.projectId, 'film_spec') || { clips: [] };
    const currentClip = (filmSpec.clips || []).find((c: any) => c.clipId === input.clipId);
    if (!currentClip) {
      throw new Error(`[ShotFramePromptTool] 未在项目 [${input.projectId}] 中找到分幕 [${input.clipId}]`);
    }
    const targetShot = (currentClip.shots || []).find((s: any) => s.shotId === input.shotId);
    if (!targetShot) {
      throw new Error(`[ShotFramePromptTool] 未在分幕 [${input.clipId}] 中找到镜头 [${input.shotId}]`);
    }

    const lookdevEntities = store.getArtifact<any>(input.projectId, 'lookdev_entities') || {};
    const allChars = Array.isArray(lookdevEntities.characters) ? lookdevEntities.characters : [];
    const shotCharIds: string[] = Array.isArray(targetShot.characters) ? targetShot.characters : [];
    const chars = shotCharIds.length > 0
      ? allChars.filter((c: any) => shotCharIds.includes(c.id || c.characterId || c.name))
      : allChars;

    const locName = String(targetShot.location || currentClip.location || '').trim();
    const artStyle = String(lookdevEntities.artStyle || '').trim();
    const envLock = currentClip.shootingScript?.environmentLock;
    const lightingHint = envLock?.lightingDirective?.instruction || envLock?.lightingDirective || '';

    const guideKey = String(input.guideKey || '1').trim() || '1';
    const isTail = guideKey.startsWith('tail_');
    const rawNum = isTail ? guideKey.slice(5) : guideKey;
    const guideIndex = Math.max(1, parseInt(rawNum, 10) || 1);
    const fullVideoPrompt = String(targetShot.videoPrompt || '');
    const spatialStagingMatch = fullVideoPrompt.match(/空间站位[：:]\s*([^\n]+)/);
    const spatialStaging = spatialStagingMatch ? spatialStagingMatch[1].trim() : '';

    const shotSegments = fullVideoPrompt
      .split(/(?=镜头\d+[：:])/)
      .filter((seg) => /^镜头\d+[：:]/.test(seg.trim()));
    const focusedSegment = shotSegments[guideIndex - 1] || fullVideoPrompt;
    const cameraBeats = focusedSegment
      .split(/(?=\[机位[^\]]*\])/)
      .filter((b) => /^\[机位/.test(b.trim()));
    const focusedBeat =
      cameraBeats.length > 0
        ? (isTail ? cameraBeats[cameraBeats.length - 1] : cameraBeats[0]).trim()
        : focusedSegment;

    const frameRoleText = isTail
      ? `第 ${guideIndex} 处尾帧引导（槽位 @尾帧图${guideIndex}）推演收尾定格静态构图提示词（只写该机位结束瞬间的静态姿态、落点、景别、机位与光影，不写连续动作过程）`
      : `第 ${guideIndex} 处引导帧（槽位 @首帧图${guideIndex}）推演起幅静态构图提示词（只写首机位起幅第0秒的静态画面）`;

    const charSummaries =
      chars
        .map((c: any) => {
          const desc = String(c.appearanceSummary || c.identity || '').trim();
          return desc ? `{${c.name}}（外观基准：${desc.slice(0, 120)}）` : `{${c.name}}`;
        })
        .join('；') || '按剧情角色';

    const promptText = `请为片段【${targetShot.shotId}${targetShot.title ? ` · ${targetShot.title}` : ''}】的${frameRoleText}：
- 所属场景：${locName ? `{${locName}}` : '沿用主场景'}
${artStyle ? `- 全剧画风质感：${artStyle}\n` : ''}${lightingHint ? `- 光影基调：${lightingHint}\n` : ''}${spatialStaging ? `- 空间站位铁律（人物朝向与地标相对方位必须严格遵守）：${spatialStaging}\n` : ''}- 镜头核心事件：${targetShot.sceneSubject || targetShot.description || '自然起幅'}
${focusedBeat ? `- 对应视频机位参考（严格只提取本机位的景别、机位角度与${isTail ? '收尾定格' : '起幅'}瞬间，忽略声音描写与跨机位未来动作）：\n${focusedBeat}\n` : ''}- 出场角色名单与外观锚点：${charSummaries}
${input.instruction ? `- 创作者微调诉求：${input.instruction}\n` : ''}
严格输出符合 FramePromptGenSchema 的 JSON。`;

    const agent = new Agent({
      id: 'shot-frame-prompt-director',
      name: 'shot-frame-prompt-director',
      instructions: buildFramePromptSystemPrompt(),
      model: LLMProvider.getModel(),
    });

    const generated = (await generateStructured({
      agent,
      schema: FramePromptGenSchema,
      prompt: promptText,
      stage: 'film-tool',
      step: 'shot-frame-prompt-generate',
      label: `${isTail ? '尾帧' : '首帧'}构图推演·${input.shotId}`,
      abortSignal,
    })) as { firstFramePrompt?: string };

    const firstFramePrompt = normalizeAtMentionsToBraces(
      String(generated?.firstFramePrompt || '').trim(),
      lookdevEntities
    );
    if (!firstFramePrompt) {
      throw new Error(`[ShotFramePromptTool] 模型未生成有效的首帧提示词`);
    }

    targetShot.guideFrames = targetShot.guideFrames || {};
    targetShot.guideFrames[guideKey] = {
      ...(targetShot.guideFrames[guideKey] || {}),
      prompt: firstFramePrompt,
    };
    if (guideKey === '1') {
      targetShot.firstFramePrompt = firstFramePrompt;
    }
    store.setArtifact(input.projectId, 'film_spec', filmSpec);

    return {
      projectId: input.projectId,
      clipId: input.clipId,
      shotId: input.shotId,
      guideKey,
      firstFramePrompt,
    };
  },
});

export class ShotFramePromptTool extends BaseTaskTool<ShotFramePromptInput, ShotFramePromptOutput> {
  public readonly toolName = 'film.shot_frame_prompt';
  public readonly description = '单镜首帧静态构图提示词推演工具，为 AddGuide 首帧驱动模式生成适配多图参考生图（character_ref2i）的第0帧提示词。';
  public readonly inputSchema = ShotFramePromptInputSchema;
  public readonly outputSchema = ShotFramePromptOutputSchema;

  public override resolveConcurrencyKey(projectIdOrParams: any, maybeInput?: Record<string, any>): string | null {
    const projectId = typeof projectIdOrParams === 'string' ? projectIdOrParams : projectIdOrParams?.projectId;
    const input = typeof projectIdOrParams === 'object' ? projectIdOrParams : maybeInput;
    if (!projectId || !input?.clipId || !input?.shotId) return null;
    return `${projectId}:frame_prompt:${input.clipId}:${input.shotId}`;
  }

  protected buildWorkflow() {
    return createWorkflow({
      id: 'shot-frame-prompt-workflow',
      inputSchema: ShotFramePromptInputSchema,
      outputSchema: ShotFramePromptOutputSchema,
    })
      .then(shotFramePromptStep)
      .commit();
  }
}

export const shotFramePromptTool = new ShotFramePromptTool();
