/**
 * tools/planner/screenplay-tool/steps/01-premise/schema.ts
 * 步骤一：设定与故事大纲专属契约 (Premise Step Contract)
 */

import { z } from 'zod';
import {
  InteractionConfigSchema,
  InteractionKindSchema,
} from '../../../../../project-store/contracts/planner/index.js';

const ScreenplayInputShape = z.object({
  userPrompt: z.string().optional().describe('创作者输入的创意灵感、故事设定或剧本构想'),
  instruction: z.string().optional().describe('创作者提出的局部精修微调指令 (当此项存在时，工具自动走局部文本 Patch 手术流)'),
  targetAct: z.number().int().min(1).max(6).optional().describe('(可选) 明确指定局部微调的幕次序号'),
  genre: z.string().optional().describe('故事题材类型 (如科幻、悬疑探案、中式微恐、权谋古风等)'),
  tone: z.string().optional().describe('视听基调偏好 (如暗黑压抑、快节奏硬核、冷峻电影质感等)'),
  expectedActs: z.number().int().min(2).max(6).default(3).optional().describe('期望故事分幕数量 (默认 3 幕)'),
});

export const ScreenplayInputSchema = ScreenplayInputShape.superRefine((input, ctx) => {
  // 初次生成必须有创作者构想；局部 Patch 通过 instruction 复用已落盘剧本上下文。
  if (!input.instruction?.trim() && !input.userPrompt?.trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['userPrompt'],
      message: '初次生成剧本必须提供创作者创意构想(userPrompt)，局部修改请使用 instruction',
    });
  }
});

export type ScreenplayInput = z.infer<typeof ScreenplayInputSchema>;

export const ScreenplayCharacterSchema = z.object({
  name: z.string().describe('角色姓名'),
  role: z.string().describe('角色身份/定位 (如主角、神秘线人、反派幕后黑手)'),
  motivation: z.string().describe('核心心理动机与戏剧目标'),
  appearance: z.string().describe('外貌衣着特征与标志性视听符号'),
});

export type ScreenplayCharacter = z.infer<typeof ScreenplayCharacterSchema>;

export const PremiseInteractionOutcomeSchema = z.object({
  key: z.string().describe('结果键名：如 A / B / FOUND / SUCCESS / FAIL / TIMEOUT'),
  label: z.string().describe('展示给玩家的选项文案或结果摘要'),
  targetType: z.enum(['CONTINUE_MAINLINE', 'ENDING']).describe('走向类型：CONTINUE_MAINLINE（推进主线）或 ENDING（走向专有终局）'),
  approachAndCost: z.string().describe('该结果采取的物理动作、去向与代价（若为 CONTINUE_MAINLINE，须与下一幕开篇场景一致）'),
  stateTag: z.string().optional().describe('完成后写入全局状态的标签（如 +ledger / +allyTrust），供后续剧情或终幕延迟结局解锁判断'),
  requireStateTag: z.string().optional().describe('可选前置状态解锁条件（如 +ledger）：仅当玩家在前序幕拿到该状态/物证时方可解锁此高阶选项或真结局'),
  feedback: z.string().optional().describe('完成后的即时反馈文案'),
  endingTitle: z.string().optional().describe('若走向 ENDING，注明确切的终局标题'),
  endingType: z.enum(['TE', 'HE', 'BE', 'NE', 'SE']).optional().describe('若走向 ENDING，注明确切的终局类型'),
});

export type PremiseInteractionOutcome = z.infer<typeof PremiseInteractionOutcomeSchema>;

