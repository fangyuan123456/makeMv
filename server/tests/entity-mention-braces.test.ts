import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeAtMentionsToBraces } from '../src/utils/entity-mention.js';
import {
  compileRef2VVideoPrompt,
  findLastWideCameraMidpointSec,
} from '../src/tools/film-production/storyboard/shot-video-tool/steps/01-render/prompt.js';
import { ComfyUITopologyInjector } from '../src/media/providers/ComfyUIMediaProvider.js';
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

test('compileRef2VVideoPrompt binds only clean lookdev assets (character/item/location) and never injects prev shot screenshots', () => {
  // 1. 哪怕前序已生成尾帧/宽景帧，或存在历史 customContinuityFrameUrl，也不向 Ref2V ref_images 塞入前序截图
  const pureLookdev = compileRef2VVideoPrompt({
    rawMotion: '人物站位：{陈默}站在{纸扎铺灵堂}中。\n[机位1·0—4秒·全景固定]：{陈默}站定。',
    entities,
    targetShot: {
      shotId: 'c1-03',
      locationId: 'loc_lt',
      continuityMode: 'linked',
      customContinuityFrameUrl: '/media/p/c1_02_custom.png',
    },
    prevShots: [
      { shotId: 'c1-01', locationId: 'loc_lt', videoLastFrameUrl: '/media/p/c1_01_last.png', videoPrompt: '[机位D·6—8秒·全景]：灵堂全景构图。' },
      { shotId: 'c1-02', locationId: 'loc_lt', videoWideFrameUrl: '/media/p/c1_02_wide.png', videoPrompt: '[机位D·7—10秒·中近景固定]：陈默半身动作。' },
    ],
  });
  assert.ok(!pureLookdev.ref2vUrls.includes('/media/p/c1_01_last.png'));
  assert.ok(!pureLookdev.ref2vUrls.includes('/media/p/c1_02_wide.png'));
  assert.ok(!pureLookdev.ref2vUrls.includes('/media/p/c1_02_custom.png'));
  assert.ok(pureLookdev.ref2vUrls.includes('/media/p/loc_lt.png'));
  assert.ok(pureLookdev.ref2vUrls.includes('/media/p/char_cm.png'));

  // 2. 即使正文中漏写了 {纸扎铺灵堂} 全称，只要包含站位或中/全景环境描写，仍自动保底绑定场景母本图
  const omittedLocFallback = compileRef2VVideoPrompt({
    rawMotion: '人物站位：{陈默}跪于灵桌前。\n[机位1·0—4秒·全景固定]：{陈默}抬头望向供桌方向。',
    entities,
    targetShot: { shotId: 'c1-02', locationId: 'loc_lt' },
    prevShots: [
      { shotId: 'c1-01', locationId: 'loc_lt', videoWideFrameUrl: '/media/p/c1_01_wide.png', videoPrompt: '[机位A·全景]：全景。' },
    ],
  });
  assert.ok(!omittedLocFallback.ref2vUrls.includes('/media/p/c1_01_wide.png'));
  assert.ok(omittedLocFallback.ref2vUrls.includes('/media/p/loc_lt.png'));
  assert.ok(omittedLocFallback.ref2vUrls.includes('/media/p/char_cm.png'));
});

test('findLastWideCameraMidpointSec prioritizes wide beats for VLM observation', () => {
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
});

test('compileRef2VVideoPrompt binds items only when mentioned inside [机位...] beats, skipping staging-only worn props', () => {
  const entities = {
    characters: [{ id: 'c1', name: '陈默', imageUrl: '/media/p/char.png' }],
    locations: [{ id: 'l1', name: '纸扎铺灵堂', imageUrl: '/media/p/loc.png' }],
    items: [{ id: 'i1', name: '红绳铜铃', imageUrl: '/media/p/bell.png' }],
  };

  // 仅在人物站位提及 {红绳铜铃}，各机位未出镜 -> 不绑道具参考图
  const stagingOnly = compileRef2VVideoPrompt({
    rawMotion:
      '人物站位：{纸扎铺灵堂}内，{陈默}跪于蒲团，左手腕系{红绳铜铃}。\n[机位A·0—4秒·全景·后侧45°]：{陈默}右手添纸钱入火盆。',
    entities,
    targetShot: { shotId: 'c1-01', locationId: 'l1' },
  });
  assert.deepEqual(stagingOnly.ref2vUrls, ['/media/p/loc.png', '/media/p/char.png']);

  // 机位正文明确出镜 {红绳铜铃} -> 正常绑定道具参考图
  const inBeat = compileRef2VVideoPrompt({
    rawMotion:
      '人物站位：{纸扎铺灵堂}内，{陈默}跪于蒲团，左手腕系{红绳铜铃}。\n[机位A·0—4秒·中景·正面反打]：{陈默}左手腕{红绳铜铃}无风自响。',
    entities,
    targetShot: { shotId: 'c1-02', locationId: 'l1' },
  });
  assert.deepEqual(inBeat.ref2vUrls, ['/media/p/loc.png', '/media/p/char.png', '/media/p/bell.png']);
});
