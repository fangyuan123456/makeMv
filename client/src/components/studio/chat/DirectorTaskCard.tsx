/**
 * client/src/components/studio/chat/DirectorTaskCard.tsx
 * 全系统对话机器人统一任务推演卡片 (Director Task Card SSOT)
 *
 * 核心微内核架构：
 * 1. 结构与生命周期 100% 对齐故事总监标杆体系；
 * 2. 头部展示工序标识与动态进度徽标 (⏳ XX% · 推演中 / ✓ 已完成 (X.Xs) / ✕ 执行失败 / ⏹ 已取消)；
 * 3. 严格分层：前置授权对白在进度条上方，收官复盘总结在进度条/分割线下方；
 * 4. 实时流式打字与落盘持久化无缝承接；
 * 5. 失败态具备错误诊断与一键重试按钮。
 */

import React, { useMemo } from 'react';
import type { TaskRecord } from '../../../types/index.js';
import type {
  ConversationMessage,
  PlanStepArtifactRef,
} from '../../../lib/DirectorConversation.js';
import { PlanHierarchyTree } from './PlanHierarchyTree.js';
import { ProposalCard } from './ProposalCard.js';

export interface DirectorTaskCardProps {
  msg: ConversationMessage<any>;
  tasks?: TaskRecord[];
  displayPercent: number;
  streamingTargetId?: string | null;
  streamingAppendContent?: string;
  onRetry?: () => void;
  onRetryTask?: (taskId: string) => void;
  onCancelPlan?: (taskIds: string[]) => void;
  onNavigateArtifact?: (ref: PlanStepArtifactRef) => void;
  directorRoleName?: string;
  progressGradientClass?: string;
  onApproveProposal?: (messageId: string) => void;
  isApproving?: boolean;
  isStreaming?: boolean;
  isTaskRunning?: boolean;
  hideSpeech?: boolean;
  hideProposal?: boolean;
}

function inferArtifactRef(toolName?: string, params: Record<string, any> = {}): PlanStepArtifactRef | undefined {
  if (!toolName) return undefined;
  if (toolName.startsWith('planner.')) {
    return { tab: 'planner', label: '查看剧本与拓扑', targetKind: 'screenplay' };
  }
  if (
    toolName === 'film.asset_manifest' ||
    toolName === 'film.entity_spec' ||
    toolName === 'film.lookdev' ||
    toolName === 'film.image_upscale'
  ) {
    const targetKind =
      params.targetKind === 'character' || params.targetKind === 'location' || params.targetKind === 'item'
        ? params.targetKind
        : undefined;
    const label =
      toolName === 'film.asset_manifest'
        ? '查看资产清单'
        : toolName === 'film.entity_spec'
        ? '查看视觉规格'
        : toolName === 'film.image_upscale'
        ? '查看超分结果'
        : '查看定妆图';
    return {
      tab: 'visual',
      label,
      ...(targetKind ? { targetKind } : {}),
      ...(typeof params.targetId === 'string' ? { targetId: params.targetId } : {}),
    };
  }
  if (toolName === 'film.shooting_script' || toolName.startsWith('film.shot_')) {
    const clipId = typeof params.clipId === 'string' ? params.clipId : undefined;
    const shotId = typeof params.shotId === 'string' ? params.shotId : undefined;
    return {
      tab: 'visual',
      label: toolName === 'film.shooting_script' ? '查看分幕台本' : shotId ? `定位到 ${shotId}` : '查看分镜',
      targetKind: toolName === 'film.shooting_script' ? 'clip' : 'shot',
      ...(clipId ? { clipId } : {}),
      ...(shotId ? { shotId } : {}),
    };
  }
  if (toolName.startsWith('game.')) {
    return {
      tab: 'game',
      label: toolName === 'game.prd' ? '查看游戏 PRD' : '试玩互动成片',
      targetKind: toolName === 'game.prd' ? 'prd' : 'game',
    };
  }
  return undefined;
}

