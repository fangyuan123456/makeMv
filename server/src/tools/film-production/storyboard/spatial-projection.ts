/**
 * tools/film-production/storyboard/spatial-projection.ts
 * 确定性 3D 空间物理投影与 4 面墙资源索引计算器（纯数学计算，无文本正则猜测）
 *
 * 将 Step 1 语义提取出的：
 * - subjectFacing (主体朝向空间索引 p: 0=前, 1=右, 2=后, 3=左)
 * - relativeCameraAngleDeg (机位相对主体角度 [0, 360): 0=背后同向, 90=正右侧拍, 180=正面反打, 270=正左侧拍)
 * - shotSize (景别: closeup / medium / wide)
 * 确定性换算为：
 * - 绝对墙面索引 targetWallIndex / leftWallIndex / rightWallIndex / behindCameraIndex
 * - 景别可见性掩码 includeWallAssets (特写/近景裁掉墙面，中景只留正前背景，全景才带左右边缘)
 * - 对应的 4 面墙图片资源 selectedWallImageUrl (如有 spatialImages[0..3])
 */

export type DirectionIndex = 0 | 1 | 2 | 3;
export type ShotFramingClass = 'closeup' | 'medium' | 'wide';

export interface CameraProjectionInput {
  /** 被拍主体/人物面向的空间索引 p (0=前, 1=右, 2=后, 3=左) */
  subjectFacing: DirectionIndex;
  /** 机位相对于被拍主体的角度 [0, 360)：0=背后同向, 90=正右侧拍, 180=正面反打, 270=正左侧拍 */
  relativeCameraAngleDeg: number;
  /** 景别分级：closeup=特写/近景, medium=中景/中近景, wide=全景/广角 */
  shotSize: ShotFramingClass;
  /** 顺时针 4 方位空间描述数组 [0:前, 1:右, 2:后, 3:左] */
  spatialLayout?: string[] | null;
  /** 可选 4 面墙定妆图数组 [0:前, 1:右, 2:后, 3:左] */
  spatialImages?: string[] | null;
}

export interface CameraProjectionResult {
  subjectFacing: DirectionIndex;
  relativeCameraAngleDeg: number;
  shotSize: ShotFramingClass;
  /** 绝对机位看向浮点索引 [0, 4)，如 2.5 表示 dirs[2] 与 dirs[3] 之间 */
  absoluteLookFloat: number;
  /** 主背景墙索引 (0..3) */
  targetWallIndex: DirectionIndex;
  /** 画面左侧墙索引 (0..3) */
  leftWallIndex: DirectionIndex;
  /** 画面右侧墙索引 (0..3) */
  rightWallIndex: DirectionIndex;
  /** 摄影机背后墙索引 (0..3，严禁入画) */
  behindCameraIndex: DirectionIndex;
  /** 特写/近景时为 false，中景/全景为 true */
  includeWallAssets: boolean;
  /** 当前景别下实际允许入画的墙面索引列表 */
  visibleWallIndices: DirectionIndex[];
  /** 当前景别下实际允许入画的墙面描述文本 */
  visibleWallDescriptions: Array<{ index: DirectionIndex; role: 'center' | 'left' | 'right'; text: string }>;
  /** 选中的对应墙面定妆图（仅当 includeWallAssets=true 且 spatialImages[targetWallIndex] 非空时返回） */
  selectedWallImageUrl?: string;
  /** 人物在画面中的朝向描述（面朝画右 / 面朝画左 / 正面朝镜头 / 背对镜头等） */
  screenFacingText: string;
  /** 相对 0° 空间原图的绝对镜头旋转指令（仅由 targetWallIndex 决定） */
  rotationInstruction: string;
  /** 机位主光源方向提示（纯几何方向，不硬编码色温） */
  lightDirectionHint: string;
}

function norm4(v: number): number {
  return ((v % 4) + 4) % 4;
}

function toDirIndex(v: number): DirectionIndex {
  return (Math.round(norm4(v)) % 4) as DirectionIndex;
}

/**
 * 确定性 3D 空间物理投影计算
 */
