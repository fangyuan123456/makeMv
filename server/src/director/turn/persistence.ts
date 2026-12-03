/**
 * director/turn/persistence.ts
 * 流式结果落库：复盘回写、提案卡片落库、批准时关闭旧卡，以及复盘续跑的阶段骨架合并。
 * 会话读写通过注入的 store 完成，本模块不持有 Agent 实例。
 */

import { stageIndexOfPhase } from '../plan/pipeline-catalog.js';
import { hydratePlanSteps } from '../plan/plan-steps.js';
import type { ConversationMessage, ParsedIntentResult } from '../types.js';

export interface PersistenceStore<TIntent> {
  getMessages(): ConversationMessage<TIntent>[];
  updateMessage(messageId: string, patch: Partial<ConversationMessage<TIntent>>): void;
  appendMessage(
    record: Partial<ConversationMessage<TIntent>> & { role: 'user' | 'assistant' | 'system'; content: string }
  ): ConversationMessage<TIntent>;
}

export interface PersistOutcomeOptions<TIntent = any> {
  targetMessageId?: string;
  focusTagFields: Partial<ConversationMessage<TIntent>>;
  pendingProposalId: string | null;
}

export function persistStreamOutcome<TIntent>(
  parsed: ParsedIntentResult<TIntent>,
  opts: PersistOutcomeOptions<TIntent>,
  store: PersistenceStore<TIntent>
): void {
  const action = (parsed.intent as any)?.action;
  if (opts.targetMessageId) {
    const existingMessages = store.getMessages();
    let target = existingMessages.find((m) => m.id === opts.targetMessageId);
    if (!target && opts.targetMessageId.startsWith('msg_task_')) {
      const tid = opts.targetMessageId.replace(/^msg_task_/, '');
      target = existingMessages.find((m) => m.taskId === tid);
    }
    if (!target) {
      target = existingMessages.find((m) => m.taskId === opts.targetMessageId);
    }
    if (!target) throw new Error(`未找到复盘目标消息: ${opts.targetMessageId}`);
    const isPlanMessage = Array.isArray(target.planSteps) && target.planSteps.length > 0;
    const singleStatus = target.taskStatus === 'failed' || target.taskStatus === 'cancelled'
      ? target.taskStatus
      : 'completed';
    store.updateMessage(target.id, {
      postSummarySpeech: parsed.cleanText,
      ...(target.content ? {} : { content: parsed.cleanText }),
      ...(isPlanMessage
        ? {}
        : {
            taskStatus: singleStatus,
            ...(singleStatus === 'completed' ? { taskProgress: { percent: 100, message: '推演完成' } } : {}),
          }),
      metadata: { ...target.metadata, summaryStatus: 'completed' },
    });
    parsed.messageId = target.id;

    if (action === 'propose') {
      let enrichedProposal = parsed.intent as any;
      if (isPlanMessage && target.metadata?.masterPlan && enrichedProposal) {
        const prevScope = target.metadata.planScope;
        const prevPhases = Array.isArray(target.metadata.planPhases) ? target.metadata.planPhases : [];
        const hydratedSteps = hydratePlanSteps(target.planSteps || [], Boolean(target.metadata?.masterPlanStopped));
        const completedPhaseIds = new Set(
          prevPhases
            .filter((p: any) => {
              const pSteps = hydratedSteps.filter((s) => s.phaseId === p.phaseId);
              return pSteps.length > 0 && pSteps.every((s) => s.status === 'completed');
            })
            .map((p: any) => p.phaseId)
        );
        const remainingPhases = prevPhases.filter((p: any) => !completedPhaseIds.has(p.phaseId));
        const newPhases = Array.isArray(enrichedProposal.planPhases) ? enrichedProposal.planPhases : [];
        const newScope = enrichedProposal.planScope || {};
        const prevEndRank = prevScope?.endPhase ? stageIndexOfPhase(`phase_${prevScope.endPhase}`) : -1;
        const newEndRank = newScope?.endPhase ? stageIndexOfPhase(`phase_${newScope.endPhase}`) : -1;
        // 仅当旧计划目标严格在新提案下游（即旧计划尚未跑完中断后接续剩余阶段）时，才补挂剩余阶段骨架与更远 endPhase；
        // 严禁把上一阶段的 targetEntities / targetShotIds / targetClipIds 等局部窄过滤无脑拷贝到新阶段提案上，
        // 也严禁把 endPhase 往回覆写（例如旧计划停在 lookdev，却覆写新分镜提案的 storyboard）。
        const shouldExtendEndPhase = prevEndRank > newEndRank && remainingPhases.length > 0;
        const existingIds = new Set(newPhases.map((p: any) => p.phaseId));
        const mergedPhases = shouldExtendEndPhase
          ? [
              ...newPhases,
              ...remainingPhases.filter((p: any) => !existingIds.has(p.phaseId)),
            ]
          : newPhases;
        enrichedProposal = {
          ...enrichedProposal,
          ...(shouldExtendEndPhase
            ? {
                planScope: {
                  ...newScope,
                  endPhase: prevScope.endPhase,
                },
              }
            : {}),
          ...(mergedPhases.length > 0 ? { planPhases: mergedPhases } : {}),
        };
        parsed.intent = enrichedProposal;
      }
      const cleanMetadata: Record<string, any> = { ...(target.metadata || {}), summaryStatus: 'completed' };
      delete cleanMetadata.approvedProposalId;
      store.updateMessage(target.id, {
        proposal: parsed.intent || undefined,
        proposalResolved: false,
        metadata: cleanMetadata,
      });
    }
    return;
  }

  const isApprove = action === 'approve';
  const savedEntry = store.appendMessage({
    role: 'assistant',
    content: parsed.cleanText,
    ...opts.focusTagFields,
    leadInSpeech: isApprove ? parsed.cleanText : undefined,
    proposal: parsed.intent || undefined,
    proposalResolved: isApprove,
    ...(isApprove && opts.pendingProposalId ? { metadata: { approvedProposalId: opts.pendingProposalId } } : {}),
  });
  if (isApprove && opts.pendingProposalId) {
    store.updateMessage(opts.pendingProposalId, { proposalResolved: true });
  }
  parsed.messageId = savedEntry.id;
}