export const DirectorTaskCard: React.FC<DirectorTaskCardProps> = ({
  msg,
  tasks = [],
  displayPercent,
  streamingTargetId,
  streamingAppendContent,
  onRetry,
  onRetryTask,
  onCancelPlan,
  onNavigateArtifact,
  directorRoleName = 'AI 导演',
  progressGradientClass = 'from-indigo-500 via-indigo-600 to-purple-600',
  onApproveProposal,
  isApproving,
  isStreaming,
  isTaskRunning,
  hideSpeech = false,
  hideProposal = false,
}) => {
  const hasPlanSteps = Array.isArray(msg.planSteps) && msg.planSteps.length > 0;
  const resolvedPlanSteps = hasPlanSteps
    ? msg.planSteps!.map((step) => {
        const live = tasks.find((t) => t.taskId === step.taskId);
        return {
          ...step,
          status: live?.status || step.status,
          progress: live?.progress || step.progress,
          durationMs: live?.durationMs ?? step.durationMs,
          error: live?.error ?? step.error,
        };
      })
    : [];

  const planTotal = resolvedPlanSteps.length;
  const planCompletedCount = resolvedPlanSteps.filter((s) => s.status === 'completed').length;
  const planFailedCount = resolvedPlanSteps.filter((s) => s.status === 'failed').length;
  const planCancelledCount = resolvedPlanSteps.filter((s) => s.status === 'cancelled').length;
  const planActiveSteps = resolvedPlanSteps.filter((s) => s.status === 'pending' || s.status === 'running');

  const liveTask = !hasPlanSteps && msg.taskId ? tasks.find((t) => t.taskId === msg.taskId) : undefined;
  const status = hasPlanSteps
    ? planActiveSteps.length > 0
      ? 'running'
      : planFailedCount > 0
      ? 'failed'
      : planCancelledCount > 0 && planCompletedCount === 0
      ? 'cancelled'
      : 'completed'
    : liveTask?.status ||
      msg.taskStatus ||
      (msg.taskProgress?.percent === 100 ? 'completed' : 'pending');

  const isRunning = status === 'running' || status === 'pending';
  const isFailed = status === 'failed';
  const isCancelled = status === 'cancelled';
  const isCompleted = status === 'completed';
  const duration = hasPlanSteps
    ? isRunning
      ? undefined
      : resolvedPlanSteps.reduce((sum, s) => sum + (s.durationMs || 0), 0) || msg.taskDurationMs
    : liveTask?.durationMs || msg.taskDurationMs;
  const durationSec = duration ? (duration / 1000).toFixed(1) : undefined;

  // 优先读取结构化对白字段 (leadInSpeech / postSummarySpeech)；
  // 前置对白 (preSpeech) 严格位于进度条上方；
  // 后置复盘总结 (postSummary) 严格位于进度条下方。
  const preSpeech = msg.leadInSpeech || (msg.content.includes('\n\n---\n\n') ? msg.content.split('\n\n---\n\n')[0] : msg.content);
  const postSummary = msg.postSummarySpeech || (msg.content.includes('\n\n---\n\n') ? msg.content.split('\n\n---\n\n').slice(1).join('\n\n---\n\n') : '');
  const isStreamingSummary = streamingTargetId === msg.id;

  // 根据工具名自适应图标
  const getToolIcon = () => {
    if (hasPlanSteps) return '📋';
    const tool = msg.taskTool || '';
    if (tool.includes('screenplay')) return '📜';
    if (tool.includes('prd')) return '📑';
    if (tool.includes('portrait') || tool.includes('character')) return '👤';
    if (tool.includes('scene') || tool.includes('location')) return '🌆';
    if (tool.includes('upscale')) return '✨';
    if (tool.includes('storyboard')) return '🎬';
    if (tool.includes('video')) return '🎥';
    return '🎬';
  };

  const singleTaskArtifactRef = useMemo(() => {
    if (hasPlanSteps || !isCompleted) return undefined;
    const params = (liveTask?.input || msg.proposal?.params || {}) as Record<string, any>;
    return inferArtifactRef(msg.taskTool || liveTask?.toolName, params);
  }, [hasPlanSteps, isCompleted, liveTask, msg.proposal, msg.taskTool]);

  // 复盘内嵌产物清单：收集本次已完成的步骤产物并按跳转目标去重（不区分 v1/v2 版本）
  const completedArtifactLinks = useMemo(() => {
    const list: Array<{ key: string; label: string; ref: PlanStepArtifactRef }> = [];
    const seen = new Set<string>();
    const pushRef = (ref: PlanStepArtifactRef | null | undefined, fallbackTitle?: string) => {
      if (!ref) return;
      const key = `${ref.tab}:${ref.targetKind || ''}:${ref.targetId || ref.shotId || ref.clipId || ref.label}`;
      if (seen.has(key)) return;
      seen.add(key);
      const cleanLabel = (ref.label || fallbackTitle || '查看产物').replace(/^查看/, '');
      const display = ref.entityLabel && !cleanLabel.includes(ref.entityLabel)
        ? `${ref.entityLabel} · ${cleanLabel}`
        : cleanLabel;
      list.push({ key, label: display, ref });
    };

    if (hasPlanSteps) {
      for (const step of resolvedPlanSteps) {
        if (step.status !== 'completed') continue;
        const ref = step.artifactRef || inferArtifactRef(step.tool);
        pushRef(ref, step.title);
      }
    } else if (singleTaskArtifactRef) {
      pushRef(singleTaskArtifactRef, msg.taskTitle);
    }
    return list;
  }, [hasPlanSteps, resolvedPlanSteps, singleTaskArtifactRef, msg.taskTitle]);

  return (
    <div className="flex flex-col items-start space-y-1.5 w-full">
      <div className="flex items-center space-x-1.5 px-1">
        <span className="text-[10px] font-medium text-slate-400">{directorRoleName}</span>
      </div>

      <div className="max-w-[90%] w-full p-3.5 rounded-2xl rounded-tl-xs bg-slate-50/90 border border-slate-200/80 text-xs text-slate-800 leading-relaxed shadow-2xs space-y-2.5">
        {/* 1. 顶部紧凑任务状态行 */}
        <div className="flex items-center justify-between pb-2 border-b border-slate-200/60 text-[11px] gap-2">
          <div className="flex items-center space-x-1.5 font-bold text-slate-800 truncate min-w-0">
            <span>{getToolIcon()}</span>
            <span className="truncate">【{msg.taskTitle || '制片工序任务'}】</span>
          </div>

          {/* 状态徽标 + 取消全部 */}
          <div className="shrink-0 flex items-center gap-1.5">
            {isRunning && (
              <span className="flex items-center space-x-1.5 px-2 py-0.5 rounded-full bg-indigo-50 border border-indigo-200 text-indigo-700 text-[10px] font-medium shadow-2xs">
                <span className="w-1.5 h-1.5 rounded-full bg-indigo-600 animate-ping"></span>
                <span className="font-mono">
                  {hasPlanSteps ? `${planCompletedCount}/${planTotal}` : `${displayPercent}%`}
                </span>
                <span className="text-indigo-400">·</span>
                <span>{hasPlanSteps ? '执行中' : '推演中'}</span>
              </span>
            )}
            {hasPlanSteps && isRunning && onCancelPlan && planActiveSteps.length > 0 && (
              <button
                type="button"
                onClick={() => onCancelPlan(planActiveSteps.map((s) => s.taskId))}
                className="px-2 py-0.5 rounded-full bg-white hover:bg-rose-50 border border-slate-200 hover:border-rose-200 text-slate-500 hover:text-rose-600 text-[10px] font-medium transition cursor-pointer"
                title="取消该计划中剩余未完成的子任务"
              >
                取消全部
              </button>
            )}
            {isCompleted && (
              <span className="flex items-center space-x-1 px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-medium">
                <span>✓ {hasPlanSteps ? `完成 ${planCompletedCount}/${planTotal}` : '已完成'}</span>
                {durationSec ? <span className="font-mono text-[9px] text-emerald-600/80">({durationSec}s)</span> : null}
              </span>
            )}
            {singleTaskArtifactRef && onNavigateArtifact && (
              <button
                type="button"
                onClick={() => onNavigateArtifact(singleTaskArtifactRef)}
                className="px-2 py-0.5 rounded-full bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200/80 text-[10px] font-semibold cursor-pointer transition"
              >
                {singleTaskArtifactRef.label} ↗
              </button>
            )}
            {isFailed && (
              <span className="flex items-center space-x-1 px-2 py-0.5 rounded-full bg-rose-50 border border-rose-200 text-rose-700 text-[10px] font-medium">
                <span>{hasPlanSteps ? `⚠ 部分失败 (${planCompletedCount}/${planTotal})` : '✕ 执行失败'}</span>
              </span>
            )}
            {isCancelled && (
              <span className="flex items-center space-x-1 px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-700 text-[10px] font-medium">
                <span>⏹ 已取消</span>
              </span>
            )}
          </div>
        </div>

        {/* 2. 前置授权与说明对白（严格位于进度条上方） */}
        {!hideSpeech && preSpeech && (
          <div className="whitespace-pre-wrap leading-relaxed text-slate-800">
            {preSpeech}
          </div>
        )}

        {/* 3. 极细进度条（推演中动态平滑呈现） */}
        {isRunning && (
          <div className="w-full h-1.5 bg-slate-200/70 rounded-full overflow-hidden p-[1px]">
            <div
              className={`h-full bg-gradient-to-r ${progressGradientClass} transition-all duration-300 ease-out rounded-full shadow-2xs`}
              style={{ width: `${Math.max(6, Math.min(100, displayPercent))}%` }}
            />
          </div>
        )}

        {/* 3.5 Plan-and-Execute 三层折叠执行树（阶段 → Tool → 具体实例） */}
        {hasPlanSteps && (
          <PlanHierarchyTree
            planPhases={msg.metadata?.planPhases}
            planSteps={resolvedPlanSteps}
            isRunning={isRunning}
            isStreamingSummary={isStreamingSummary}
            onRetryTask={onRetryTask}
            onNavigateArtifact={onNavigateArtifact}
            inferArtifactRef={(toolName) => inferArtifactRef(toolName)}
          />
        )}

        {!hideSpeech && (isCompleted || (hasPlanSteps && !isRunning)) && (postSummary || isStreamingSummary) && (
          <div className="border-t border-slate-200/60 my-1" />
        )}

        {/* 4. 执行结果与收官复盘（严格位于进度条/清单下方） */}
        {!hideSpeech && isStreamingSummary && (
          <div className="text-slate-800">
            <div className="whitespace-pre-wrap leading-relaxed">{streamingAppendContent}</div>
            <span className="inline-block w-1.5 h-3 bg-indigo-600 ml-1 animate-pulse align-middle"></span>
          </div>
        )}

        {!hideSpeech && postSummary && !isStreamingSummary && (
          <div className="space-y-2 text-slate-800">
            <div className="whitespace-pre-wrap leading-relaxed">{postSummary}</div>
            {completedArtifactLinks.length > 0 && onNavigateArtifact && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px] text-slate-500">
                <span className="shrink-0 font-medium text-slate-600">产物清单：</span>
                {completedArtifactLinks.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => onNavigateArtifact(item.ref)}
                    className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-md bg-indigo-50/80 hover:bg-indigo-100 text-indigo-700 border border-indigo-200/70 transition cursor-pointer"
                  >
                    <span>{item.label}</span>
                    <span className="text-[10px] opacity-75">↗</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 5. 若本工序在复盘收官时推演产出了下一步新提案，直接内嵌于卡片底部，消灭多余气泡 */}
        {!hideSpeech &&
          !hideProposal &&
          msg.proposal &&
          msg.proposal.action === 'propose' &&
          !msg.proposalResolved &&
          !isStreamingSummary && (
            <ProposalCard
              proposal={msg.proposal}
              onApprove={() => onApproveProposal?.(msg.id)}
              disabled={isApproving || isStreaming || isTaskRunning}
            />
          )}

        {/* 单任务失败重试（多步 Plan 的重试直接内嵌在各失败步骤行内） */}
        {!hasPlanSteps && isFailed && (
          <div className="pt-2 border-t border-rose-100 flex items-center justify-between text-rose-700 text-[11px]">
            <span className="truncate mr-2">{liveTask?.error || msg.taskError || '算力或网络异常'}</span>
            {onRetry && (
              <button
                type="button"
                onClick={onRetry}
                className="underline font-bold text-rose-600 shrink-0 cursor-pointer"
              >
                重试
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
