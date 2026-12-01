import { taskStore } from '../task-engine/task-store.js';
import type { TaskRecord } from '../task-engine/types.js';
/**
 * agents/runtime/runner-helpers.ts
 * AgentRunner 内部运行辅助深模块：
 * 1. approveProposal：提案批准与幂等落盘
 * 2. inspectSessionState：当前会话提案与关联任务态势巡检
 * 3. mergeStreamedAndToolReply / sanitizeAssistantSpeech：流式对白合并与净化
 * 4. renderViewportContextSection：实时视口焦点与多模态视觉上下文渲染
 */

import { TaskStore } from '../task-engine/task-store.js';
import { ProjectStore } from '../project-store/ProjectStore.js';
import { config } from '../utils/config.js';
import {
  perceiveVisualContext,
  type ResolvedVisionImage,
} from '../llm/vision-perception.js';
import type { AgentSessionStore } from './session-store.js';
import type {
  AgentFocusContext,
  ConversationMessage,
  ParsedIntentResult,
  SessionActionIntent,
} from './types.js';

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
  const routeTags = {
    ...(pending.routedAgent ? { routedAgent: pending.routedAgent } : {}),
    ...(pending.clipId ? { clipId: pending.clipId } : {}),
  };
  const userMessage: ConversationMessage<TIntent> = {
    id: `msg_user_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    role: 'user',
    content: '同意',
    createdAt,
    ...routeTags,
  };
  const assistantMessage: ConversationMessage<TIntent> = {
    id: `msg_assistant_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    role: 'assistant',
    content: `已确认【${intent.title}】，开始执行。`,
    createdAt,
    ...routeTags,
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
    ...(pending.routedAgent ? { routedAgent: pending.routedAgent } : {}),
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

export interface MergeStreamedParams {
  streamedOutputSource: 'text' | 'tool' | null;
  fullRawText: string;
  streamedReplyText: string;
  toolReply: string;
}

export interface MergeStreamedResult {
  finalText: string;
  appendChunk: string;
}

export function mergeStreamedAndToolReply(params: MergeStreamedParams): MergeStreamedResult {
  const raw = params.fullRawText.trim();
  const reply = (params.toolReply || params.streamedReplyText || '').trim();

  if (params.streamedOutputSource === 'tool') {
    const finalText = reply || raw;
    const streamed = params.streamedReplyText;
    const appendChunk =
      finalText && streamed && finalText.startsWith(streamed) && finalText.length > streamed.length
        ? finalText.slice(streamed.length)
        : '';
    return { finalText, appendChunk };
  }

  if (params.streamedOutputSource === 'text') {
    if (!reply || reply === raw || raw.includes(reply)) {
      return { finalText: raw, appendChunk: '' };
    }
    if (reply.startsWith(raw)) {
      return { finalText: reply, appendChunk: reply.slice(raw.length) };
    }
    const idx = reply.indexOf(raw);
    if (idx > 0) {
      return { finalText: reply, appendChunk: reply.slice(idx + raw.length) };
    }
    const separator = '\n\n';
    return { finalText: `${raw}${separator}${reply}`, appendChunk: `${separator}${reply}` };
  }

  const finalText = reply || raw;
  return { finalText, appendChunk: finalText };
}

export function sanitizeAssistantSpeech(text: string): string {
  if (!text) return '';
  return text
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/[（(]\s*注[：:]\s*未自动生成执行卡片[^\n）)]*[）)]/gi, '')
    .replace(/[（(]\s*注[：:]\s*缺少面向创作者说明[^\n）)]*[）)]/gi, '')
    .replace(/[（(]\s*注[：:]\s*已自动为您生成上述工序卡片[^\n）)]*[）)]/gi, '')
    .replace(/[（(]\s*系统提示[：:][^\n）)]*[）)]/gi, '')
    .replace(/<system_correction>[\s\S]*?<\/system_correction>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .trim();
}

export interface RenderViewportOptions {
  projectId: string;
  focus?: AgentFocusContext;
  userMessage?: string;
  attachments?: Array<{ url: string; name?: string }>;
  images?: ResolvedVisionImage[];
  extraDetails?: string[];
  abortSignal?: AbortSignal;
}

export async function renderViewportContextSection(options: RenderViewportOptions): Promise<string> {
  const { projectId, focus, userMessage, attachments = [], images: resolvedImages = [], extraDetails = [], abortSignal } = options;
  const hasLocation = Boolean(focus?.location?.trim());

  if (!hasLocation && attachments.length === 0 && resolvedImages.length === 0) return '';

  const lines: string[] = [];

  if (hasLocation && focus) {
    const targetDesc = focus.target
      ? `（当前聚焦: ${focus.target.label || focus.target.id}${focus.target.subview ? ` · ${focus.target.subview}` : ''} [${focus.target.kind}:${focus.target.id}]）`
      : '';
    lines.push(`- 创作者实时视口：${focus.location.trim()}${targetDesc}`);

    for (const line of extraDetails) {
      const trimmed = String(line || '').trim();
      if (!trimmed) continue;
      lines.push(trimmed.startsWith('- ') ? trimmed : `- ${trimmed}`);
    }
  }

  if (attachments.length > 0) {
    const attDesc = attachments
      .map((att, idx) => `附件${idx + 1}(${att.name || '图片'}, url: ${att.url})`)
      .join('、');
    lines.push(
      `- 创作者本轮发送图片：${attDesc}（可作为参考底图直接引用）`
    );
  }

  if (resolvedImages.length > 0 && !config.llm.supportsVision) {
    const visualObservation = await perceiveVisualContext({
      projectId,
      images: resolvedImages,
      userMessage,
      contextHint: focus?.location,
      abortSignal,
    });
    if (visualObservation) {
      const titles = resolvedImages
        .map((img, i) => `图${i + 1}${img.role ? `[${img.role}]` : ''}:${img.label}`)
        .join('、');
      lines.push(`- 实时画面观察（${titles}）：\n${visualObservation}`);
    }
  }

  return lines.join('\n');
}

