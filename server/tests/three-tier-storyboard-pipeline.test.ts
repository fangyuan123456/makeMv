/**
 * tests/three-tier-storyboard-pipeline.test.ts
 * 验证分镜两级正交解耦流水线 (Storyboard Pipeline SSOT)
 * 验证：台本镜头切分、单镜动态运镜推演的完全内聚与职责正交
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ShootingScriptTool,
  buildShootingScriptPrompt,
  buildShootingScriptModifyPrompt,
} from '../src/tools/film-production/shooting-script-tool/index.js';
import {
  ShotMotionPromptTool,
  buildShotMotionPromptPrompt,
  buildShotMotionModifierPrompt,
} from '../src/tools/film-production/shot-motion-prompt-tool/index.js';
import {
  ShotMotionContinuityPlanSchema,
  ShotMotionPlanSchema,
  assembleShotVideoPrompt,
  extractLastCameraBeat,
} from '../src/tools/film-production/shot-motion-prompt-tool/steps/01-motion-prompt/schema.js';

describe('Storyboard Pipeline SSOT (Shooting Script & Shot Motion Prompt)', () => {
  it('1. ShootingScriptTool 一步到位生成时空环境锁与全量原子镜头台本', () => {
    const tool = new ShootingScriptTool();
    assert.equal(tool.toolName, 'film.shooting_script');
    assert.ok(tool.description.includes('演绎剧本') || tool.description.includes('摄制台本'));

    const outputShape = tool.outputSchema.shape;
    assert.ok(outputShape.environmentLock);
    assert.ok(outputShape.actionBeats);

    const beatShape = outputShape.actionBeats.element.shape;
    assert.ok(beatShape.space);
    assert.ok(beatShape.beatTitle);
    assert.ok(beatShape.actionDescription);
  });

  it('2. ShotMotionPromptTool 生成 Ref2V 视频提示词', () => {
    const motionTool = new ShotMotionPromptTool();
    assert.equal(motionTool.toolName, 'film.shot_motion_prompt');
    const motionKey = motionTool.resolveConcurrencyKey('proj_1', { clipId: 'c1', shotId: 'c1-01' });
    assert.equal(motionKey, 'proj_1:c1:c1-01');

    const motionOutputShape = motionTool.outputSchema.shape;
    assert.ok(motionOutputShape.videoPrompt);

    const motionPrompt = buildShotMotionPromptPrompt({
      shot: {
        shotId: 'c1-01',
        title: '门前定场',
        sceneSubject: '独身一人在门前',
      },
      clipTitle: '夜归老宅',
    });
    assert.ok(motionPrompt.includes('Ref2V'));
    assert.ok(motionPrompt.includes('人物站位：'));
  });

  it('3. 各分镜工具的 modifier 均具备独立的微调提示词与结构化/增量继承机制', () => {
    // 3.1 shooting script modifier prompt
    const scriptModPrompt = buildShootingScriptModifyPrompt({
      clipId: 'c1',
      clipTitle: '村口初探',
      existingEnvironmentLock: {
        timeOfDay: '黄昏',
        weatherDirective: { label: '黄昏薄雾', instruction: '深秋黄昏，薄雾笼罩' },
        lightingDirective: { label: '暗橙余晖', instruction: '低角度暖橙余晖斜射' },
      },
      existingActionBeats: [
        {
          beatId: 'b1',
          beatTitle: '停在界碑前戒备',
          actionDescription: '在风化界碑前驻足收步',
        },
      ],
      instruction: '将天气改为暴雨夜，主角动作更激烈警惕',
    });
    assert.ok(scriptModPrompt.includes('当前已有场景时空与光影环境锁'));
    assert.ok(scriptModPrompt.includes('黄昏薄雾'));
    assert.ok(scriptModPrompt.includes('将天气改为暴雨夜'));
    assert.ok(scriptModPrompt.includes('锁定保留未受影响内容'));

    // 3.2 shot motion modifier prompt
    const motionModPrompt = buildShotMotionModifierPrompt({
      shot: {
        shotId: 'c1-01',
        title: '镜01',
        videoPrompt: '原有视频动作流...',
      },
      instruction: '让主角手部动作放慢一倍，配角视线同步下移',
    });
    assert.ok(motionModPrompt.includes('既有视频提示词基底'));
    assert.ok(motionModPrompt.includes('原有视频动作流'));
    assert.ok(motionModPrompt.includes('配角视线同步下移'));
    assert.ok(motionModPrompt.includes('Ref2V'));
  });

  it('4. 全剧故事因果与前后镜头接戏上下文正确注入各级提示词', () => {
    const shootingPrompt = buildShootingScriptPrompt({
      clipId: 'c2',
      clipTitle: '老宅惊魂',
      narrativeText: '进入正厅探索...',
      storyOverview: '民国悬疑古宅探秘之旅',
      previousClipSummary: '上一幕【c1·夜归老宅】：推开大门，衣袖被门框铁钉划破',
      nextClipSummary: '下一幕【c3·密室对决】：暗门轰然闭合',
    });
    assert.ok(shootingPrompt.includes('民国悬疑古宅探秘之旅'));
    assert.ok(shootingPrompt.includes('衣袖被门框铁钉划破'));
    assert.ok(shootingPrompt.includes('密室对决'));
  });

  it('5. ShootingScriptTool 专门深化纯物理动作表演流与时空环境锁', () => {
    const shootingTool = new ShootingScriptTool();
    const shootingShape = shootingTool.outputSchema.shape;
    assert.ok(shootingShape.environmentLock);
    assert.ok(shootingShape.actionBeats);

    const shootingPrompt = buildShootingScriptPrompt({
      clipId: 'c1',
      clipTitle: '村口初探',
      narrativeText: '黄昏来到封门村村口，薄雾弥漫...',
    });
    assert.ok(shootingPrompt.includes('时空与光影环境锁'));
    assert.ok(shootingPrompt.includes('专业电影文学语言与法定标准名称'));
    assert.ok(shootingPrompt.includes('专注客观可视的物理表演与场面调度'));
  });

  it('7. 仅无承接起幅的镜头要求机位1写明摄影机方位，同场景连续镜头移除 staging 槽位', () => {
    assert.ok('staging' in ShotMotionPlanSchema.shape);
    assert.ok(!('staging' in ShotMotionContinuityPlanSchema.shape));

    const base = { shotId: 'c1-01', title: '定场', sceneSubject: '人物跪于灵桌前' };
    const firstShot = buildShotMotionPromptPrompt({
      shot: base,
      clipTitle: '夜归',
      locationSpatialLayout: '灵桌居中，纸人在画左。',
    });
    assert.ok(firstShot.includes('无承接起幅规则'));
    assert.ok(firstShot.includes('机位1 必须写明摄影机相对人物与关键地标的方位'));
    assert.ok(firstShot.includes('ShotMotionPlanSchema'));
    assert.ok(firstShot.includes('灵桌居中，纸人在画左。'));

    const sameScene = buildShotMotionPromptPrompt({
      shot: { ...base, shotId: 'c1-02', continuityMode: 'auto' },
      clipTitle: '夜归',
      previousShot: { shotId: 'c1-01', title: '定场', isSameScene: true },
      locationSpatialLayout: '灵桌居中，纸人在画左。',
    });
    assert.ok(!sameScene.includes('无承接起幅规则'));
    assert.ok(sameScene.includes('ShotMotionContinuityPlanSchema'));
    assert.ok(sameScene.includes('接戏留空规则'));
    // 同场景连续镜头屏蔽带画左/画右的文字布局锁，避免瞎写方位打架参考图
    assert.ok(!sameScene.includes('灵桌居中，纸人在画左。'));

    const continuityAssembled = assembleShotVideoPrompt({
      beats: [{ timeRange: '0—4秒', framing: '中景固定', inFrameAction: '{角色A}肩头僵直，缓缓抬头。' }],
      hasDialogue: false,
    });
    assert.ok(!continuityAssembled.includes('人物站位：'));
    assert.ok(continuityAssembled.startsWith('[机位1·0—4秒·中景固定]'));

    const detached = buildShotMotionPromptPrompt({
      shot: { ...base, shotId: 'c1-02', continuityMode: 'detached' },
      clipTitle: '夜归',
      previousShot: { shotId: 'c1-01', title: '定场', isSameScene: true },
      locationSpatialLayout: '灵桌居中，纸人在画左。',
    });
    assert.ok(detached.includes('无承接起幅规则'));
    assert.ok(detached.includes('灵桌居中，纸人在画左。'));

    const crossScene = buildShotMotionPromptPrompt({
      shot: { ...base, shotId: 'c2-01' },
      clipTitle: '夜归',
      previousShot: { shotId: 'c1-05', title: '收尾', isSameScene: false },
    });
    assert.ok(crossScene.includes('无承接起幅规则'));
  });

  it('6. 结构化分槽组装 videoPrompt 与前序末尾机位裁切', () => {
    const prevPrompt = [
      '人物站位：旧场景陈设描述，不应带入下一镜。',
      '[机位1·0—4秒·全景固定]：前序开场动作。',
      '[机位2·4—8秒·中景固定]：{角色A}停在桌前，右手握着灯盏。',
      '音频要求：全片无对白、无人声说话，仅保留纯环境音与物理拟音。',
    ].join('\n');

    const lastBeat = extractLastCameraBeat(prevPrompt);
    assert.ok(!lastBeat.includes('旧场景陈设描述'));
    assert.ok(lastBeat.startsWith('[机位2·4—8秒·中景固定]'));
    assert.ok(!lastBeat.includes('音频要求'));

    const silentAssembled = assembleShotVideoPrompt({
      staging: '{角色A}立于{老宅正厅}中央。',
      beats: [
        { timeRange: '0—4秒', framing: '中景固定', inFrameAction: '{角色A}缓缓抬头，木门轻响。' },
        { timeRange: '4—8秒', framing: '特写缓慢推近', inFrameAction: '{角色A}瞳孔微缩，呼吸停滞。' },
      ],
      hasDialogue: false,
    });
    assert.ok(silentAssembled.startsWith('人物站位：{角色A}立于{老宅正厅}中央。'));
    assert.ok(silentAssembled.includes('[机位1·0—4秒·中景固定]：{角色A}缓缓抬头，木门轻响。'));
    assert.ok(silentAssembled.includes('音频要求：全片无对白、无人声说话，仅保留纯环境音与物理拟音。'));

    const dialogueAssembled = assembleShotVideoPrompt({
      staging: '人物站位：{角色A}与{角色B}分立桌前。',
      beats: [
        {
          timeRange: '0—5秒',
          framing: '中近景固定',
          inFrameAction: '{角色B}微微抬眼看向画右。',
          dialogue: '{角色B}用低沉沙哑声说道：“天黑前离开这里。”',
        },
      ],
      hasDialogue: true,
    });
    assert.ok(!dialogueAssembled.includes('人物站位：人物站位：'));
    assert.ok(dialogueAssembled.includes('{角色B}用低沉沙哑声说道：“天黑前离开这里。”'));
    assert.ok(!dialogueAssembled.includes('全片无对白'));
  });
});