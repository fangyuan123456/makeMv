/**
 * tests/interactive-screenplay-flow.test.ts
 * 端到端验证互动影游闭环：
 * 1. 非末幕单线互动支持双主线 Flag 分歧（可错失/互斥状态），同时维持命运分支禁合流红线
 * 2. PRD 合成透传 idleLoopPrompt、requireStateTag 与 wiring.condition
 * 3. compileStoryBundle 修复数组 stateSchema 映射、透传新字段并回填 storyboards.mergedVideoUrl（含终局视频）
 * 4. StoryEngine 运行时真正执行 requireStateTag 加锁拦截与拿 Flag 后解锁通关
 * 5. shooting-script prompt 感知 isEnding（1~2 镜精炼终局）与 idleLoopPrompt（末镜待机落幅）
 */

import assert from 'node:assert';
import fs from 'node:fs';
import { ProjectStore } from '../src/project-store/ProjectStore.js';
import { PremiseOutputSchema } from '../src/tools/planner/screenplay-tool/steps/01-premise/schema.js';
import { buildFullScriptPrompt } from '../src/tools/planner/screenplay-tool/steps/02-screenplay/prompt.js';
import { extractScriptStep } from '../src/tools/game-assembly/prd-tool/steps/01-extract/index.js';
import { synthesizePrdStep } from '../src/tools/game-assembly/prd-tool/steps/02-synthesize/index.js';
import { compileStoryBundle } from '../src/tools/game-assembly/shared/story-compiler.js';
import { StoryEngine } from '../src/tools/game-assembly/assembly-tool/steps/02-codegen/runtime/engine.js';
import { RUNTIME_FILES } from '../src/tools/game-assembly/assembly-tool/steps/02-codegen/runtime-files.js';
import { buildShootingScriptPrompt } from '../src/tools/film-production/storyboard/shooting-script-tool/steps/01-shooting-script/prompt.js';
import { DirectorIntentResolver } from '../src/director/intent/intent.js';
import { taskStore } from '../src/task-engine/task-store.js';