/**
 * agents/runtime/task-health.ts
 * AI 导演全局任务健康感知中枢 (Task Health Snapshot SSOT)
 */


export interface TaskHealthSnapshot {
  runningCount: number;
  failedCount: number;
  completedCount: number;
  activeTasks: Array<{
    taskId: string;
    toolName: string;
    targetName?: string;
    targetKind?: string;
    progressPercent?: number;
    startedAt?: number;
  }>;
  failedTasks: Array<{
    taskId: string;
    toolName: string;
    targetName?: string;
    targetKind?: string;
    failureType?: string;
    error: string;
    attemptCount: number;
    failedAt?: number;
  }>;
  promptSummary: string;
}

function extractTargetInfo(task: TaskRecord): { targetName?: string; targetKind?: string } {
  const input = task.input || {};
  const targetKind = input.targetKind || (input.characterId ? 'character' : input.locationId ? 'location' : input.itemId ? 'item' : undefined);
  const targetName = input.name || input.characterName || input.shotId || input.targetId;
  return { targetName, targetKind };
}

/**
 * 为指定项目与工序提取任务健康状态快照
 */
export function getTaskHealthSnapshot(projectId: string, filterToolPrefix?: string): TaskHealthSnapshot {
  const allTasks = taskStore.getTasksByProject(projectId);

  // 过滤目标工具范围（可选）
  const tasks = filterToolPrefix
    ? allTasks.filter((t) => t.toolName.startsWith(filterToolPrefix))
    : allTasks;

  const activeList: TaskRecord[] = [];
  const failedMap = new Map<string, TaskRecord>(); // 实体/工具维度去重，取最新
  let completedCount = 0;

  for (const t of tasks) {
    if (t.status === 'running' || t.status === 'pending') {
      activeList.push(t);
    } else if (t.status === 'completed') {
      completedCount++;
    } else if (t.status === 'failed') {
      // 若该失败任务已被后续成功的重试任务替代，则不计入当前待自愈失败项
      const latest = taskStore.getLatestTask(t.taskId);
      if (latest && latest.status === 'completed') {
        continue;
      }
      const { targetName } = extractTargetInfo(t);
      const dedupKey = targetName ? `${t.toolName}:${targetName}` : t.taskId;
      if (!failedMap.has(dedupKey)) {
        failedMap.set(dedupKey, t);
      }
    }
  }

  const failedList = Array.from(failedMap.values());

  const activeTasks = activeList.map((t) => {
    const { targetName, targetKind } = extractTargetInfo(t);
    return {
      taskId: t.taskId,
      toolName: t.toolName,
      targetName,
      targetKind,
      progressPercent: t.progress?.percent,
      startedAt: t.startedAt || t.createdAt,
    };
  });

  const failedTasks = failedList.map((t) => {
    const { targetName, targetKind } = extractTargetInfo(t);
    return {
      taskId: t.taskId,
      toolName: t.toolName,
      targetName,
      targetKind,
      failureType: t.failureType || 'system_fault',
      error: t.error || '未知错误',
      attemptCount: (t.retryCount || 0) + 1,
      failedAt: t.completedAt || t.createdAt,
    };
  });

  // 组装注入 LLM Prompt 的直观结构化自然语言摘要
  let promptSummary = '';
  if (failedTasks.length > 0) {
    promptSummary += `\n【🚨 关键告警：当前项目存在 ${failedTasks.length} 项失败任务，需重点关注或向创作者提议重试】：\n`;
    for (const f of failedTasks) {
      const targetDesc = f.targetName ? `[${f.targetKind || '目标'}: ${f.targetName}] ` : '';
      promptSummary += `- ❌ ${targetDesc}工具: ${f.toolName} | 失败类型: ${f.failureType} | 原因: ${f.error} | (任务ID: ${f.taskId})\n`;
    }
    promptSummary += `【导演行动指引】：当创作者询问“有哪些失败”、“为什么卡住”或“帮我重试”时，必须准确列出上述失败实体与原因，并通过 emit_director_intent 主动发起包含失败目标的重新执行/重试提案！\n`;
  } else if (activeTasks.length > 0) {
    promptSummary += `\n【⚙️ 当前正在运行中的任务 (${activeTasks.length}项)】：\n`;
    for (const a of activeTasks) {
      const targetDesc = a.targetName ? `[${a.targetKind || '目标'}: ${a.targetName}] ` : '';
      promptSummary += `- ⏳ ${targetDesc}工具: ${a.toolName} (进度: ${a.progressPercent ?? 0}%)\n`;
    }
  } else {
    promptSummary += `\n【✅ 任务流水运行健康：当前无失败或阻塞中的任务】\n`;
  }

  return {
    runningCount: activeTasks.length,
    failedCount: failedTasks.length,
    completedCount,
    activeTasks,
    failedTasks,
    promptSummary,
  };
}