export function computeCameraProjection(input: CameraProjectionInput): CameraProjectionResult {
  const relDeg = ((input.relativeCameraAngleDeg % 360) + 360) % 360;
  // 顺时针空间 [0:前, 1:右, 2:后, 3:左]：
  // 从主体右侧(+90°)拍过去，镜头看向主体左侧，即索引减 1；反打(+180°)减 2；左侧(+270°)减 3
  const absFloat = norm4(input.subjectFacing - relDeg / 90);
  const targetWallIndex = toDirIndex(absFloat);
  const leftWallIndex = toDirIndex(targetWallIndex - 1);
  const rightWallIndex = toDirIndex(targetWallIndex + 1);
  const behindCameraIndex = toDirIndex(targetWallIndex + 2);

  const includeWallAssets = input.shotSize !== 'closeup';

  let visibleWallIndices: DirectionIndex[] = [];
  if (includeWallAssets) {
    if (input.shotSize === 'wide') {
      visibleWallIndices = [leftWallIndex, targetWallIndex, rightWallIndex];
    } else if (targetWallIndex === 2) {
      // 180° 正反打中景：为对抗 0° 原图左右惯性，保留左右边缘虚化参考
      visibleWallIndices = [targetWallIndex, leftWallIndex, rightWallIndex];
    } else {
      visibleWallIndices = [targetWallIndex];
    }
  }

  const layoutArr = Array.isArray(input.spatialLayout) && input.spatialLayout.length === 4
    ? input.spatialLayout
    : null;

  const visibleWallDescriptions = visibleWallIndices.map((idx) => {
    const role: 'center' | 'left' | 'right' =
      idx === targetWallIndex ? 'center' : idx === leftWallIndex ? 'left' : 'right';
    return {
      index: idx,
      role,
      text: layoutArr ? String(layoutArr[idx] || '').trim() : '',
    };
  });

  const selectedWallImageUrl =
    includeWallAssets &&
    Array.isArray(input.spatialImages) &&
    input.spatialImages.length === 4 &&
    input.spatialImages[targetWallIndex]
      ? input.spatialImages[targetWallIndex]
      : undefined;

  // 人物相对画面朝向仅由相对机位角决定
  let screenFacingText = '正面朝镜头';
  if (relDeg >= 337.5 || relDeg < 22.5) {
    screenFacingText = '背对镜头';
  } else if (relDeg >= 22.5 && relDeg < 67.5) {
    screenFacingText = '侧背朝画右前方';
  } else if (relDeg >= 67.5 && relDeg < 112.5) {
    screenFacingText = '正侧面，面朝画右';
  } else if (relDeg >= 112.5 && relDeg < 157.5) {
    screenFacingText = '正面偏右、面向镜头右前方';
  } else if (relDeg >= 157.5 && relDeg < 202.5) {
    screenFacingText = '正面朝镜头';
  } else if (relDeg >= 202.5 && relDeg < 247.5) {
    screenFacingText = '正面偏左、面向镜头左前方';
  } else if (relDeg >= 247.5 && relDeg < 292.5) {
    screenFacingText = '正侧面，面朝画左';
  } else {
    screenFacingText = '侧背朝画左前方';
  }

  // 相对 0° 原图的旋转指令严格由绝对索引 targetWallIndex 决定（特写不带墙面旋转指令）
  let rotationInstruction = input.shotSize === 'closeup' ? '' : '正面平视';
  if (input.shotSize !== 'closeup') {
    if (targetWallIndex === 1) {
      rotationInstruction = '将镜头向左旋转90度';
    } else if (targetWallIndex === 2) {
      rotationInstruction = '正面反打，与参考图左右完全镜像对调';
    } else if (targetWallIndex === 3) {
      rotationInstruction = '将镜头向右旋转90度';
    }
  }

  // 主光源通常来自 0° 核心地标侧，按绝对机位换算纯几何光位
  let lightDirectionHint = '主光从正前方照亮';
  if (targetWallIndex === 1) {
    lightDirectionHint = '主光从画外左侧照亮';
  } else if (targetWallIndex === 2) {
    lightDirectionHint = '主光从画外前侧照亮';
  } else if (targetWallIndex === 3) {
    lightDirectionHint = '主光从画外右侧照亮';
  }

  return {
    subjectFacing: input.subjectFacing,
    relativeCameraAngleDeg: relDeg,
    shotSize: input.shotSize,
    absoluteLookFloat: absFloat,
    targetWallIndex,
    leftWallIndex,
    rightWallIndex,
    behindCameraIndex,
    includeWallAssets,
    visibleWallIndices,
    visibleWallDescriptions,
    selectedWallImageUrl,
    screenFacingText,
    rotationInstruction,
    lightDirectionHint,
  };
}