export const PremiseInteractionSchema = z
  .object({
    pointIndex: z.number().int().min(1).describe('全剧互动节点顺序编号（从 1 开始）'),
    actNumber: z.number().int().describe('所属幕次序号'),
    isBranching: z.boolean().describe('true=命运分支节点（占用全剧 ≤2 个分支名额）；false=零分支单线沉浸互动（0 额外视频成本，完成后统一推进下一幕）'),
    kind: InteractionKindSchema.describe('互动玩法类型：CHOICE / TIMED_CHOICE / SEARCH / HOLD / QTE_TAP / TIMING / CLICK / ACTION_ZONE'),
    prompt: z.string().describe('呈现给玩家的行动指令或抉择提示'),
    timeoutSec: z.number().int().min(3).max(20).nullable().optional().describe('限时秒数（TIMED_CHOICE / 限时 SEARCH / QTE 等按需填写，普通单线可留空）'),
    sceneContext: z.string().describe('互动触发瞬间的物理站位与当下危机（即本幕正文悬念定格点）'),
    idleLoopPrompt: z.string().min(6).describe('必填：抉择/互动等待期的 3~5 秒纯视觉待机微循环画面描述（仅写镜头可见的物理循环微动，如火苗摇曳、水滴坠落、指尖轻颤、衣角微摆、NPC 冷眼逼视；严禁出现“声音/响/呼吸声/发烫”等纯听觉或触觉词）'),
    config: InteractionConfigSchema.optional().describe('按玩法类型配置的结构化参数（如 SEARCH 的 targets/decoys、HOLD 的 holdDurationMs 等）'),
    outcomes: z.array(PremiseInteractionOutcomeSchema).min(1).describe('结果列表：非末幕单线互动（isBranching=false）写 1~2 个 CONTINUE_MAINLINE 结果（如 SUCCESS/FOUND 写入 +flag，TIMEOUT 错失标签但同样推进下一幕，严禁含 ENDING）；非末幕命运分支（isBranching=true）恰好 1 个 CONTINUE_MAINLINE、其余全部 ENDING；最后一幕（actNumber 等于总幕数）必须设为 isBranching=true 且所有结果（含主选项与 TIMEOUT）100% 走向 ENDING（严禁 CONTINUE_MAINLINE），并填写 endingTitle 与 endingType'),
  })
  .refine(
    (item) =>
      !item.isBranching ||
      item.outcomes.filter((o) => o.targetType === 'CONTINUE_MAINLINE').length <= 1,
    '命运分支节点 (isBranching=true) 至多允许 1 个 CONTINUE_MAINLINE 结果，禁止双线硬合流进同一后续幕'
  );

export type PremiseInteraction = z.infer<typeof PremiseInteractionSchema>;

export const ScreenplayActOutlineSchema = z.object({
  actNumber: z.number().int().describe('幕次序号'),
  title: z.string().describe('本幕标题（如《警报初鸣》、《深渊抉择》）'),
  coreConflict: z.string().describe('本幕核心戏剧冲突矛盾'),
  plotSummary: z.string().describe('【分幕故事脉络】：从承接上一幕互动结果开始，只写到本幕 turningPoint（互动触发起幅点）为止（约 80-150 字），不提前演完互动之后的结果'),
  scenes: z.array(z.string()).describe('本幕核心母场景名称列表（每幕聚焦 1 个核心母场景；若上一幕 CONTINUE_MAINLINE 选项转移了地点，则 scenes[0] 必须与该选项去向一致）'),
  turningPoint: z.string().describe('本幕重大戏剧转折（推动走向互动起幅或引爆下一阶段危机的主导事件）'),
  suspense: z.string().describe('本幕结尾留下的核心悬念或未解谜团'),
});

export type ScreenplayActOutline = z.infer<typeof ScreenplayActOutlineSchema>;

export const StoryFlagDeclarationSchema = z.object({
  key: z
    .string()
    .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, '状态键必须为字母开头的英文驼峰或下划线标识')
    .describe('唯一英文状态键（如 riverWeed / allyTrust / hiddenLedger）'),
  label: z.string().min(1).max(16).describe('玩家 HUD 与锁定提示展示的简短中文名（如 湿水草 / 盟友信任）'),
  category: z
    .enum(['bonus_clue', 'ally_trust', 'secret_info'])
    .describe('暗线类型：bonus_clue(额外隐藏物证) / ally_trust(人物信任筹码) / secret_info(隐藏情报)；严禁把主线必持核心道具当作可错失 Flag'),
  obtainedInAct: z.number().int().min(1).describe('可错失获取该状态的前序幕次（必须小于 consumedInAct）'),
  consumedInAct: z.number().int().min(2).describe('通过 requireStateTag 引爆解锁高阶选项或真结局的幕次'),
  mainlineWithoutFlag: z
    .string()
    .min(6)
    .describe('防穿帮隔离声明：当玩家未拿到此状态进入后续幕时，主线正文与无锁选项如何不依赖该状态依然 100% 逻辑自洽'),
});

export type StoryFlagDeclaration = z.infer<typeof StoryFlagDeclarationSchema>;

export const PremiseOutputBaseSchema = z.object({
  title: z.string().describe('互动影游中文标题'),
  genre: z.string().describe('题材分类'),
  logline: z.string().describe('一句话核心故事梗概'),
  worldSetting: z.string().describe('世界观背景与既定历史真相（不可改变的客观事实，如灾难发生的原因、空间站物理法则、阵营敌友关系等）'),
  characters: z.array(ScreenplayCharacterSchema).describe('核心角色设定列表'),
  storyFlags: z
    .array(StoryFlagDeclarationSchema)
    .max(3)
    .default([])
    .describe('全剧跨幕暗线状态变量全局声明表（先声明后引用，0 废标签、0 假解锁、0 主线穿帮；推荐 3 幕及以上故事声明 1~2 项）'),
  actOutlines: z.array(ScreenplayActOutlineSchema).describe('结构严密、情节详实的分幕大纲清单'),
  interactions: z
    .array(PremiseInteractionSchema)
    .describe('全剧幕末互动节点清单（每幕最多 1 个节点、actNumber 不可重复；其中 isBranching=true 全剧严格 ≤ 2 个；最后一幕的唯一互动节点必须 isBranching=true 且所有 outcomes 全部为 ENDING，严禁 CONTINUE_MAINLINE）'),
});