async function runTests() {
  console.log('🎬 开始验证互动影游端到端闭环（真·Flag 分歧 + 透传 + 运行时解锁 + 分镜感知）...\n');

  // 1. 单线非末幕支持 2 个 CONTINUE_MAINLINE（成功获标签 vs 超时错失标签），命运分支仍严禁合流
  const dualMainlineSoloPremise = {
    title: '纸新娘',
    genre: '中式民俗恐怖',
    logline: '借宿古宅撞破阴亲，必须在子时前集齐信物破局。',
    worldSetting: '民国江南古宅陈府，阴亲纸人借尸还魂。',
    characters: [{ name: '苏念娘', role: '主角', motivation: '救母脱险', appearance: '素青布衫' }],
    storyFlags: [
      {
        key: 'riverWeed',
        label: '湿水草',
        category: 'bonus_clue' as const,
        obtainedInAct: 1,
        consumedInAct: 2,
        mainlineWithoutFlag: '第 2 幕喜堂主线围绕红烛与契书对峙推进，正文不依赖湿水草依然逻辑自洽',
      },
    ],
    actOutlines: [
      {
        actNumber: 1,
        title: '暗室摸索',
        coreConflict: '烛灭摸黑找水草信物',
        plotSummary: '烛火骤灭，阴婆逼着画纸人眼。',
        scenes: ['陈家灵堂'],
        turningPoint: '指尖触到供桌暗物',
        suspense: '能否赶在烛火重燃前摸走湿水草',
      },
      {
        actNumber: 2,
        title: '喜堂决断',
        coreConflict: '三方逼宫决出终局',
        plotSummary: '喜堂红烛摇曳，阴婆与陈母同时发难。',
        scenes: ['陈家喜堂'],
        turningPoint: '最后十秒决断',
        suspense: '是否带着水草破煞',
      },
    ],
    interactions: [
      {
        pointIndex: 1,
        actNumber: 1,
        isBranching: false,
        kind: 'SEARCH' as const,
        prompt: '赶在阴婆点火前摸走供桌湿水草',
        timeoutSec: 8,
        sceneContext: '黑暗供桌前',
        idleLoopPrompt: '黑暗中白烛余烟缓缓升起，供桌布边角微颤，纸人空白面孔正对镜头静止。',
        outcomes: [
          {
            key: 'FOUND',
            label: '摸走湿水草',
            targetType: 'CONTINUE_MAINLINE' as const,
            approachAndCost: '攥紧湿水草藏入袖中，随即被押往喜堂',
            stateTag: '+riverWeed',
          },
          {
            key: 'TIMEOUT',
            label: '未及摸到被押走',
            targetType: 'CONTINUE_MAINLINE' as const,
            approachAndCost: '空手被押往喜堂，错失关键信物',
          },
        ],
      },
      {
        pointIndex: 2,
        actNumber: 2,
        isBranching: true,
        kind: 'TIMED_CHOICE' as const,
        prompt: '十秒内抉择命运',
        timeoutSec: 10,
        sceneContext: '喜堂正中',
        idleLoopPrompt: '红烛火苗左右轻晃，纸新郎袖口红绳无风微摆，陈母冷眼直视镜头。',
        outcomes: [
          {
            key: 'A',
            label: '强行掀桌逃离',
            targetType: 'ENDING' as const,
            approachAndCost: '寡不敌众困死喜堂',
            endingTitle: '纸婚永夜',
            endingType: 'BE' as const,
          },
          {
            key: 'B',
            label: '以湿水草缠铃破煞',
            targetType: 'ENDING' as const,
            requireStateTag: '+riverWeed',
            approachAndCost: '水草克制阴煞，彻底破除阴亲带母脱险',
            endingTitle: '双铃破煞',
            endingType: 'TE' as const,
          },
        ],
      },
    ],
  };

  assert.strictEqual(
    PremiseOutputSchema.safeParse(dualMainlineSoloPremise).success,
    true,
    '单线非末幕允许 2 个 CONTINUE_MAINLINE 实现可错失 Flag 分歧'
  );
  assert.strictEqual(
    PremiseOutputSchema.safeParse({
      ...dualMainlineSoloPremise,
      interactions: [
        { ...dualMainlineSoloPremise.interactions[0], isBranching: true },
        dualMainlineSoloPremise.interactions[1],
      ],
    }).success,
    false,
    '命运分支节点 (isBranching=true) 仍严禁双线 CONTINUE_MAINLINE 硬合流'
  );
  assert.strictEqual(
    PremiseOutputSchema.safeParse({
      ...dualMainlineSoloPremise,
      interactions: [
        {
          ...dualMainlineSoloPremise.interactions[0],
          outcomes: [
            dualMainlineSoloPremise.interactions[0].outcomes[0],
            {
              key: 'FAIL',
              label: '当场死亡',
              targetType: 'ENDING' as const,
              approachAndCost: '失败即死',
              endingTitle: '误判',
              endingType: 'BE' as const,
            },
          ],
        },
        dualMainlineSoloPremise.interactions[1],
      ],
    }).success,
    false,
    '单线非末幕 (isBranching=false) 不允许混入 ENDING 结果'
  );
  assert.strictEqual(
    PremiseOutputSchema.safeParse({
      ...dualMainlineSoloPremise,
      interactions: [
        dualMainlineSoloPremise.interactions[0],
        { ...dualMainlineSoloPremise.interactions[1], isBranching: false },
      ],
    }).success,
    false,
    '最后一幕的互动节点必须为 isBranching=true，不允许单线模式'
  );
  assert.strictEqual(
    PremiseOutputSchema.safeParse({
      ...dualMainlineSoloPremise,
      interactions: [
        dualMainlineSoloPremise.interactions[0],
        dualMainlineSoloPremise.interactions[1],
        {
          ...dualMainlineSoloPremise.interactions[1],
          pointIndex: 3,
          actNumber: 2,
          isBranching: true,
        },
      ],
    }).success,
    false,
    '同一幕不允许重复挂多个互动节点（每幕最多 1 个幕末互动节点）'
  );
  assert.strictEqual(
    PremiseOutputSchema.safeParse({
      ...dualMainlineSoloPremise,
      interactions: [
        { ...dualMainlineSoloPremise.interactions[0], idleLoopPrompt: '' },
        dualMainlineSoloPremise.interactions[1],
      ],
    }).success,
    false,
    'idleLoopPrompt 为刚性必填项，缺失或过短必须拦截'
  );
  assert.strictEqual(
    PremiseOutputSchema.safeParse({
      ...dualMainlineSoloPremise,
      interactions: [
        dualMainlineSoloPremise.interactions[0],
        {
          ...dualMainlineSoloPremise.interactions[1],
          outcomes: [
            dualMainlineSoloPremise.interactions[1].outcomes[0],
            { ...dualMainlineSoloPremise.interactions[1].outcomes[1], requireStateTag: '+ghostTagNeverWritten' },
          ],
        },
      ],
    }).success,
    false,
    'requireStateTag 引用前序幕从未写入或未在 storyFlags 声明的标签必须被 Schema 拦截'
  );
  assert.strictEqual(
    PremiseOutputSchema.safeParse({
      ...dualMainlineSoloPremise,
      interactions: [
        {
          ...dualMainlineSoloPremise.interactions[0],
          outcomes: [dualMainlineSoloPremise.interactions[0].outcomes[0]],
        },
        dualMainlineSoloPremise.interactions[1],
      ],
    }).success,
    false,
    'storyFlags 在获取幕次只有 100% 必拿单出口时（假锁）必须被 Schema 拦截'
  );
  assert.strictEqual(
    PremiseOutputSchema.safeParse({
      ...dualMainlineSoloPremise,
      storyFlags: [
        ...dualMainlineSoloPremise.storyFlags,
        {
          key: 'deadUnusedFlag',
          label: '废弃标签',
          category: 'secret_info' as const,
          obtainedInAct: 1,
          consumedInAct: 2,
          mainlineWithoutFlag: '声明了但从未被任何 requireStateTag 消费',
        },
      ],
    }).success,
    false,
    'storyFlags 中声明但未被消费的废标签必须被 Schema 拦截'
  );

  const step2Prompt = buildFullScriptPrompt({ premise: PremiseOutputSchema.parse(dualMainlineSoloPremise) });
  assert.ok(step2Prompt.includes('全剧暗线状态变量与防穿帮隔离表'), 'Step 2 提示词必须注入 storyFlags 防穿帮隔离表');
  assert.ok(step2Prompt.includes('湿水草'), 'Step 2 提示词应包含 storyFlags 中文名');

  // 1.5 extractScriptStep 直读 screenplay.json 零 LLM 确定性投影
  const extractProjId = 'test_extract_ssot_tmp';
  const extractStore = ProjectStore.getInstance();
  const extractDir = extractStore.getProjectDir(extractProjId);
  fs.mkdirSync(extractDir, { recursive: true });
  try {
    extractStore.setArtifact(extractProjId, 'screenplay_json', {
      title: '纸新娘',
      genre: '中式民俗恐怖',
      logline: '古宅阴亲破局',
      characters: [{ name: '苏念娘', role: '主角', motivation: '救母', appearance: '青衫' }],
      storyFlags: [
        {
          key: 'riverWeed',
          label: '湿水草',
          category: 'bonus_clue',
          obtainedInAct: 1,
          consumedInAct: 2,
          mainlineWithoutFlag: '第 2 幕主线不依赖湿水草即可推进',
        },
      ],
      clips: [
        {
          id: 'c1',
          title: '暗室摸索',
          narrativeText: '烛灭摸黑找水草',
          interaction: {
            id: 'I_c1',
            kind: 'SEARCH',
            isBranching: false,
            prompt: '摸走湿水草',
            timeoutSec: 8,
            idleLoopPrompt: '白烛余烟缓缓升起，纸人正对镜头静止。',
            outcomes: [
              { key: 'FOUND', label: '摸走湿水草', targetType: 'CONTINUE_MAINLINE', targetNodeId: 'c2', stateTag: '+riverWeed' },
              { key: 'TIMEOUT', label: '空手离开', targetType: 'CONTINUE_MAINLINE', targetNodeId: 'c2' },
            ],
          },
        },
        {
          id: 'c2',
          title: '喜堂决断',
          narrativeText: '三方逼宫',
          interaction: {
            id: 'I_c2',
            kind: 'TIMED_CHOICE',
            isBranching: true,
            prompt: '决断',
            timeoutSec: 10,
            idleLoopPrompt: '红烛火苗左右轻晃，红绳无风微摆。',
            outcomes: [
              { key: 'A', label: '强行掀桌', targetType: 'ENDING', targetEndingId: 'e_2_a' },
              { key: 'B', label: '湿水草破煞', targetType: 'ENDING', targetEndingId: 'e_2_b', requireStateTag: '+riverWeed' },
            ],
          },
        },
      ],
      endings: [
        { id: 'e_2_a', title: '纸婚永夜', endingType: 'BE', summary: '困死喜堂', narrativeText: '【场景：喜堂】\n\n困死喜堂', targetDurationSec: 10 },
        { id: 'e_2_b', title: '双铃破煞', endingType: 'TE', summary: '成功破局', narrativeText: '【场景：喜堂】\n\n成功破局', targetDurationSec: 10 },
      ],
    });
    const extracted = await (extractScriptStep as any).execute({ inputData: { projectId: extractProjId } });
    assert.strictEqual(extracted.stateSchema?.[0]?.label, '湿水草', 'extractScriptStep 必须优先消费 storyFlags 的中文展示名');
    assert.strictEqual(extracted.clips[0].interaction.idleLoopPrompt, '白烛余烟缓缓升起，纸人正对镜头静止。');
    assert.strictEqual(extracted.clips[1].interaction.outcomes[1].requireStateTag, '+riverWeed');
    assert.strictEqual(extracted.endings[1].targetDurationSec, 10);
  } finally {
    try {
      fs.rmSync(extractDir, { recursive: true, force: true });
    } catch {}
  }

  // 2. PRD 合成透传 idleLoopPrompt / requireStateTag / wiring.condition
  const prdOut = await (synthesizePrdStep as any).execute({
    context: {
      title: '纸新娘',
      stateSchema: [
        { key: 'riverWeed', label: '湿水草', initialValue: 0, showInHud: true, description: '破煞信物' },
      ],
      clips: [
        {
          id: 'c1',
          title: '暗室摸索',
          narrativeText: '烛灭摸黑找水草',
          interaction: {
            kind: 'SEARCH' as const,
            isBranching: false,
            prompt: '摸走湿水草',
            timeoutSec: 8,
            idleLoopPrompt: '白烛余烟缓缓升起，纸人正对镜头静止。',
            outcomes: [
              { key: 'FOUND', label: '摸走湿水草', targetNodeId: 'c2', stateTag: '+riverWeed' },
              { key: 'TIMEOUT', label: '空手离开', targetNodeId: 'c2' },
            ],
          },
        },
        {
          id: 'c2',
          title: '喜堂决断',
          narrativeText: '三方逼宫',
          interaction: {
            kind: 'TIMED_CHOICE' as const,
            isBranching: true,
            prompt: '决断',
            timeoutSec: 10,
            idleLoopPrompt: '红烛火苗左右轻晃，红绳无风微摆。',
            outcomes: [
              { key: 'A', label: '强行掀桌', targetEndingId: 'e_2_a' },
              { key: 'B', label: '湿水草破煞', targetEndingId: 'e_2_b', requireStateTag: '+riverWeed' },
            ],
          },
        },
      ],
      endings: [
        { id: 'e_2_a', title: '纸婚永夜', endingType: 'BE' as const, summary: '困死喜堂' },
        { id: 'e_2_b', title: '双铃破煞', endingType: 'TE' as const, summary: '成功破局' },
      ],
    },
  });

  assert.strictEqual(prdOut.prd.interactions[0].idleLoopPrompt, '白烛余烟缓缓升起，纸人正对镜头静止。');
  assert.strictEqual(prdOut.prd.interactions[1].outcomes[1].requireStateTag, '+riverWeed');
  const teEdge = prdOut.prd.wiring.find((w: any) => w.to === 'e_2_b');
  assert.strictEqual(teEdge?.condition, '+riverWeed', 'wiring 应透传 requireStateTag 作为 condition');

  // 3. compileStoryBundle 透传 stateSchema 中文名、idleLoopPrompt、requireStateTag 与 storyboards.mergedVideoUrl（含终局视频）
  const tmpProjectId = 'test_interactive_flow_tmp';
  const store = ProjectStore.getInstance();
  const tmpDir = store.getProjectDir(tmpProjectId);
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    store.setArtifact(tmpProjectId, 'prd', prdOut.prd);
    store.setArtifact(tmpProjectId, 'storyboards', [
      { clipId: 'c1', mergedVideoUrl: '/media/c1_merged.mp4', shots: [{ imageUrl: '/media/c1_s1.png' }] },
      { clipId: 'e_2_b', mergedVideoUrl: '/media/e_2_b_merged.mp4', shots: [{ imageUrl: '/media/e_2_b_s1.png' }] },
    ]);
    const bundle = compileStoryBundle({ projectId: tmpProjectId }, store);
    assert.strictEqual(bundle.stateSchema.riverWeed?.label, '湿水草', '数组形态 stateSchema 应按 key 正确映射到中文展示名');
    assert.strictEqual(bundle.clips[0].videoUrl, '/media/c1_merged.mp4', '主线幕应自动绑定 storyboards.mergedVideoUrl');
    assert.strictEqual(bundle.clips[0].interaction.idleLoopPrompt, '白烛余烟缓缓升起，纸人正对镜头静止。');
    assert.strictEqual(bundle.clips[1].interaction.outcomes[1].requireStateTag, '+riverWeed');
    const teEnding = bundle.endings.find((e: any) => e.id === 'e_2_b');
    assert.strictEqual(teEnding?.videoUrl, '/media/e_2_b_merged.mp4', '已渲染的终局短片应自动绑定 videoUrl');

    // 4. StoryEngine 运行时判定：未拿 Flag 时加锁拦截，拿到 Flag 后解锁通关
    const engine = new StoryEngine(bundle);
    engine.startNewGame();
    const step1Miss = engine.resolveOutcome(bundle.clips[0], bundle.clips[0].interaction, 'TIMEOUT');
    assert.strictEqual(step1Miss.type, 'clip');
    const evalLocked = engine.evaluateOutcomes(bundle.clips[1].interaction);
    assert.strictEqual(evalLocked[1].unlocked, false, '未获得湿水草时 TE 选项必须处于锁定态');
    assert.ok(evalLocked[1].lockedReason.includes('湿水草'), '锁定提示应使用中文状态名');
    const blocked = engine.resolveOutcome(bundle.clips[1], bundle.clips[1].interaction, 'B');
    assert.strictEqual(blocked.type, 'locked', '引擎层应拒绝执行未解锁选项');

    engine.startNewGame();
    engine.resolveOutcome(bundle.clips[0], bundle.clips[0].interaction, 'FOUND');
    const evalUnlocked = engine.evaluateOutcomes(bundle.clips[1].interaction);
    assert.strictEqual(evalUnlocked[1].unlocked, true, '获得湿水草后 TE 选项必须解锁');
    const teResult = engine.resolveOutcome(bundle.clips[1], bundle.clips[1].interaction, 'B');
    assert.strictEqual(teResult.type, 'ending');
    assert.strictEqual(teResult.ending?.id, 'e_2_b');
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }

  // 5. shooting-script prompt 感知 isEnding 与 idleLoopPrompt
  const mainlinePrompt = buildShootingScriptPrompt({
    clipId: 'c1',
    clipTitle: '暗室摸索',
    narrativeText: '烛灭摸黑找水草',
    idleLoopPrompt: '白烛余烟缓缓升起，纸人正对镜头静止。',
  });
  assert.ok(mainlinePrompt.includes('幕末待机微循环落幅约束'), '主线分镜提示词应注入待机循环落幅约束');
  assert.ok(mainlinePrompt.includes('3~6 个连续剧情片段'), '主线分镜应保持 3~6 段容量');

  const endingPrompt = buildShootingScriptPrompt({
    clipId: 'e_2_b',
    clipTitle: '【终局】双铃破煞',
    narrativeText: '苏念娘以湿水草缠住铜铃猛摇，纸人应声燃尽。',
    isEnding: true,
    targetDurationSec: 10,
  });
  assert.ok(endingPrompt.includes('独立终局微短片'), '终局分镜提示词应切换为精炼终局模式');
  assert.ok(endingPrompt.includes('1~2 个高密度收束片段'), '终局分镜应限制为 1~2 个片段而非 3~6 个');

  // 6. project.meta.storyBrief 一等落盘：首轮 propose 落盘题材，后续 modify（哪怕无 pendingProposal）仍读项目级 storyBrief 绝不跑题
  const modifyProjId = 'test_project_story_brief_tmp';
  const modifyDir = ProjectStore.getInstance().getProjectDir(modifyProjId);
  fs.mkdirSync(modifyDir, { recursive: true });
  try {
    const mockSpecs = [{ toolName: 'planner.screenplay_writer', description: '编剧', schema: { safeParse: (d: any) => ({ success: true, data: d }) } } as any];
    DirectorIntentResolver.resolve({
      projectId: modifyProjId,
      specs: mockSpecs,
      args: {
        action: 'propose',
        title: '民间恐怖全流程',
        description: '从剧本到游戏总装',
        endNode: 'game.assembly',
        userPrompt: '题材：中国民间恐怖，90年代杏水村祠堂规矩恐怖',
        reply: '已规划全流程方案',
      },
    });
    assert.strictEqual(
      ProjectStore.getInstance().getProject(modifyProjId).meta.storyBrief,
      '题材：中国民间恐怖，90年代杏水村祠堂规矩恐怖',
      '首轮 propose 必须将故事创意持久化至 project.meta.storyBrief'
    );

    const resolvedModify = DirectorIntentResolver.resolve({
      projectId: modifyProjId,
      specs: mockSpecs,
      pendingProposal: null,
      args: {
        action: 'modify',
        title: '【修改方案】民俗恐怖 · 主角定妆',
        description: '先出剧本与清单，落盘后只定妆主角即收工',
        endNode: 'film.lookdev',
        planScope: { targetEntities: ['陈砚'] },
        reply: '已收窄范围',
      },
    });
    assert.strictEqual(
      resolvedModify?.operations?.[0]?.params?.userPrompt,
      '题材：中国民间恐怖，90年代杏水村祠堂规矩恐怖',
      '后续 modify 仅改范围时直接读取 project.meta.storyBrief，严禁被流程 description 覆盖'
    );

    // 6.2 首轮手写 operations（未走 endNode）时也必须持久化 storyBrief，后续复盘走 endNode 不得退化为泛化占位词
    const opsProjId = 'test_project_story_brief_ops_tmp';
    const opsDir = ProjectStore.getInstance().getProjectDir(opsProjId);
    fs.mkdirSync(opsDir, { recursive: true });
    try {
      DirectorIntentResolver.resolve({
        projectId: opsProjId,
        specs: mockSpecs,
        args: {
          action: 'propose',
          title: '互动影游 · 《名被念走》',
          description: '南方山村民俗恐怖全流程',
          operations: [
            {
              tool: 'planner.screenplay_writer',
              title: '全景剧本推演',
              params: { userPrompt: '现代民俗恐怖：南方山村还魂夜替身祭祀' },
            },
          ],
        },
      });
      assert.strictEqual(
        ProjectStore.getInstance().getProject(opsProjId).meta.storyBrief,
        '现代民俗恐怖：南方山村还魂夜替身祭祀',
        '首轮手写 operations 提案也必须同步持久化 project.meta.storyBrief'
      );

      const resolvedRetry = DirectorIntentResolver.resolve({
        projectId: opsProjId,
        specs: mockSpecs,
        pendingProposal: null,
        args: {
          action: 'propose',
          title: '修复末幕结局约束后重推剧本',
          description: '重推剧本并继续定妆',
          endNode: 'film.lookdev',
        },
      });
      assert.strictEqual(
        resolvedRetry?.operations?.[0]?.params?.userPrompt,
        '现代民俗恐怖：南方山村还魂夜替身祭祀',
        '失败复盘重推提案未传 userPrompt 时必须自动沿用已落盘的 storyBrief，不得退化为占位词'
      );
    } finally {
      try {
        fs.rmSync(opsDir, { recursive: true, force: true });
      } catch {}
    }

    // 6.3 历史项目 project.meta.storyBrief 为空但 taskStore 中已有剧本任务时，自动从最近任务找回原始 userPrompt
    const recoverProjId = 'test_project_story_brief_recover_tmp';
    const recoverDir = ProjectStore.getInstance().getProjectDir(recoverProjId);
    fs.mkdirSync(recoverDir, { recursive: true });
    try {
      ProjectStore.getInstance().getProject(recoverProjId);
      taskStore.saveTask({
        taskId: `task_planner_screenplay_writer_recover_${Date.now()}`,
        projectId: recoverProjId,
        toolName: 'planner.screenplay_writer',
        status: 'failed',
        input: {
          projectId: recoverProjId,
          userPrompt: '潮湿阴冷的南方山村民俗恐怖：还魂夜念名替身',
        },
        createdAt: Date.now(),
        retryCount: 0,
        maxRetries: 0,
      });
      const recoveredProposal = DirectorIntentResolver.resolve({
        projectId: recoverProjId,
        specs: mockSpecs,
        pendingProposal: null,
        args: {
          action: 'propose',
          title: '重推剧本并定妆主角',
          description: '修复后重推剧本',
          endNode: 'film.lookdev',
        },
      });
      assert.strictEqual(
        recoveredProposal?.operations?.[0]?.params?.userPrompt,
        '潮湿阴冷的南方山村民俗恐怖：还魂夜念名替身',
        'project.meta.storyBrief 缺失时必须从 taskStore 最近剧本任务中找回原始 userPrompt'
      );
      assert.strictEqual(
        ProjectStore.getInstance().getProject(recoverProjId).meta.storyBrief,
        '潮湿阴冷的南方山村民俗恐怖：还魂夜念名替身',
        '从 taskStore 找回后应自动回填至 project.meta.storyBrief'
      );
    } finally {
      try {
        fs.rmSync(recoverDir, { recursive: true, force: true });
      } catch {}
    }
  } finally {
    try {
      fs.rmSync(modifyDir, { recursive: true, force: true });
    } catch {}
  }

  // 7. runtime/interactions.js 已纳入 RUNTIME_FILES 底座并可正常导入导出 mountInteraction
  assert.ok(
    RUNTIME_FILES.some((f) => f.path === 'runtime/interactions.js' && f.content.includes('mountInteraction')),
    'RUNTIME_FILES 必须包含确定性交互底座 runtime/interactions.js'
  );
  const interactionsMod = await import('../src/tools/game-assembly/assembly-tool/steps/02-codegen/runtime/interactions.js');
  assert.strictEqual(typeof interactionsMod.mountInteraction, 'function', 'runtime/interactions.js 应导出 mountInteraction 函数');

  console.log('✅ 全部 7 项互动影游架构级闭环验证通过！');
}

runTests().catch((err) => {
  console.error('❌ 测试失败:', err);
  process.exit(1);
});
