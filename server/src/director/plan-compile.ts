/**
 * director/plan-compile.ts
 * 有序计划数组的编译器：把意图给出的 plan[] 翻译成编排器既有契约 operations + planScope。
 *
 * 通用规则（与领域无关）：
 * 1. plan 是一串有序的「编号或名称」——工序名是路径节点，实体名/幕号是紧邻工序的作用域。
 * 2. 编排器本就按流水线目录从起点自动推进到停点，中间工序无需逐条派发。因此编译只取：
 *    - 首个工序 = 起点（operations 里唯一一步，避免多工序被并行派发、绕过阶段推进）；
 *    - 末个工序 = 停点（stopAfter），中间工序由编排器按目录补齐。
 * 3. 编号若对应「动态工序」（依赖尚未落盘的中间产物、要展开成多个子任务），
 *    展开由编排器现有的动态展开链负责——它会在产物落盘后逐项派发；编译器不复制这套细节。
 * 4. 末项若是数组 = 意图识别子数组：当前序列跑完后，系统带最新上下文自动进下一轮，
 *    编译成 planScope.followUps（停点队列），递归处理里面的工序名。
 *
 * 编译产物仍是 operations + planScope，下游编排器零改动——这是一层通用表达，不是新执行引擎。
 */

import type { PlanEntry, PlanScope } from './types.js';
import { isKnownStopTool } from './pipeline-catalog.js';

export interface CompiledPlan {
  operations: Array<{ tool: string; title: string; params: Record<string, any> }>;
  scope: PlanScope;
}

function isEntryArray(entry: PlanEntry): entry is PlanEntry[] {
  return Array.isArray(entry);
}

/** 幕号名称：S1 / 第1幕 / 第一幕 → 幕序号 */
function parseActNumber(name: string): number | undefined {
  const s = name.match(/^[sS](\d+)$/);
  if (s) return Number(s[1]);
  const zh = name.match(/^第\s*([0-9一二三四五六七八九十]+)\s*幕/);
  if (!zh) return undefined;
  const digits: Record<string, number> = {
    一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  };
  return digits[zh[1]] ?? (zh[1].match(/^\d+$/) ? Number(zh[1]) : undefined);
}

/** 作用域名称分流：幕号进 targetActs，其余（实体名/层级）进 targetEntities */
function applyScope(targets: string[], scope: PlanScope): void {
  const acts: number[] = [];
  const entities: string[] = [];
  for (const target of targets) {
    if (isKnownStopTool(target)) continue;
    const act = parseActNumber(target);
    if (act) acts.push(act);
    else entities.push(target);
  }
  if (acts.length) scope.targetActs = [...new Set([...(scope.targetActs || []), ...acts])];
  if (entities.length) scope.targetEntities = [...new Set([...(scope.targetEntities || []), ...entities])];
}

/** 子数组递归成停点队列：取其中所有工序名，按序作为后续检查点 */
function collectFollowUpStops(children: PlanEntry[]): string[] {
  const stops: string[] = [];
  for (const entry of children) {
    if (isEntryArray(entry)) stops.push(...collectFollowUpStops(entry));
    else if (isKnownStopTool(String(entry).trim())) stops.push(String(entry).trim());
  }
  return stops;
}

export function compilePlan(plan: PlanEntry[] | undefined): CompiledPlan | undefined {
  if (!Array.isArray(plan) || plan.length === 0) return undefined;

  const tools: string[] = [];
  const scopeNames: string[] = [];
  const followUpStops: string[] = [];

  for (const entry of plan) {
    if (isEntryArray(entry)) {
      followUpStops.push(...collectFollowUpStops(entry));
      continue;
    }
    const name = String(entry).trim();
    if (!name) continue;
    if (isKnownStopTool(name)) tools.push(name);
    else scopeNames.push(name);
  }
  if (tools.length === 0) return undefined;

  const startTool = tools[0];
  const stopTool = tools[tools.length - 1];
  // 用 stopAfter 交给我们自己的 normalize 折算成 endTool + endPhase，
  // 避免直接给 endTool 时 normalize 漏算 endPhase、导致方案卡阶段骨架不生成。
  const scope: PlanScope = { stopAfter: stopTool };
  applyScope(scopeNames, scope);
  if (followUpStops.length) scope.followUps = followUpStops;

  return {
    operations: [{ tool: startTool, title: startTool, params: {} }],
    scope,
  };
}
