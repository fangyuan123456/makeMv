import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeAtMentionsToBraces } from '../src/utils/entity-mention.js';
import {
  compileRef2VVideoPrompt,
  findLastWideCameraMidpointSec,
} from '../src/tools/film-production/shot-video-tool/steps/01-render/prompt.js';
import {
  compileMediaPrompt,
  resolveEntityBindingsFromText,
} from '../src/media/compiler/media-semantic-compiler.js';
import {
  convertTextToTiptapHtml,
  extractSortedEntities,
  getBoundEntities,
  toMentionText,
  toStorageText,
} from '../../client/src/lib/client-semantic-parser.js';

const entities = {
  characters: [
    { characterId: 'char_cm', name: '陈默', imageUrl: '/media/p/char_cm.png' },
    { characterId: 'char_jsg', name: '九叔公', imageUrl: '/media/p/char_jsg.png' },
  ],
  locations: [{ locationId: 'loc_lt', name: '纸扎铺灵堂', imageUrl: '/media/p/loc_lt.png' }],
  items: [
    { itemId: 'item_zr', name: '替身纸人', imageUrl: '/media/p/item_zr.png' },
    { itemId: 'item_old', name: '陈默的旧纸人', imageUrl: '/media/p/item_old.png' },
  ],
};

test('server normalizeAtMentionsToBraces converts @name to {name} with longest-name priority', () => {
  assert.equal(
    normalizeAtMentionsToBraces('@陈默走向@替身纸人，已有{九叔公}保持不变', entities),
    '{陈默}走向{替身纸人}，已有{九叔公}保持不变'
  );
  // 长名优先：@陈默的旧纸人 不会被拆成 {陈默}的旧纸人
  assert.equal(normalizeAtMentionsToBraces('@陈默的旧纸人', entities), '{陈默的旧纸人}');
  // 未注册实体的 @ 原样保留
  assert.equal(normalizeAtMentionsToBraces('@路人甲', entities), '@路人甲');
});

test('compileRef2VVideoPrompt binds only {entity} tokens and strips braces for the hardware prompt', () => {
  const raw =
    '人物站位：{陈默}跪在{纸扎铺灵堂}，{替身纸人}立于灵桌。\n九叔公：（低沉）你看看陈默。';
  const compiled = compileRef2VVideoPrompt({
    rawMotion: raw,
    entities,
    targetShot: { shotId: 's1' },
  });
  assert.deepEqual(compiled.ref2vUrls.sort(), [
    '/media/p/char_cm.png',
    '/media/p/item_zr.png',
    '/media/p/loc_lt.png',
  ]);
  // 台词里没有 {} 的九叔公不应被误注入参考图
  assert.ok(!compiled.ref2vUrls.includes('/media/p/char_jsg.png'));
  assert.ok(!compiled.hardwarePrompt.includes('{'));
  assert.ok(!compiled.hardwarePrompt.includes('}'));
  assert.ok(compiled.hardwarePrompt.includes('陈默跪在纸扎铺灵堂'));
});

test('compileRef2VVideoPrompt compiles item names containing a character name into <Picture N>', () => {
  const compiled = compileRef2VVideoPrompt({
    rawMotion: '{陈默}后退一步，{陈默的旧纸人}忽然转头。',
    entities,
    targetShot: { shotId: 's2' },
  });
  const oldPaperIdx = compiled.ref2vUrls.indexOf('/media/p/item_old.png') + 1;
  assert.ok(oldPaperIdx > 0);
  assert.ok(compiled.hardwarePrompt.includes(`<Picture ${oldPaperIdx}>忽然转头`));
  assert.ok(!compiled.hardwarePrompt.includes('陈默的旧纸人'));
  // 同时 {陈默} 本人仍按角色绑定
  assert.ok(compiled.ref2vUrls.includes('/media/p/char_cm.png'));
});

test('compileRef2VVideoPrompt does NOT bind entities when prompt has no braces (empty shot / off-screen mention)', () => {
  const compiled = compileRef2VVideoPrompt({
    rawMotion: '空镜：桌上是陈默留下的旧信，画外音传来九叔公的低语。',
    entities,
    targetShot: { shotId: 's3', characters: ['char_cm'] },
  });
  assert.deepEqual(compiled.ref2vUrls, []);
});

