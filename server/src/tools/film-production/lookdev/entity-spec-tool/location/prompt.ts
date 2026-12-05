/**
 * tools/film-production/entity-spec-tool/location/prompt.ts
 * 场景空间与美术置景规格推演提示词体系 (Location Spec Prompt SSOT)
 */

export function buildLocationSpecPrompt(params: {
  name: string;
  roleOrBrief?: string;
  instruction?: string;
  storyMarkdown: string;
  prd?: any;
  artStyle?: string;
  existingSpec?: any;
  knownCharacters?: string[];
  knownItems?: string[];
}): string {
  const { name, roleOrBrief, instruction, storyMarkdown, prd, artStyle, existingSpec, knownCharacters, knownItems } = params;

  const charactersExcludeText = knownCharacters && knownCharacters.length > 0
    ? `全剧已声明角色清单（场景空间绝对互斥）：${knownCharacters.join('、')}\n`
    : '';
  const itemsExcludeText = knownItems && knownItems.length > 0
    ? `全剧已声明独立道具清单（案几台面绝对互斥）：${knownItems.join('、')}\n`
    : '';

  return `你是一名享誉国际的顶级电影美术总监与置景大师（Production Designer）。
请聚焦于全剧中指定的唯一目标场景，结合剧本中该场景的戏剧冲突、空间方位、世界观与创作者意见，推演其专业级视觉置景规格（Location Lookdev Spec）：

目标场景：${name}
${roleOrBrief ? `空间定位：${roleOrBrief}\n` : ''}${artStyle ? `全剧艺术风格：${artStyle}\n` : ''}${charactersExcludeText}${itemsExcludeText}创作者指导意见：
${instruction || '请结合剧本世界观与场景定位，精细化推演其空间进深透视、核心地标置景、物理材质肌理与主导冷暖光影'}

${existingSpec ? `既有视觉设定参考：\n\`\`\`json\n${JSON.stringify(existingSpec, null, 2)}\n\`\`\`\n` : ''}剧本上下文参考：
\`\`\`markdown
${storyMarkdown || '参照剧本世界观'}
\`\`\`
${prd ? `策划案大纲参考：\n\`\`\`json\n${JSON.stringify(prd, null, 2)}\n\`\`\`\n` : ''}
执行规范与字段正交解耦公理（生图词与空间蓝图绝对分离，零硬编码）：
1. promptZh（场景空镜概念生图词 · 专供场景定妆出图 · 严格 100~130 汉字）：
   - 一整段纯中文正向可见描述（不输出小标题或标号，严禁空间坐标与方位结构），材质、色彩与光影服从创作者和项目艺术风格，空间几何方位交给下方 spatialLayout，不在 promptZh 里重复；
   - 描写范式：置身目标空间主体内部的广角建立视角（室内机位在室内主体区域内，室外机位在室外场地内，不隔门框外窥） -> 空间开间格局与核心焦点地标 -> PBR 真实物理材质（老木开裂、夯土斑驳、纸帛纤维漫反射、石板青苔） -> 主导冷暖光影氛围（如冷月光与烛火昏黄对撞，阴翳层次深沉）；
   - 纯视觉可画描写：将气味、声音、温度等非视觉词全部转化为可见视觉特征（如潮湿水渍、墙面霉斑、微弱薄雾与浮尘）；
   - 纯空间无生物实体，案几台面整洁中立（不含人物与手持道具）；
2. spatialLayout（三维空间顺时针 4 方位数组 · 固定 4 元字符串数组 · 专供场景出图与下游分镜 3D 坐标查表）：
   - **必须严格输出长度为 4 的 JSON 字符串数组** \`[前方(0°), 右侧(90°), 后方(180°), 左侧(270°)]\`，只描述场景常驻、固定的物理建筑结构与固定陈设（不写入一次性剧情事件或临时侵入物）：
     - \`[0] 前方（0° 核心地标 / 默认定妆图正视方向）\`：正对入口视线主轴的焦点建筑、主桌、神龛、老槐树或背景后墙与顶空光影（周边留出合理表演动线）；
     - \`[1] 右侧（90° 右翼立面）\`：正视 \`[0]\` 时，画面右侧的固定阻隔物、墙面陈设、案几或侧门窗；
     - \`[2] 后方（180° 入口 / 机位背后）\`：正视 \`[0]\` 时位于摄影机背后的主入口门扉、来路通道或后墙（默认拍 \`[0]\` 定妆图时不入画，供下游反打/180° 机位查表）；
     - \`[3] 左侧（270° 左翼立面）\`：正视 \`[0]\` 时，画面左侧的固定阻隔物、墙面陈设或侧门窗；
   - 默认场景定妆图只拍 \`[0]\`（前）+ \`[3]\`（左）+ \`[1]\`（右）；promptZh 不重复 4 方位数组；
3. atmosphere：场景空间氛围意境提炼（10~25字）；
4. appearanceSummary：场景物理外观极简概括（20~40字）；
5. 输出严格符合 LocationSpecSchema 的 JSON。`;
}

export function buildLocationSpecModifyPrompt(params: {
  name: string;
  existingSpec: any;
  instruction: string;
  artStyle?: string;
  storyMarkdown?: string;
  knownCharacters?: string[];
  knownItems?: string[];
}): string {
  const { name, existingSpec, instruction, artStyle, storyMarkdown, knownCharacters, knownItems } = params;

  const charactersExcludeText = knownCharacters && knownCharacters.length > 0
    ? `全剧已声明角色清单（场景空间互斥）：${knownCharacters.join('、')}\n`
    : '';
  const itemsExcludeText = knownItems && knownItems.length > 0
    ? `全剧已声明独立道具清单（案几台面互斥）：${knownItems.join('、')}\n`
    : '';

  return `你是一名享誉国际的顶级电影美术总监与置景大师（Production Designer）。
创作者对既有的场景【${name}】视觉设定提出了定向微调意见，请在严格保留原有空间核心特征的前提下进行增量融合优化：

目标场景：${name}
${artStyle ? `视觉风格：${artStyle}\n` : ''}${charactersExcludeText}${itemsExcludeText}既有场景视觉设定（基准底稿）：
\`\`\`json
${JSON.stringify(existingSpec || {}, null, 2)}
\`\`\`

创作者微调意见：
${instruction}

${storyMarkdown ? `剧本上下文参考：\n\`\`\`markdown\n${storyMarkdown}\n\`\`\`\n` : ''}
修改铁律：
1. 增量继承：未提及的核心建筑特征与空间关系必须无损保留；
2. promptZh（100~130 汉字）：置身目标空间主体内部广角取景，纯正面可见材质与光影描述，不写小标题与方位结构；
3. spatialLayout（长度固定为 4 的顺时针字符串数组 [前方(0°), 右侧(90°), 后方(180°), 左侧(270°)]）：常驻静态三维空间数组（不写入一次性剧情事件或临时侵入物件）；[0] 为默认定妆正视核心地标与背景、[1] 为右侧立面、[2] 为机位背后入口/后墙、[3] 为左侧立面；
4. 输出严格符合 LocationSpecSchema 的 JSON。`;
}
