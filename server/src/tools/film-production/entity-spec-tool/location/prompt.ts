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
   - 一整段纯中文正向可见描述（不输出小标题或标号），材质、色彩与光影服从创作者和项目艺术风格，空间几何方位交给下方 spatialLayout，不在 promptZh 里重复；
   - 描写范式：置身目标空间主体内部的广角建立视角（室内机位在室内主体区域内，室外机位在室外场地内，不隔门框外窥） -> 空间开间格局与核心焦点地标 -> PBR 真实物理材质（老木开裂、夯土斑驳、纸帛纤维漫反射、石板青苔） -> 主导冷暖光影氛围（如冷月光与烛火昏黄对撞，阴翳层次深沉）；
   - 纯视觉可画描写：将气味、声音、温度等非视觉词全部转化为可见视觉特征（如潮湿水渍、墙面霉斑、微弱薄雾与浮尘）；
   - 纯空间无生物实体，案几台面整洁中立（不含人物与手持道具）；
2. spatialLayout（三维空间构造蓝图 · 纯文本单字段 · 专供下游分镜镜头拍摄调度，严格 100~150 汉字）：
   - 按以下 5 大槽位标签连贯输出，只用画左/画右/前后相对方位（不用东南西北）；**只描述场景常驻、固定的物理建筑结构与固定陈设，不写入某场戏才出现的一次性剧情事件、临时侵入物或非固定动效光影**：
     【入场路径】：...（主入口默认位于机位正后方/核心地标对面，正视地标时不入画、拍入场需切反打；生图阶段会剔除本槽位，故本应在画内可见墙面的门必须同时写入【画左立面】或【画右立面】确保图内真实画出）
     【核心地标】：...（正对入口视线主轴的焦点建筑、老槐树、石碑、神龛或正中案台；周边按真实人体使用动线留出开阔表演空间，不将坐具或垫物塞入桌底等无法使用的死角）
     【画左立面】：...（正视地标时，画左侧的固定阻隔物、建筑墙面、门窗通道、斜坡或土坑）
     【画右立面】：...（正视地标时，画右侧的固定阻隔物、残垣断壁、植被或门窗通道）
     【背景阻隔】：...（地标后方深处的远景阻隔、绝壁、密林、天际线或后墙，以及顶空天光光影）
   - 本字段与 promptZh 一起用于场景定妆生图，并供后续分镜调度；地标和入口关系需一致，promptZh 不重复整段蓝图；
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
3. spatialLayout（100~150 汉字）：常驻静态三维空间蓝图（不写入一次性剧情事件或临时侵入物件），按【入场路径】、【核心地标】、【画左立面】、【画右立面】、【背景阻隔】5 大标签收束输出，只用画左/画右/前后相对方位（不用东南西北）；主入口默认位于机位正后方（正视地标时不入画），若门在可见侧墙则同步写入【画左立面】或【画右立面】保持图文一致；
4. 输出严格符合 LocationSpecSchema 的 JSON。`;
}