test('client parser: stored {name} is shown as @name, plain mentions stay plain without auto-reviving', () => {
  const stored = '{陈默}看着{替身纸人}。旁白提到九叔公的名字。';
  const view = toMentionText(stored, entities);
  assert.equal(view, '@陈默看着@替身纸人。旁白提到九叔公的名字。');
  assert.equal(toStorageText(view, entities), stored);

  // 无任何标记的纯文本保持原样，不会把用户删掉最后一个 @ 后的纯文本重新标回 @
  assert.equal(toMentionText('陈默看着替身纸人', entities), '陈默看着替身纸人');
  assert.deepEqual(getBoundEntities('陈默看着替身纸人', entities), []);

  // 长名优先
  assert.equal(toStorageText('@陈默的旧纸人', entities), '{陈默的旧纸人}');

  // 绑定实体仅来自显式标记
  const bound = getBoundEntities(stored, entities).map((e) => e.name).sort();
  assert.deepEqual(bound, ['替身纸人', '陈默']);
});

test('client parser: Tiptap html renders {name} and @name as mention chips without leaking braces', () => {
  const html = convertTextToTiptapHtml('{陈默}靠近@替身纸人', extractSortedEntities(entities));
  assert.ok(html.includes('data-label="陈默"'));
  assert.ok(html.includes('data-label="替身纸人"'));
  assert.ok(!html.includes('{'));
});

test('media-semantic-compiler binds strictly {entity} when braces exist and avoids nested <imageN> corruption', () => {
  const richEntities = {
    ...entities,
    items: [
      ...entities.items,
      { itemId: 'item_mid', name: '旧陈默纸人', imageUrl: '/media/p/item_mid.png' },
    ],
  };

  // 有显式 {} 时，只绑定 {} 内的实体，忽略未加 {} 的九叔公
  const resolved = resolveEntityBindingsFromText(
    '全景，{陈默}站在{纸扎铺灵堂}前盯着{旧陈默纸人}，墙上挂着九叔公留下的字条。',
    richEntities
  );
  assert.deepEqual(resolved.characterIds, ['char_cm']);
  assert.deepEqual(resolved.itemIds, ['item_mid']);
  assert.equal(resolved.locationId, 'loc_lt');

  const compiled = compileMediaPrompt({
    text: '全景，{陈默}站在{纸扎铺灵堂}前盯着{旧陈默纸人}，墙上挂着九叔公留下的字条。',
    entities: richEntities,
  });
  assert.ok(!compiled.referenceImageUrls.includes('/media/p/char_jsg.png'));
  assert.ok(compiled.referenceImageUrls.includes('/media/p/char_cm.png'));
  assert.ok(compiled.referenceImageUrls.includes('/media/p/item_mid.png'));
  // 不应产生嵌套的 <imageN>(旧<imageM>(陈默)纸人)
  assert.ok(!compiled.compiledPrompt.includes('旧<image'));
  assert.ok(!compiled.compiledPrompt.includes('{'));
  assert.ok(!compiled.compiledPrompt.includes('}'));

  // 无 {} 时默认严格返回空，不隐式盲扫；仅当显式开启 allowPlainTextFallback 时才扫描纯文本
  const strictEmpty = resolveEntityBindingsFromText('空镜，桌上留着陈默的字条。', richEntities);
  assert.deepEqual(strictEmpty.characterIds, []);
  const explicitFallback = resolveEntityBindingsFromText('空镜，桌上留着陈默的字条。', richEntities, {
    allowPlainTextFallback: true,
  });
  assert.deepEqual(explicitFallback.characterIds, ['char_cm']);
});

