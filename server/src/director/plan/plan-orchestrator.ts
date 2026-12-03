/**
 * director/plan/plan-orchestrator.ts
 * 联合制片计划对外统一门面（Facade）：
 * 实际实现按正交职责拆分为 plan-lifecycle.ts（生命周期与事件驱动）与 plan-expander.ts（阶段展开与串行波次派发）。
 */

export { resolveTargetClipIds } from './plan-expander.js';
export {
  type IntentDispatchSession,
  buildTrailingPhasePlaceholders,
  dispatchApprovedIntent,
  advanceMasterPlanIfNeeded,
  pauseMasterPlan,
  pauseActiveMasterPlanForProject,
  resumeMasterPlan,
} from './plan-lifecycle.js';
