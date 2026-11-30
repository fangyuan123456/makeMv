/**
 * director/director-intent-gate.ts
 * turn 级意图门禁：系统复盘拦截、并发快照比对、创作者明确作废旧卡。
 * 纯客观校验委托 DirectorIntentResolver；本模块只做「本轮上下文是否允许该动作」的判断。
 */

import { DirectorIntentResolver } from './intent.js';
import type { ConversationMessage, SubmittableToolSpec } from './types.js';
import type { TurnIntentContext } from './director-stream.js';

export interface IntentGateHost<TIntent> {
  projectId: string;
  sessionId: string;
  clipId?: string;
  getMessages(): ConversationMessage<TIntent>[];
  getIntentToolSpecs(): SubmittableToolSpec[];
  updateMessage(messageId: string, patch: Partial<ConversationMessage<TIntent>>): void;
}

export function resolveTurnIntent<TIntent>(
  args: any,
  turn: TurnIntentContext | undefined,
  host: IntentGateHost<TIntent>
): any {
  const messages = host.getMessages();
  const lastPendingMsg = [...messages].reverse().find((m) => m.proposal && !m.proposalResolved);
  const pendingProposal = lastPendingMsg?.proposal as any;
  const blocked = (reply: string) => ({ action: 'chat_only', title: '', params: {}, reply, replyOverride: true });
  if (turn?.isSystemTrigger) {
    if (args?.action === 'approve' || args?.action === 'modify' || args?.invalidatePendingProposal === true) {
      return blocked('自动复盘不改变待审方案，也不授权执行。已有任务结果保持不变。');
    }
    if (args?.action === 'propose' && (turn.pendingProposalId || lastPendingMsg)) {
      return blocked('已有待审方案，本次复盘不另建或替换卡片。已有任务结果保持不变。');
    }
  } else if (turn && (args?.action !== 'chat_only' || args?.invalidatePendingProposal === true)) {
    if ((lastPendingMsg?.id || null) !== turn.pendingProposalId ||
      (lastPendingMsg ? JSON.stringify(lastPendingMsg.proposal) : null) !== turn.pendingProposalSnapshot) {
      return blocked('待审方案已变化，本轮未批准或修改任何方案。请查看最新卡片后重新确认。');
    }
  }
  // 解析失败时不关旧卡：没有新方案顶上，旧方案必须还能被看到、被确认。
  // 真正出新方案（propose / modify）时由落库环节关闭旧卡，这里不提前关。
  const resolved = DirectorIntentResolver.resolve({
    args,
    projectId: host.projectId,
    specs: host.getIntentToolSpecs(),
    pendingProposal,
    clipId: host.clipId,
    sessionId: host.sessionId,
  });
  if (
    !turn?.isSystemTrigger &&
    lastPendingMsg &&
    args.action === 'chat_only' &&
    args.invalidatePendingProposal === true
  ) {
    // 创作者明确否定了旧方案但仍需澄清：旧方案不再可批
    host.updateMessage(lastPendingMsg.id, { proposalResolved: true });
    if (turn) {
      turn.pendingProposalId = null;
      turn.pendingProposalSnapshot = null;
    }
  }
  return resolved;
}