test('compileRef2VVideoPrompt backtracks to nearest same-scene non-closeup last frame and stops on scene change', () => {
  const compiled = compileRef2VVideoPrompt({
    rawMotion: '{陈默}站在{纸扎铺灵堂}中。',
    entities,
    targetShot: { shotId: 'c1-03', locationId: 'loc_lt' },
    prevShots: [
      { shotId: 'c1-01', locationId: 'loc_lt', videoLastFrameUrl: '/media/p/c1_01_last.png', videoPrompt: '[机位D·6—8秒·全景]：灵堂全景构图。' },
      { shotId: 'c1-02', locationId: 'loc_lt', videoLastFrameUrl: '/media/p/c1_02_last.png', videoPrompt: '[机位D·7—10秒·中近景极缓慢推镜]：极缓慢推近陈默面部。' },
    ],
  });
  assert.ok(compiled.ref2vUrls.includes('/media/p/c1_01_last.png'));
  assert.ok(!compiled.ref2vUrls.includes('/media/p/c1_02_last.png'));
  // 命中同场景前序尾帧时互斥替代空场景母本图，杜绝两张环境图冲突拼出双背景
  assert.ok(!compiled.ref2vUrls.includes('/media/p/loc_lt.png'));

  // 跨场景时立即停止回溯，不跨场引用更早场景的尾帧，并正常使用当前场景母本图
  const crossScene = compileRef2VVideoPrompt({
    rawMotion: '{陈默}站在{纸扎铺灵堂}中。',
    entities,
    targetShot: { shotId: 'c1-03', locationId: 'loc_lt' },
    prevShots: [
      { shotId: 'c1-01', locationId: 'loc_lt', videoLastFrameUrl: '/media/p/c1_01_last.png', videoPrompt: '[机位A·全景]：全景。' },
      { shotId: 'c1-02', locationId: 'loc_other', videoLastFrameUrl: '/media/p/c1_02_last.png', videoPrompt: '[机位A·特写]：特写。' },
    ],
  });
  assert.ok(!crossScene.ref2vUrls.includes('/media/p/c1_01_last.png'));
  assert.ok(crossScene.ref2vUrls.includes('/media/p/loc_lt.png'));
});

test('findLastWideCameraMidpointSec extracts midpoint of last wide beat when ending is tight, and compileRef2VVideoPrompt prioritizes videoWideFrameUrl', () => {
  const promptWithWideThenTight = `
[机位A·0—2.5秒·中近景]：手部动作。
[机位B·2.5—4秒·全景]：切至固定全景。
[机位C·4—7秒·特写]：面部特写。
[机位D·7—10秒·中近景极缓慢推镜]：极缓慢推近面部。`;
  assert.equal(findLastWideCameraMidpointSec(promptWithWideThenTight), 3.25);

  const promptWithWideThenMediumThenTight = `
[机位1·0—3.5秒·全景固定微仰]：全屋定场。
[机位2·3.5—6.5秒·中景固定]：收回右手。
[机位3·6.5—8秒·特写固定]：火盆燃烧。`;
  assert.equal(findLastWideCameraMidpointSec(promptWithWideThenMediumThenTight), 1.75);

  const promptMediumOnly = `
[机位1·0—4秒·中景固定]：人物动作。
[机位2·4—8秒·特写固定]：面部特写。`;
  assert.equal(findLastWideCameraMidpointSec(promptMediumOnly), 2);

  const promptEndingWide = `[机位A·0—4秒·全景]：固定全景。`;
  assert.equal(findLastWideCameraMidpointSec(promptEndingWide), null);

  // 当 c1-02 拥有自动截取的全景帧或手动定格帧 videoWideFrameUrl 时，即使 c1-02 结尾是特写也直接优先采用
  const compiled = compileRef2VVideoPrompt({
    rawMotion: '{陈默}站在{纸扎铺灵堂}中。',
    entities,
    targetShot: { shotId: 'c1-03', locationId: 'loc_lt' },
    prevShots: [
      { shotId: 'c1-01', locationId: 'loc_lt', videoLastFrameUrl: '/media/p/c1_01_last.png', videoPrompt: '[机位A·全景]：全景。' },
      {
        shotId: 'c1-02',
        locationId: 'loc_lt',
        videoLastFrameUrl: '/media/p/c1_02_last.png',
        videoWideFrameUrl: '/media/p/c1_02_wide.png',
        videoPrompt: promptWithWideThenTight,
      },
    ],
  });
  assert.ok(compiled.ref2vUrls.includes('/media/p/c1_02_wide.png'));
  assert.ok(!compiled.ref2vUrls.includes('/media/p/c1_01_last.png'));
  assert.ok(!compiled.ref2vUrls.includes('/media/p/loc_lt.png'));
});