export const PremiseOutputSchema = PremiseOutputBaseSchema.superRefine((data, ctx) => {
  const branchingCount = data.interactions.filter((item) => item.isBranching).length;
  if (branchingCount > 2) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['interactions'],
      message: `命运分支节点 (isBranching=true) 全剧最多 2 个，当前为 ${branchingCount} 个`,
    });
  }

  const seenActs = new Set<number>();
  for (let i = 0; i < data.interactions.length; i++) {
    const inter = data.interactions[i];
    if (seenActs.has(inter.actNumber)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['interactions', i, 'actNumber'],
        message: `第 ${inter.actNumber} 幕重复挂了多个互动节点（每幕最多 1 个幕末互动节点）；若需在该幕消费多个 storyFlags，请合并到该幕唯一互动节点的多个不同结局/选项中，不要拆成两个节点`,
      });
    } else {
      seenActs.add(inter.actNumber);
    }
  }

  const maxActNumber = data.actOutlines.reduce(
    (max, act) => Math.max(max, act.actNumber || 0),
    0
  );
  if (maxActNumber > 0) {
    for (let i = 0; i < data.interactions.length; i++) {
      const inter = data.interactions[i];
      const continueCount = inter.outcomes.filter(
        (o) => o.targetType === 'CONTINUE_MAINLINE'
      ).length;

      if (inter.actNumber < maxActNumber) {
        if (inter.isBranching && continueCount !== 1) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['interactions', i, 'outcomes'],
            message: `第 ${inter.actNumber} 幕命运分支节点 (isBranching=true) 必须恰好有 1 个 CONTINUE_MAINLINE 结果推进下一幕（当前为 ${continueCount} 个），其余结果必须走向独立 ENDING`,
          });
        } else if (!inter.isBranching && (continueCount < 1 || continueCount > 2)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['interactions', i, 'outcomes'],
            message: `第 ${inter.actNumber} 幕单线沉浸互动 (isBranching=false) 必须包含 1~2 个 CONTINUE_MAINLINE 结果推进下一幕（如成功获标签 / 失手错失标签，当前为 ${continueCount} 个）`,
          });
        } else if (!inter.isBranching && inter.outcomes.some((o) => o.targetType === 'ENDING')) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['interactions', i, 'outcomes'],
            message: `第 ${inter.actNumber} 幕单线沉浸互动 (isBranching=false) 不允许包含 ENDING 结果；如需触发独立终局请设为 isBranching=true`,
          });
        }
      }

      if (inter.actNumber >= maxActNumber) {
        if (!inter.isBranching) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['interactions', i, 'isBranching'],
            message: `第 ${inter.actNumber} 幕已是最后一幕，后面没有下一幕，其互动节点必须设为 isBranching=true 且全部结果走向 ENDING`,
          });
        }
        if (continueCount > 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['interactions', i, 'outcomes'],
            message: `第 ${inter.actNumber} 幕已是最后一幕，其互动节点不允许出现 CONTINUE_MAINLINE（当前为 ${continueCount} 个），所有结果（含主选项与 TIMEOUT）必须全部改为 ENDING 并填写 endingTitle 与 endingType`,
          });
        }
      }
    }
  }

  // 校验 storyFlags 全局变量表与各幕写入/消费 1:1 闭环：0 废标签、0 假解锁、0 未声明死锁
  const extractTagKeys = (expr?: string): string[] => {
    if (!expr?.trim()) return [];
    return expr
      .split(/[+,，&\s]+/)
      .map((t) => t.trim().replace(/^[+!-]/, ''))
      .filter(Boolean);
  };

  const declaredFlags = new Map<string, StoryFlagDeclaration>();
  for (let fIdx = 0; fIdx < (data.storyFlags || []).length; fIdx++) {
    const flag = data.storyFlags[fIdx];
    if (declaredFlags.has(flag.key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['storyFlags', fIdx, 'key'],
        message: `storyFlags 中存在重复状态键 "${flag.key}"`,
      });
    }
    if (flag.obtainedInAct >= flag.consumedInAct) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['storyFlags', fIdx, 'consumedInAct'],
        message: `storyFlags["${flag.key}"] 的获取幕次 (${flag.obtainedInAct}) 必须早于消费幕次 (${flag.consumedInAct})`,
      });
    }
    declaredFlags.set(flag.key, flag);
  }

  const writtenByAct = new Map<number, Set<string>>();
  const consumedByAct = new Map<number, Set<string>>();
  for (let i = 0; i < data.interactions.length; i++) {
    const inter = data.interactions[i];
    const wBucket = writtenByAct.get(inter.actNumber) || new Set<string>();
    const cBucket = consumedByAct.get(inter.actNumber) || new Set<string>();
    for (const o of inter.outcomes || []) {
      for (const k of extractTagKeys(o.stateTag)) wBucket.add(k);
      for (const k of extractTagKeys(o.requireStateTag)) cBucket.add(k);
    }
    for (const t of inter.config?.targets || []) {
      for (const k of extractTagKeys(t.stateTag)) wBucket.add(k);
    }
    writtenByAct.set(inter.actNumber, wBucket);
    consumedByAct.set(inter.actNumber, cBucket);
  }

  // 1) 每个声明的 storyFlag 必须真实写入、可错失、且在目标幕被 requireStateTag 消费
  for (let fIdx = 0; fIdx < (data.storyFlags || []).length; fIdx++) {
    const flag = data.storyFlags[fIdx];
    const obtainInter = data.interactions.find((it) => it.actNumber === flag.obtainedInAct);
    const writtenInObtain = writtenByAct.get(flag.obtainedInAct)?.has(flag.key) ?? false;
    if (!obtainInter || !writtenInObtain) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['storyFlags', fIdx, 'obtainedInAct'],
        message: `storyFlags["${flag.key}"] 声明在第 ${flag.obtainedInAct} 幕获取，但该幕互动未写入 +${flag.key}`,
      });
    } else {
      const mainlineOutcomes = obtainInter.outcomes.filter((o) => o.targetType === 'CONTINUE_MAINLINE');
      const hasPathWithoutFlag = mainlineOutcomes.some((o) => !extractTagKeys(o.stateTag).includes(flag.key));
      if (!hasPathWithoutFlag) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['storyFlags', fIdx, 'obtainedInAct'],
          message: `storyFlags["${flag.key}"] 在第 ${flag.obtainedInAct} 幕的所有主线出口都会写入该标签（100% 必拿假锁），必须提供一条不写入该标签也能推进主线的出口（如 TIMEOUT）`,
        });
      }
    }

    const consumedInTarget = consumedByAct.get(flag.consumedInAct)?.has(flag.key) ?? false;
    if (!consumedInTarget) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['storyFlags', fIdx, 'consumedInAct'],
        message: `storyFlags["${flag.key}"] 声明在第 ${flag.consumedInAct} 幕引爆，但该幕互动没有任何选项通过 requireStateTag 引用它（禁止废标签）`,
      });
    }
  }

  // 2) 所有 requireStateTag 必须已在 storyFlags 声明，且在前序幕真实写入
  for (let i = 0; i < data.interactions.length; i++) {
    const inter = data.interactions[i];
    const earlierTags = new Set<string>();
    for (const [actNum, tags] of writtenByAct.entries()) {
      if (actNum < inter.actNumber) {
        for (const k of tags) earlierTags.add(k);
      }
    }
    for (let j = 0; j < inter.outcomes.length; j++) {
      const reqExpr = inter.outcomes[j].requireStateTag;
      if (!reqExpr?.trim()) continue;
      for (const key of extractTagKeys(reqExpr)) {
        if (!declaredFlags.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['interactions', i, 'outcomes', j, 'requireStateTag'],
            message: `第 ${inter.actNumber} 幕选项 [${inter.outcomes[j].key}] 引用的 requireStateTag="${reqExpr}" 未在顶层 storyFlags 中声明，请先在 storyFlags 中声明其中文名与防穿帮隔离方案`,
          });
        } else if (!earlierTags.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['interactions', i, 'outcomes', j, 'requireStateTag'],
            message: `第 ${inter.actNumber} 幕选项 [${inter.outcomes[j].key}] 声明的前置状态 requireStateTag="${reqExpr}" 在前序幕从未写入，请先在前序幕写入 +${key}`,
          });
        }
      }
    }
  }
});

export type PremiseOutput = z.infer<typeof PremiseOutputSchema>;

export const PremiseStepInputSchema = ScreenplayInputShape.extend({
  _context: z.any().optional(),
}).superRefine((input, ctx) => {
  if (!input.instruction?.trim() && !input.userPrompt?.trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['userPrompt'],
      message: '初次生成剧本必须提供创作者创意构想(userPrompt)，局部修改请使用 instruction',
    });
  }
});

export type PremiseStepInput = z.infer<typeof PremiseStepInputSchema>;
