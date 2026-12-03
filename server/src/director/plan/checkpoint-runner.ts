/**
 * director/checkpoint-runner.ts
 * 通用多轮意图续跑：计划到达当前检查点且仍有 followUps 时，自动再进一轮意图识别。
 * 检查点链由创作的一次授权产生，后续轮次由系统带最新上下文自动识别并直接派发，不再弹卡。
 */

import { AgentSessionStore } from '../session/session-store.js';
import type { ParsedIntentResult, PlanScope } from '../types.js';

export interface CheckpointDelegate {
  runCheckpointStream(params: {
    projectId: string;
    sessionId: string;
    messageId: string;
    message: string;
  }): Promise<ParsedIntentResult | null>;
}

let checkpointDelegate: CheckpointDelegate | null = null;

export function registerCheckpointDelegate(delegate: CheckpointDelegate): void {
  checkpointDelegate = delegate;
}

const checkpointsInFlight = new Set<string>();

function buildCheckpointPrompt(scope: PlanScope, currentStop?: string): string {
  const nextStop = scope.stopAfter || '';
  const remaining = scope.followUps || [];
  const remainingText = remaining.length > 0 ? remaining.join(' → ') : '（本轮为最后一站）';
  const resumeLine = currentStop
    ? `【检查点续跑】原计划停在检查点 ${currentStop}，该检查点已完成。创作者已一次性授权整条检查点链，本轮自动继续，无需再次确认。`
    : '【检查点续跑】上一检查点已完成，创作者已一次性授权整条检查点链，本轮自动继续，无需再次确认。';
  // 定妆这一站专门盯实体范围：上一轮拿不到名字才把停点提前，本轮必须落成真名
  const lookdevScopeLine =
    nextStop === 'film.lookdev'
      ? '资产清单已落盘：本轮 planScope.targetEntities 只填清单里的真实实体名（如“陈守义”），全量则留空。'
      : null;
  return [
    resumeLine,
    `本轮目标终点：endNode = "${nextStop}"；后续检查点：${remainingText}。`,
    `纵向范围沿用原计划：targetActs = ${JSON.stringify(scope.targetActs || [])}，targetClipIds = ${JSON.stringify(scope.targetClipIds || [])}；不要擅自扩大或缩小幕范围。`,
    ...(lookdevScopeLine ? [lookdevScopeLine] : []),
    '创作者若指定了“第几镜”，把该镜头真实 shotId 填入 planScope.targetShotIds；全量则留空。',
    '请直接调用 plan_pipeline(mode: "propose", endNode: "' + nextStop + '", planScope: {...}, title: "...", description: "...", reply: "...")：',
    '- 严禁手写 operations！只填 endNode 与 planScope，由系统确定性逐实体/逐镜展开所有具体步骤；',
    '- reply 只简短说明正在继续，不要说“请审阅授权”。',
  ].join('\n');
}

/** 计划停点处发现还有剩余检查点：返回 true 表示已交给下一轮意图识别 */
export async function runCheckpointFollowUp(
  projectId: string,
  sessionId: string,
  messageId: string,
  currentStop?: string
): Promise<boolean> {
  if (!checkpointDelegate) return false;
  const key = `${projectId}\0${sessionId}\0${messageId}`;
  if (checkpointsInFlight.has(key)) return false;

  const store = new AgentSessionStore(projectId, sessionId);
  const message = store.getMessages().find((item) => item.id === messageId);
  const scope = message?.metadata?.planScope as PlanScope | undefined;
  const nextStop = scope?.stopAfter;
  if (!message || !nextStop) return false;

  checkpointsInFlight.add(key);
  const markStatus = (status: 'running' | 'completed' | 'failed') => {
    const current = store.getMessages().find((item) => item.id === messageId);
    if (!current) return;
    store.updateMessage(messageId, {
      metadata: { ...current.metadata, followUpStatus: status },
    });
  };
  markStatus('running');
  try {
    const result = await checkpointDelegate.runCheckpointStream({
      projectId,
      sessionId,
      messageId,
      message: buildCheckpointPrompt(scope, currentStop),
    });
    const succeeded = Boolean(result?.intent);
    markStatus(succeeded ? 'completed' : 'failed');
    return succeeded;
  } catch (err: any) {
    markStatus('failed');
    console.error(`[CheckpointRunner] 续跑意图识别失败: ${err?.message || String(err)}`);
    return false;
  } finally {
    checkpointsInFlight.delete(key);
  }
}

/**
 * 重启 / 重新进入会话时恢复未收官的检查点链。
 * followUpStatus 为 pending / running / failed 的消息都重入：进程重启后内存去重集合已清空，
 * running 实际已中断；failed 也应再给一次机会。completed 的消息不再重入。
 */
export function recoverPendingCheckpoints(projectId: string, sessionId: string): void {
  if (!checkpointDelegate) return;
  const store = new AgentSessionStore(projectId, sessionId);
  for (const message of store.getMessages()) {
    const status = message.metadata?.followUpStatus;
    if (status !== 'pending' && status !== 'running' && status !== 'failed') continue;
    const scope = message.metadata?.planScope as PlanScope | undefined;
    if (!scope?.stopAfter) continue;
    void runCheckpointFollowUp(projectId, sessionId, message.id);
  }
}
