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
} from '../src/tools/film-production/storyboard/shooting-script-tool/index.js';
import {
  ShotMotionPromptTool,
  buildShotMotionPromptPrompt,
  buildShotMotionModifierPrompt,
} from '../src/tools/film-production/storyboard/shot-motion-prompt-tool/index.js';
import {
  ShotMotionPlanSchema,
  ShotMotionNextPlanSchema,
  assembleShotVideoPrompt,
  extractLastCameraBeat,
  mergeSpatialState,
  formatSpatialStateToText,
} from '../src/tools/film-production/storyboard/shot-motion-prompt-tool/steps/01-motion-prompt/schema.js';
import {
  buildShotMotionSystemPrompt,
  buildUpstreamEndingStatePrompt,
} from '../src/tools/film-production/storyboard/shot-motion-prompt-tool/steps/01-motion-prompt/prompt.js';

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
    const sysPrompt = buildShotMotionSystemPrompt();
    assert.ok(sysPrompt.includes('Ref2V'));
    assert.ok(sysPrompt.includes('initialBlocking'));
    assert.ok(sysPrompt.includes('单机位单焦点'));
    assert.ok(sysPrompt.includes('30° 法则'));
    assert.ok(motionPrompt.includes('Ref2V'));
    assert.ok(motionPrompt.includes('ShotMotionPlanSchema'));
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
    assert.ok(motionModPrompt.includes('既有视频提示词'));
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

  it('7. 统一 KV 空间状态表增量合并与物理隔离当前段剧情，输出「空间站位：...」并支持镜头/机位组装', () => {
    assert.ok('initialBlocking' in ShotMotionPlanSchema.shape);
    assert.ok('lighting' in ShotMotionPlanSchema.shape);
    assert.ok('shots' in ShotMotionPlanSchema.shape);
    assert.ok('endingUpdates' in ShotMotionPlanSchema.shape);
    assert.ok(!('initialBlocking' in ShotMotionNextPlanSchema.shape));
    assert.ok(!('lighting' in ShotMotionNextPlanSchema.shape));
    assert.ok('shots' in ShotMotionNextPlanSchema.shape);

    // 验证 KV 状态表确定性合并：同键覆盖、保留未变项、支持 removed 删除、花括号归一化
    const s1 = mergeSpatialState(
      undefined,
      [
        { name: '{陈默}', position: '跪于灵桌正前方蒲团，背对双扇木门' },
        { name: '铁火盆', position: '灵桌右前侧地面，火焰正旺' },
      ],
      { location: '纸扎铺灵堂', lighting: '灵桌白烛自下而上投暖黄硬光' }
    );
    const s2 = mergeSpatialState(s1, [
      { name: '陈默', position: '跪于灵桌正前方蒲团僵直，背对双扇木门' },
      { name: '白脸纸人', position: '灵桌正中央紧挨遗像框旁侧' },
    ]);
    assert.equal(s2.entries.length, 3);
    assert.equal(s2.entries[0].name, '{陈默}'); // 保留带花括号的规范名
    assert.ok(s2.entries[1].position.includes('灵桌右前侧地面')); // 未动项零衰减保留
    const s3 = mergeSpatialState(s2, [{ name: '铁火盆', position: '', removed: true }]);
    assert.equal(s3.entries.length, 2);
    const renderedSpatial = formatSpatialStateToText(s2);
    assert.ok(renderedSpatial.includes('{纸扎铺灵堂}内'));
    assert.ok(renderedSpatial.includes('铁火盆位于灵桌右前侧地面'));
    assert.ok(renderedSpatial.includes('白脸纸人位于灵桌正中央紧挨遗像框旁侧'));

    const base = { shotId: 'c1-01', title: '定场', location: '纸扎铺灵堂', sceneSubject: '人物跪于灵桌前' };
    const firstShot = buildShotMotionPromptPrompt({
      shot: base,
      clipTitle: '夜归',
      locationSpatialLayout: '灵桌居中，纸人在画左。',
    });
    const sysPrompt = buildShotMotionSystemPrompt();
    assert.ok(sysPrompt.includes('单机位单焦点'));
    assert.ok(sysPrompt.includes('cameraAngle'));
    assert.ok(firstShot.includes('{纸扎铺灵堂}'));
    assert.ok(firstShot.includes('ShotMotionPlanSchema'));
    assert.ok(firstShot.includes('灵桌居中，纸人在画左。'));

    // 纯上游落幅提炼提示词仅包含上游原文，不含当前段剧透
    const upstreamOnly = buildUpstreamEndingStatePrompt({
      shotId: 'c1-01',
      title: '定场',
      location: '纸扎铺灵堂',
      videoPrompt: '空间站位：{纸扎铺灵堂}内，{陈默}跪于灵桌前蒲团。\n[机位1·全景]：{陈默}添纸钱并收回右手。',
    });
    assert.ok(upstreamOnly.includes('c1-01'));
    assert.ok(upstreamOnly.includes('UpstreamEndingStateSchema'));
    assert.ok(!upstreamOnly.includes('纸人移至灵桌正中央'));

    const sameSceneInherited = buildShotMotionPromptPrompt({
      shot: { ...base, shotId: 'c1-02', sceneSubject: '纸人移至灵桌正中央' },
      clipTitle: '夜归',
      inheritedSpatialState: s1,
      locationSpatialLayout: '灵桌居中，纸人在画左。',
    });
    assert.ok(sameSceneInherited.includes('ShotMotionNextPlanSchema'));
    assert.ok(sameSceneInherited.includes('本段第 0 秒已定空间状态表'));
    assert.ok(sameSceneInherited.includes('- 铁火盆：灵桌右前侧地面'));
    assert.ok(sameSceneInherited.includes('灵桌居中，纸人在画左。'));

    const groupedPrompt = assembleShotVideoPrompt({
      spatialState: s2,
      shots: [
        {
          timeRange: '0—4秒',
          durationSec: 4,
          cameraBeats: [
            {
              timeRange: '0—2.5秒',
              framing: '中景',
              cameraAngle: '后侧45°',
              focusSubject: '陈默起身',
              inFrameAction: '{陈默}猛然起身。',
            },
            {
              timeRange: '2.5—4秒',
              framing: '特写',
              cameraAngle: '俯拍',
              focusSubject: '旧账簿边角',
              inFrameAction: '{旧账簿}露出边角。',
            },
          ],
        },
        {
          timeRange: '4—8秒',
          durationSec: 4,
          cameraBeats: [
            {
              timeRange: '4—8秒',
              framing: '特写',
              cameraAngle: '正面',
              focusSubject: '九叔公目光',
              inFrameAction: '{九叔公}目光下移。',
              dialogue: '{九叔公}用低沉沙哑声说道：“交出来。”',
            },
          ],
        },
      ],
      hasDialogue: true,
    });
    assert.ok(groupedPrompt.startsWith('空间站位：{纸扎铺灵堂}内，{陈默}'));
    assert.ok(groupedPrompt.includes('镜头1：0—4秒，4秒（共2机位）'));
    assert.ok(groupedPrompt.includes('[机位A·0—2.5秒·中景·后侧45°]：{陈默}猛然起身。'));
    assert.ok(groupedPrompt.includes('[机位B·2.5—4秒·特写·俯拍]：{旧账簿}露出边角。'));
    assert.ok(groupedPrompt.includes('镜头2：4—8秒，4秒（共1机位）'));
    assert.ok(groupedPrompt.includes('[机位C·4—8秒·特写·正面]：{九叔公}目光下移。'));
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
        {
          timeRange: '0—4秒',
          framing: '中景固定',
          cameraAngle: '正面',
          focusSubject: '角色抬头',
          inFrameAction: '{角色A}缓缓抬头，木门轻响。',
        },
        {
          timeRange: '4—8秒',
          framing: '特写缓慢推近',
          cameraAngle: '正面',
          focusSubject: '瞳孔微缩',
          inFrameAction: '{角色A}瞳孔微缩，呼吸停滞。',
        },
      ],
      hasDialogue: false,
    });
    assert.ok(silentAssembled.startsWith('空间站位：{角色A}立于{老宅正厅}中央。'));
    assert.ok(silentAssembled.includes('[机位1·0—4秒·中景固定·正面]：{角色A}缓缓抬头，木门轻响。'));
    assert.ok(silentAssembled.includes('音频要求：全片无对白、画内人物不开口说话。'));

    // bgBlur 独立字段与 reverseBg 正交拼接
    const blurFieldAssembled = assembleShotVideoPrompt({
      shots: [
        {
          timeRange: '0—2秒',
          durationSec: 2,
          cameraBeats: [
            {
              timeRange: '0—2秒',
              framing: '特写固定',
              cameraAngle: '左侧面',
              bgBlur: true,
              focusSubject: '左手腕铜铃',
              inFrameAction: '{角色A}左手腕铜铃轻颤一声随即静止。',
            },
          ],
        },
        {
          timeRange: '2—5秒',
          durationSec: 3,
          cameraBeats: [
            {
              timeRange: '2—5秒',
              framing: '近景微推',
              cameraAngle: '左前侧60°',
              reverseBg: '双扇木门',
              bgBlur: true,
              focusSubject: '角色抬头僵住',
              inFrameAction: '{角色A}猛然抬头定住不动。',
            },
          ],
        },
      ],
      hasDialogue: false,
    });
    assert.ok(blurFieldAssembled.includes('[机位A·0—2秒·特写固定·左侧面·浅景深虚化]'));
    assert.ok(blurFieldAssembled.includes('[机位B·2—5秒·近景微推·左前侧60°·浅景深虚化]'));
    assert.ok(!blurFieldAssembled.includes('背景双扇木门'));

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
    assert.ok(dialogueAssembled.startsWith('空间站位：{角色A}与{角色B}分立桌前。'));
    assert.ok(!dialogueAssembled.includes('空间站位：人物站位：'));
    assert.ok(dialogueAssembled.includes('{角色B}用低沉沙哑声说道：“天黑前离开这里。”'));
    assert.ok(!dialogueAssembled.includes('全片无对白'));
  });
});