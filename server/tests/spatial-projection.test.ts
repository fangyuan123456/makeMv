import assert from 'node:assert/strict';
import test from 'node:test';
import { computeCameraProjection } from '../src/tools/film-production/storyboard/spatial-projection.js';

const LAYOUT = [
  '[0]前方灵桌',
  '[1]右侧扎纸案',
  '[2]后方双扇木门',
  '[3]左侧纸人纸马',
];

const WALL_IMAGES = [
  '/media/wall_0_front.png',
  '/media/wall_1_right.png',
  '/media/wall_2_back.png',
  '/media/wall_3_left.png',
];

test('Deterministic 3D Spatial Projection & 4-Wall Asset Indexing', async (t) => {
  await t.test('1. 主体面朝前方(p=0)时，0°/90°/180°/270° 确定性映射到 0/3/2/1 号墙', () => {
    const back = computeCameraProjection({
      subjectFacing: 0,
      relativeCameraAngleDeg: 0,
      shotSize: 'medium',
      spatialLayout: LAYOUT,
      spatialImages: WALL_IMAGES,
    });
    assert.equal(back.targetWallIndex, 0);
    assert.equal(back.screenFacingText, '背对镜头');
    assert.equal(back.selectedWallImageUrl, '/media/wall_0_front.png');

    const rightSide = computeCameraProjection({
      subjectFacing: 0,
      relativeCameraAngleDeg: 90,
      shotSize: 'medium',
      spatialLayout: LAYOUT,
      spatialImages: WALL_IMAGES,
    });
    assert.equal(rightSide.targetWallIndex, 3);
    assert.equal(rightSide.rotationInstruction, '将镜头向右旋转90度');
    assert.equal(rightSide.screenFacingText, '正侧面，面朝画右');
    assert.equal(rightSide.selectedWallImageUrl, '/media/wall_3_left.png');
    assert.deepEqual(rightSide.visibleWallIndices, [3]);

    const reverse = computeCameraProjection({
      subjectFacing: 0,
      relativeCameraAngleDeg: 180,
      shotSize: 'medium',
      spatialLayout: LAYOUT,
      spatialImages: WALL_IMAGES,
    });
    assert.equal(reverse.targetWallIndex, 2);
    assert.equal(reverse.rotationInstruction, '正面反打，与参考图左右完全镜像对调');
    assert.equal(reverse.screenFacingText, '正面朝镜头');
    assert.equal(reverse.selectedWallImageUrl, '/media/wall_2_back.png');
    assert.deepEqual(reverse.visibleWallIndices, [2, 1, 3]);

    const leftSide = computeCameraProjection({
      subjectFacing: 0,
      relativeCameraAngleDeg: 270,
      shotSize: 'medium',
      spatialLayout: LAYOUT,
      spatialImages: WALL_IMAGES,
    });
    assert.equal(leftSide.targetWallIndex, 1);
    assert.equal(leftSide.rotationInstruction, '将镜头向左旋转90度');
    assert.equal(leftSide.screenFacingText, '正侧面，面朝画左');
    assert.equal(leftSide.selectedWallImageUrl, '/media/wall_1_right.png');
  });

  await t.test('2. 主体背对灵堂(p=2)时，正右侧拍(rel=90°)确定性映射到 1 号墙(向左转90度)', () => {
    const res = computeCameraProjection({
      subjectFacing: 2,
      relativeCameraAngleDeg: 90,
      shotSize: 'medium',
      spatialLayout: LAYOUT,
      spatialImages: WALL_IMAGES,
    });
    assert.equal(res.targetWallIndex, 1);
    assert.equal(res.rotationInstruction, '将镜头向左旋转90度');
    assert.equal(res.screenFacingText, '正侧面，面朝画右');
    assert.equal(res.selectedWallImageUrl, '/media/wall_1_right.png');
  });

  await t.test('3. 主体面向纸人(p=3)时，正面反打(rel=180°)确定性映射到 1 号墙(向左转90度)', () => {
    const res = computeCameraProjection({
      subjectFacing: 3,
      relativeCameraAngleDeg: 180,
      shotSize: 'medium',
      spatialLayout: LAYOUT,
      spatialImages: WALL_IMAGES,
    });
    assert.equal(res.targetWallIndex, 1);
    assert.equal(res.rotationInstruction, '将镜头向左旋转90度');
    assert.equal(res.screenFacingText, '正面朝镜头');
    assert.equal(res.selectedWallImageUrl, '/media/wall_1_right.png');
  });

  await t.test('4. 特写/近景(closeup)自动屏蔽墙面资源(includeWallAssets=false)', () => {
    const res = computeCameraProjection({
      subjectFacing: 0,
      relativeCameraAngleDeg: 90,
      shotSize: 'closeup',
      spatialLayout: LAYOUT,
      spatialImages: WALL_IMAGES,
    });
    assert.equal(res.includeWallAssets, false);
    assert.deepEqual(res.visibleWallIndices, []);
    assert.equal(res.selectedWallImageUrl, undefined);
    assert.equal(res.rotationInstruction, '');
  });
});
