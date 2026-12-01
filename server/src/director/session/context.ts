/**
 * director/session/context.ts
 * 会话态势与提案批准：
 * 1. approveProposal：把待审提案批准成两条对话消息并幂等落盘
 * 2. inspectSessionState：当前提案 / 联合制片计划 / 活跃任务 / 资产清单实体的提示词快照
 */

import { TaskStore } from '../../task-engine/task-store.js';
import { ProjectStore } from '../../project-store/ProjectStore.js';
import type { AgentSessionStore } from './session-store.js';
import type {
  ConversationMessage,
  ParsedIntentResult,
  SessionActionIntent,
} from '../types.js';

export function approveProposal<TIntent>(
  store: AgentSessionStore<TIntent>,
  proposalId: string,
  resolveIntent: () => SessionActionIntent
): ParsedIntentResult<TIntent> {
  const messages = store.getMessages();
  const existing = messages.find((message) => message.metadata?.approvedProposalId === proposalId);
  if (existing) return { cleanText: existing.content, intent: existing.proposal || null, messageId: existing.id };

  const pending = [...messages].reverse().find((message) => message.proposal && !message.proposalResolved);
  if (!pending || pending.id !== proposalId) {
    throw new Error('该提案已失效，请刷新对话查看当前待审方案');
  }
  const intent = resolveIntent();
  if (intent?.action !== 'approve') {
    throw new Error(intent?.reply || '该提案无法批准，请检查目标资产');
  }

  pending.proposalResolved = true;
  const createdAt = new Date().toISOString();
  const focusTags = {
    ...(pending.clipId ? { clipId: pending.clipId } : {}),
  };
  const userMessage: ConversationMessage<TIntent> = {
    id: `msg_user_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    role: 'user',
    content: '同意',
    createdAt,
    ...focusTags,
  };
  const assistantMessage: ConversationMessage<TIntent> = {
    id: `msg_assistant_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    role: 'assistant',
    content: `已确认【${intent.title}】，开始执行。`,
    createdAt,
    ...focusTags,
    proposal: intent as TIntent,
    proposalResolved: true,
    metadata: { approvedProposalId: proposalId },
  };
  messages.push(userMessage, assistantMessage);
  store.writeMessages(messages);
  return {
    cleanText: assistantMessage.content,
    intent: intent as TIntent,
    messageId: assistantMessage.id,
    ...(pending.clipId ? { clipId: pending.clipId } : {}),
  };
}

export interface InspectSessionStateOptions {
  projectId: string;
  sessionId: string;
  messages: ConversationMessage[];
}

/** 资产清单里的实体名单：让意图轮看得见真实名字，定妆范围就能直接填名字而不是猜层级 */
function renderEntityRoster(projectId: string): string {
  const entities = ProjectStore.getInstance().getArtifact<any>(projectId, 'lookdev_entities') || {};
  const groups: Array<[string, any[]]> = [
    ['角色', Array.isArray(entities.characters) ? entities.characters : []],
    ['场景', Array.isArray(entities.locations) ? entities.locations : []],
    ['道具', Array.isArray(entities.items) ? entities.items : []],
  ];
  const lines = groups
    .map(([kind, list]) => {
      if (list.length === 0) return '';
      return `${kind}: ${list
        .map((item) => {
          const id = item.characterId || item.locationId || item.itemId || item.id || '';
          const importance = item.importance ? `/${item.importance}` : '';
          return `${item.name || id}${importance}`;
        })
        .join('、')}`;
    })
    .filter(Boolean);
  return lines.length > 0 ? lines.join('；') : '（资产清单尚未提取）';
}

export function inspectSessionState(options: InspectSessionStateOptions): string {
  const { projectId, sessionId, messages } = options;

  const lastPending = [...messages].reverse().find((m) => m.proposal && !m.proposalResolved);
  const pendingProposal = lastPending?.proposal as any;
  const pendingLine = pendingProposal
    ? (() => {
        const title = pendingProposal.title || pendingProposal.tool || '待审方案';
        const summaryObj =
          Array.isArray(pendingProposal.operations) && pendingProposal.operations.length > 0
            ? {
                planScope: pendingProposal.planScope,
                operations: pendingProposal.operations.map((op: any) => ({
                  tool: op.tool,
                  title: op.title,
                  params: op.params,
                })),
              }
            : { tool: pendingProposal.tool, params: pendingProposal.params };
        // 快照要完整给到模型：创作者说“先只跑到 X”时，模型得看到原方案跑到哪才改得对
        const serialized = JSON.stringify(summaryObj);
        const snippet = serialized.length > 2000 ? `${serialized.slice(0, 2000)}...` : serialized;
        return `挂起待审【${title}】（创作者若发“同意/确认/开跑/好的”等纯肯定口令，必须且唯一调用 action: "approve" 授权开跑，严禁重复出卡；若同意执行但要缩小范围，用 action: "approve" 并在 planScope 里写明新范围） | 参数快照: ${snippet}`;
      })()
    : '无';

  const sessionTasks = TaskStore.getInstance()
    .getTasksByProject(projectId)
    .filter((task) => (task.input as any)?.__chatContext?.sessionId === sessionId);
  const activeTask = sessionTasks.find((t) => t.status === 'running' || t.status === 'pending');
  const failedTask = sessionTasks.find((t) => t.status === 'failed');

  const activeLine = activeTask
    ? `运行中 [${activeTask.toolName}] (进度: ${activeTask.progress?.percent || 0}%)`
    : '无';
  const failedLine = failedTask
    ? (() => {
        const { __chatContext: _c, __idempotencyKey: _k, ...cleanInput } = (failedTask.input || {}) as any;
        const serialized = JSON.stringify(cleanInput);
        const snippet = serialized.length > 300 ? `${serialized.slice(0, 300)}...` : serialized;
        return `失败 [${failedTask.toolName}] (错误: "${failedTask.error || '未知'}" | 入参: ${snippet})`;
      })()
    : '无';

  const latestMasterPlan = [...messages]
    .reverse()
    .find((m) => m.metadata?.masterPlan && Array.isArray(m.planSteps) && m.planSteps.length > 0);
  const masterPlanLine = latestMasterPlan
    ? (() => {
        const steps = latestMasterPlan.planSteps!;
        const phaseMap = new Map<string, { title: string; total: number; done: number; running: number }>();
        for (const s of steps) {
          const pid = s.phaseId || 'other';
          const ptitle = s.phaseTitle || pid;
          const entry = phaseMap.get(pid) || { title: ptitle, total: 0, done: 0, running: 0 };
          entry.total++;
          if (s.status === 'completed') entry.done++;
          if (s.status === 'running') entry.running++;
          phaseMap.set(pid, entry);
        }
        const phaseSummary = Array.from(phaseMap.values())
          .map((p) => `${p.title}(${p.done}/${p.total}${p.running > 0 ? ',进行中' : ''})`)
          .join(' → ');
        const stateTag = latestMasterPlan.metadata?.masterPlanPaused
          ? '已暂停'
          : latestMasterPlan.taskStatus === 'completed'
          ? '已全部完成'
          : '执行中';
        return `[${stateTag}] ${phaseSummary}`;
      })()
    : '无';

  return `### 【当前会话提案与任务状态】
- 待审提案：${pendingLine}
- 联合制片计划：${masterPlanLine}
- 活跃任务：${activeLine}
- 最近失败任务：${failedLine}
- 资产清单实体：${renderEntityRoster(projectId)}`;
}
