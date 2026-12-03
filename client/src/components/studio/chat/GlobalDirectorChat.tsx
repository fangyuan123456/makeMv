/**
 * client/src/components/studio/chat/GlobalDirectorChat.tsx
 * 全局常驻自适应导演对话座舱（支持空态全屏居中 -> 产出后收缩至右侧常驻）
 *
 * 核心特性：
 * 1. 单轨连续时间线（sessionId = 'director'），全部气泡同属「总导演」，不再按域显示来源徽章；
 * 2. 统一 Plan-and-Execute 联合计划模式：先审阅总方案卡片，批准后跨阶段自动推进。
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { TaskRecord } from '../../../types/index.js';
import {
  UnifiedDirectorConversationClient,
  type PlanStepArtifactRef,
  type StudioActiveTab,
} from '../../../lib/DirectorConversation.js';
import { useDirectorChatFlow } from '../../../hooks/useDirectorChatFlow.js';
import { DirectorTaskCard } from './DirectorTaskCard.js';
import { PlanHierarchyTree } from './PlanHierarchyTree.js';
import { ProposalCard } from './ProposalCard.js';
import { ChatAttachmentStrip } from './ChatAttachmentStrip.js';

interface GlobalDirectorChatProps {
  projectId: string;
  tasks?: TaskRecord[];
  activeTab: StudioActiveTab;
  layoutMode: 'fullscreen' | 'sidebar';
  onRefreshProject?: () => void;
  onNavigateArtifact?: (ref: PlanStepArtifactRef) => void;
  onConversationActivity?: () => void;
}

/** 单 agent 会话：所有气泡同属一个对话主体，不再有「转交给某组导演」的叙事 */
const DIRECTOR_LABEL = '总导演';

function normalizeDisplayText(text: string): string {
  return text
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    // 全链路存储使用 {实体名}，客户端气泡统一投影为 @实体名（排除含冒号/引号/换行的 JSON 片段）
    .replace(/\{([^{}\n\r\t:,"']{1,24})\}/g, '@$1');
}

export const GlobalDirectorChat: React.FC<GlobalDirectorChatProps> = ({
  projectId,
  tasks = [],
  activeTab,
  layoutMode,
  onRefreshProject,
  onNavigateArtifact,
  onConversationActivity,
}) => {
  const session = useMemo(() => new UnifiedDirectorConversationClient(projectId || ''), [projectId]);
  const [dockExpanded, setDockExpanded] = React.useState(false);
  const [undoingMessageId, setUndoingMessageId] = React.useState<string | null>(null);

  const defaultWelcome =
    '你好，我是 MakeMv AI 总导演。你可以直接描述想创作的互动影游题材、世界观或核心冲突，我将为你制定覆盖剧本、视觉定妆、分镜摄制与游戏总装的联合制作计划。';

  const {
    messages,
    inputText,
    setInputText,
    pendingImages,
    setPendingImages,
    isUploadingImage,
    isStreaming,
    isApproving,
    streamingContent,
    streamingTargetId,
    streamingAppendContent,
    isTaskRunning,
    pendingProposalMsg,
    activeFocus,
    focusLabel,
    computeDisplayPercent,
    handleAddImages,
    handleRemovePendingImage,
    handlePasteImages,
    handleSendMessage,
    handleApproveProposal,
    handleRetryTask,
    handleCancelPlan,
    handleStopExecution,
    reloadHistory,
  } = useDirectorChatFlow({
    projectId,
    session,
    tasks,
    onRefreshProject,
    defaultWelcomeMessage: defaultWelcome,
    welcomeMessageId: 'director_welcome',
  });

  const handleUndoToMessage = async (
    messageId: string,
    originalText?: string,
    originalAttachments?: typeof pendingImages
  ) => {
    if (!projectId || !messageId || undoingMessageId || isStreaming) return;
    setUndoingMessageId(messageId);
    try {
      const res = await fetch(`/api/chat/sessions/${encodeURIComponent(session.sessionId)}/undo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, messageId }),
      });
      if (res.ok) {
        await reloadHistory();
        onRefreshProject?.();
        if (originalText && !inputText.trim()) {
          setInputText(originalText);
        }
        if (originalAttachments && originalAttachments.length > 0 && pendingImages.length === 0) {
          setPendingImages(originalAttachments);
        }
      }
    } finally {
      setUndoingMessageId(null);
    }
  };

  // 当对话中产生了实际任务、提案或用户多轮交互时通知外层收缩全屏
  useEffect(() => {
    const hasSubstantiveAction = messages.some(
      (m) => Boolean(m.taskId || m.planSteps?.length || m.proposal)
    );
    if (hasSubstantiveAction) {
      onConversationActivity?.();
    }
  }, [messages, onConversationActivity]);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesViewportRef = useRef<HTMLDivElement>(null);
  const shouldAutoScrollRef = useRef(true);
  // 防止用户双击「发送」时，按钮原地切换为「停止」导致第二下误触立即中止请求
  const [stopButtonReady, setStopButtonReady] = useState(false);
  useEffect(() => {
    if (!isStreaming) {
      setStopButtonReady(false);
      return;
    }
    const timer = window.setTimeout(() => setStopButtonReady(true), 450);
    return () => window.clearTimeout(timer);
  }, [isStreaming]);

  const handleMessagesScroll = () => {
    const viewport = messagesViewportRef.current;
    if (!viewport) return;
    shouldAutoScrollRef.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 20;
  };

  useEffect(() => {
    if (shouldAutoScrollRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
    }
  }, [messages, streamingContent, streamingAppendContent]);

  const quickPrompts = [
    '🎲 规划包含多重抉择分支的网状互动剧本',
    '⚡ 设计一个高压道德两难的分支冲突故事',
    '🚀 一键全自动：从创意构思到剧本、定妆、分镜与游戏总装',
  ];

  const hasUserDialogue = useMemo(() => messages.some((m) => m.role === 'user'), [messages]);
  const showQuickPrompts = !hasUserDialogue && !inputText.trim() && !isTaskRunning;

  const isFullscreen = layoutMode === 'fullscreen';
  const isEmptyFullscreen = isFullscreen && !hasUserDialogue && !isStreaming;

  const renderInputBar = (centeredHero = false) => (
    <div
      className={
        centeredHero
          ? 'w-full'
          : `p-3.5 border-t border-slate-100 bg-white flex-shrink-0 ${isFullscreen ? 'px-6' : ''}`
      }
    >
      <div className={`${isFullscreen && !centeredHero ? 'max-w-4xl mx-auto w-full' : 'w-full'} space-y-2`}>
        {pendingImages.length > 0 && (
          <ChatAttachmentStrip
            attachments={pendingImages}
            variant="pending"
            size="md"
            onRemove={handleRemovePendingImage}
          />
        )}

        {/* 一体式圆角输入盒：上方文本域 + 下方工具条（左侧模式上拉菜单，右侧发送按钮） */}
        <div
          className={`bg-slate-50/80 border border-slate-200/90 rounded-2xl px-3.5 pt-2.5 pb-2 focus-within:border-indigo-500 focus-within:bg-white focus-within:ring-2 focus-within:ring-indigo-100 transition ${
            centeredHero ? 'bg-white shadow-[0_8px_30px_-8px_rgba(15,23,42,0.08)]' : 'shadow-2xs'
          }`}
        >
          <textarea
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            onPaste={handlePasteImages}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSendMessage();
              }
            }}
            placeholder={
              isTaskRunning
                ? '后台任务正在执行，可随时继续指挥...'
                : '输入你的创意、修改指令，或切换模式一键制片 (Enter 发送)...'
            }
            rows={centeredHero ? 3 : 2}
            disabled={isStreaming || isTaskRunning}
            className="w-full bg-transparent text-xs sm:text-[13px] text-slate-800 placeholder:text-slate-400 focus:outline-none resize-none leading-relaxed disabled:opacity-50"
          />

          <div className="flex items-center justify-between pt-1.5 mt-1 border-t border-slate-200/60">
            <div />

            {isStreaming || (isTaskRunning && !inputText.trim() && pendingImages.length === 0) ? (
              <button
                type="button"
                disabled={isStreaming && !stopButtonReady}
                onClick={() => void handleStopExecution()}
                className="px-3.5 py-1.5 bg-rose-600 hover:bg-rose-700 disabled:opacity-60 disabled:cursor-not-allowed text-white font-semibold rounded-lg text-xs transition shadow-xs cursor-pointer flex items-center gap-1"
                title="停止当前推演与执行任务"
              >
                <span>■</span>
                <span>停止</span>
              </button>
            ) : (
              <button
                onClick={() => void handleSendMessage()}
                disabled={(!inputText.trim() && pendingImages.length === 0) || isUploadingImage}
                className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold rounded-lg text-xs transition disabled:opacity-40 shadow-xs cursor-pointer"
              >
                发送
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  if (isEmptyFullscreen) {
    return (
      <div className="flex-1 min-w-0 w-full h-full bg-gradient-to-b from-slate-50/70 via-white to-slate-50/40 flex flex-col items-center justify-center px-6 py-10 overflow-y-auto">
        <div className="w-full max-w-3xl flex flex-col items-center space-y-6">
          {/* 居中导演 Hero 引导 */}
          <div className="flex flex-col items-center text-center space-y-2.5">
            <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-indigo-600 to-indigo-700 text-white flex items-center justify-center text-2xl shadow-md shadow-indigo-600/20">
              🎬
            </div>
            <h2 className="text-xl font-black text-slate-900 tracking-tight">
              今天想创作什么互动影游？
            </h2>
            <p className="text-xs text-slate-500 max-w-xl leading-relaxed">
              描述你的故事题材、人物冲突或分支设想；也可直接切换为「全自动」模式，由 AI 总导演统筹剧本、定妆、分镜与互动总装。
            </p>
          </div>

          {/* 居中大输入框 */}
          {renderInputBar(true)}

          {/* 灵感预设胶囊 */}
          {showQuickPrompts && (
            <div className="w-full flex flex-wrap items-center justify-center gap-2 pt-1">
              {quickPrompts.map((p, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => void handleSendMessage(p)}
                  disabled={isStreaming || isTaskRunning}
                  className="text-left px-3.5 py-2 bg-white hover:bg-indigo-50/80 hover:border-indigo-200 hover:text-indigo-700 text-slate-600 text-xs rounded-xl border border-slate-200/90 shadow-2xs transition-all cursor-pointer disabled:opacity-40"
                >
                  {p}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`flex flex-col h-full bg-white overflow-hidden flex-shrink-0 transition-[width,border-color,box-shadow] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
        isFullscreen
          ? 'w-full'
          : 'w-[400px] xl:w-[440px] border-l border-slate-200/90 shadow-sm'
      }`}
    >
      <div className="flex flex-col h-full w-full">
        {/* 单轨消息流 */}
        <div ref={messagesViewportRef} onScroll={handleMessagesScroll} className="flex-1 overflow-y-auto p-4">
          <div className={`space-y-4 ${isFullscreen ? 'max-w-4xl mx-auto w-full' : ''}`}>
            {(() => {
              const renderTaskCard = (
                msg: typeof messages[number],
                options?: { hideSpeech?: boolean; hideProposal?: boolean }
              ) => {
                const msgRoleName = DIRECTOR_LABEL;
                return (
                  <DirectorTaskCard
                    key={msg.id}
                    msg={msg}
                    tasks={tasks}
                    displayPercent={computeDisplayPercent(msg)}
                    streamingTargetId={streamingTargetId}
                    streamingAppendContent={streamingAppendContent}
                    onRetry={() => (msg.taskId ? handleRetryTask(msg.taskId) : handleSendMessage('重试本工序'))}
                    onRetryTask={handleRetryTask}
                    onCancelPlan={handleCancelPlan}
                    directorRoleName={msgRoleName}
                    progressGradientClass="from-indigo-500 via-indigo-600 to-purple-600"
                    onApproveProposal={handleApproveProposal}
                    onNavigateArtifact={onNavigateArtifact}
                    isApproving={isApproving}
                    isStreaming={isStreaming}
                    isTaskRunning={isTaskRunning}
                    hideSpeech={options?.hideSpeech}
                    hideProposal={options?.hideProposal}
                  />
                );
              };

              const showPendingProposal = Boolean(
                !isStreaming && !streamingTargetId && pendingProposalMsg && pendingProposalMsg.proposal
              );

              return (
                <>
                  {messages.map((msg) => {
                    const isMasterPlan = Boolean(
                      Array.isArray(msg.planSteps) && msg.planSteps.length > 0
                    );
                    const msgRoleName = msg.role === 'user' ? '创作者' : DIRECTOR_LABEL;
                    const isCurrentProposalOwner = showPendingProposal && pendingProposalMsg?.id === msg.id;

                    if (isMasterPlan) {
                      // 聊天流内始终保持清爽：只保留「开始执行对白 + 极简执行结果条 + 执行复盘」，活跃进度树与待审提案固定在底部吸底区
                      const preSpeech =
                        msg.leadInSpeech ||
                        (msg.content?.includes('\n\n---\n\n') ? msg.content.split('\n\n---\n\n')[0] : msg.content) ||
                        '';
                      const postSummary =
                        msg.postSummarySpeech ||
                        (msg.content?.includes('\n\n---\n\n') ? msg.content.split('\n\n---\n\n').slice(1).join('\n\n---\n\n') : '') ||
                        '';
                      const resolvedSteps = (msg.planSteps || []).map((step) => {
                        const live = tasks.find((t) => t.taskId === step.taskId);
                        return {
                          ...step,
                          status: live?.status || step.status,
                          durationMs: live?.durationMs ?? step.durationMs,
                          error: live?.error ?? step.error,
                        };
                      });
                      const totalCount = resolvedSteps.length;
                      const doneCount = resolvedSteps.filter((s) => s.status === 'completed').length;
                      const runningCount = resolvedSteps.filter(
                        (s) => s.status === 'running' || s.status === 'pending'
                      ).length;
                      const failCount = resolvedSteps.filter((s) => s.status === 'failed').length;
                      const cancelCount = resolvedSteps.filter((s) => s.status === 'cancelled').length;
                      const isFollowUpActive = msg.planLifecycle === 'awaiting_checkpoint';
                      const isStillActive =
                        runningCount > 0 ||
                        msg.planLifecycle === 'running' ||
                        msg.planLifecycle === 'awaiting_checkpoint';
                      const totalDurationMs =
                        resolvedSteps.reduce((sum, s) => sum + (s.durationMs || 0), 0) || msg.taskDurationMs;
                      const durationSec = totalDurationMs ? (totalDurationMs / 1000).toFixed(1) : undefined;
                      const isLiveSummary = streamingTargetId === msg.id;
                      const hasPre = Boolean(preSpeech.trim());
                      const hasPost = Boolean(isLiveSummary || postSummary.trim() || isCurrentProposalOwner);
                      return (
                        <div key={msg.id} className="flex flex-col items-start space-y-1">
                          <span className="text-[10px] font-medium text-slate-400 px-1">{msgRoleName}</span>
                          <div className="max-w-[88%] w-full p-3.5 rounded-2xl rounded-tl-xs bg-slate-50/90 border border-slate-200/80 text-xs text-slate-800 leading-relaxed break-words shadow-2xs space-y-2.5">
                            {hasPre && <div className="whitespace-pre-wrap">{normalizeDisplayText(preSpeech)}</div>}

                            {/* 极简执行结果条：自然分隔开始执行与执行复盘 */}
                            {totalCount > 0 ? (
                              <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-white/80 border border-slate-200/70 text-[11px]">
                                <div className="flex items-center gap-1.5 font-medium text-slate-700">
                                  <span
                                    className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                      isStillActive
                                        ? 'bg-indigo-500 animate-pulse'
                                        : failCount > 0
                                        ? 'bg-rose-500'
                                        : cancelCount > 0
                                        ? 'bg-amber-500'
                                        : 'bg-emerald-500'
                                    }`}
                                  />
                                  <span>
                                    {isStillActive
                                      ? '执行中'
                                      : failCount > 0
                                      ? '执行受阻'
                                      : cancelCount > 0
                                      ? '已停止'
                                      : '执行完成'}
                                  </span>
                                </div>
                                <span className="text-[10px] font-mono text-slate-400 shrink-0">
                                  {doneCount}/{totalCount}
                                  {durationSec ? ` · ${durationSec}s` : ''}
                                </span>
                              </div>
                            ) : (
                              hasPre && hasPost && <div className="border-t border-slate-200/60" />
                            )}
                            {isLiveSummary ? (
                              <div>
                                <div className="whitespace-pre-wrap">{normalizeDisplayText(streamingAppendContent)}</div>
                                <span className="inline-block w-1.5 h-3.5 bg-indigo-600 ml-1 animate-pulse align-middle" />
                              </div>
                            ) : (
                              <>
                                {postSummary.trim() && (
                                  <div className="space-y-2">
                                    <div className="whitespace-pre-wrap">{normalizeDisplayText(postSummary)}</div>
                                    {(() => {
                                      if (!onNavigateArtifact) return null;
                                      const links: Array<{ key: string; label: string; ref: PlanStepArtifactRef }> = [];
                                      const seen = new Set<string>();
                                      for (const s of resolvedSteps) {
                                        if (s.status !== 'completed' || !s.artifactRef) continue;
                                        const ref = s.artifactRef;
                                        const key = `${ref.tab}:${ref.targetKind || ''}:${ref.targetId || ref.shotId || ref.clipId || ref.label}`;
                                        if (seen.has(key)) continue;
                                        seen.add(key);
                                        const cleanLabel = (ref.label || s.title || '查看产物').replace(/^查看/, '');
                                        const display = ref.entityLabel && !cleanLabel.includes(ref.entityLabel)
                                          ? `${ref.entityLabel} · ${cleanLabel}`
                                          : cleanLabel;
                                        links.push({ key, label: display, ref });
                                      }
                                      if (links.length === 0) return null;
                                      return (
                                        <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px] text-slate-500">
                                          <span className="shrink-0 font-medium text-slate-600">产物清单：</span>
                                          {links.map((item) => (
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
                                      );
                                    })()}
                                  </div>
                                )}
                                {isCurrentProposalOwner && msg.proposal && (
                                  <ProposalCard
                                    proposal={msg.proposal}
                                    onApprove={() => handleApproveProposal(msg.id)}
                                    disabled={isApproving || isTaskRunning}
                                  />
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      );
                    }

                    if (!msg.content?.trim() && !msg.attachments?.length && !msg.taskId && !msg.planSteps?.length && !msg.proposal) {
                      return null;
                    }
                    const isUser = msg.role === 'user';
                    const hasTask = Boolean(msg.taskId || (msg.planSteps && msg.planSteps.length > 0));

                    if (hasTask) {
                      return renderTaskCard(msg, { hideProposal: !isCurrentProposalOwner });
                    }

                    return (
                      <div key={msg.id} className={`group flex flex-col ${isUser ? 'items-end' : 'items-start'} space-y-1`}>
                        <span className="text-[10px] font-medium text-slate-400 px-1">{msgRoleName}</span>
                        <div
                          className={`max-w-[88%] p-3.5 rounded-2xl text-xs leading-relaxed break-words shadow-2xs ${
                            isUser
                              ? 'bg-slate-800 text-white rounded-tr-xs'
                              : 'bg-slate-50/90 border border-slate-200/80 text-slate-800 rounded-tl-xs'
                          }`}
                        >
                          {msg.attachments && msg.attachments.length > 0 && (
                            <ChatAttachmentStrip
                              attachments={msg.attachments}
                              variant="message"
                              size="md"
                              className="mb-2"
                            />
                          )}
                          {msg.content && <div className="whitespace-pre-wrap">{normalizeDisplayText(msg.content)}</div>}
                          {isCurrentProposalOwner && msg.proposal && (
                            <ProposalCard
                              proposal={msg.proposal}
                              onApprove={() => handleApproveProposal(msg.id)}
                              disabled={isApproving || isTaskRunning}
                            />
                          )}
                        </div>
                        {isUser && msg.id && !msg.id.startsWith('temp_') && (
                          <div className="flex items-center gap-1.5 px-1 opacity-0 group-hover:opacity-100 transition-opacity">
                            <button
                              type="button"
                              onClick={() => void handleUndoToMessage(msg.id, msg.content, msg.attachments)}
                              disabled={Boolean(undoingMessageId) || isStreaming}
                              title="撤回到此处（还原对话与项目产物到本条消息之前）"
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-slate-400 hover:text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer transition-colors"
                            >
                              <span>↶</span>
                              <span>{undoingMessageId === msg.id ? '撤回中…' : '撤回到此处'}</span>
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {isStreaming && (
                    <div className="flex flex-col items-start space-y-1">
                      <span className="text-[10px] font-medium text-slate-400 px-1">
                        {DIRECTOR_LABEL}
                      </span>
                      <div className="max-w-[88%] p-3.5 rounded-2xl rounded-tl-xs bg-slate-50/90 border border-slate-200/80 text-xs text-slate-800 leading-relaxed shadow-2xs">
                        <div className="whitespace-pre-wrap">{normalizeDisplayText(streamingContent)}</div>
                        <span className="inline-block w-1.5 h-3.5 bg-indigo-600 ml-1 animate-pulse align-middle" />
                      </div>
                    </div>
                  )}
                </>
              );
            })()}

            <div ref={messagesEndRef} />
          </div>
        </div>

        {/* 吸底运行中进度条：默认 1 行紧凑展示，点击展开完整执行树，跑完自动收起 */}
        {(() => {
          const masterPlanMsgs = messages.filter(
            (m) => Boolean(Array.isArray(m.planSteps) && m.planSteps.length > 0)
          );
          const latestMasterPlan = masterPlanMsgs.length > 0 ? masterPlanMsgs[masterPlanMsgs.length - 1] : null;
          const resolvedDockSteps = (latestMasterPlan?.planSteps || []).map((s) => {
            const live = tasks.find((t) => t.taskId === s.taskId);
            return { ...s, status: live?.status || s.status };
          });
          const isDockFollowUpActive = latestMasterPlan?.planLifecycle === 'awaiting_checkpoint';
          const isMasterPlanActive = Boolean(
            latestMasterPlan &&
              (latestMasterPlan.planLifecycle === 'running' ||
                latestMasterPlan.planLifecycle === 'awaiting_checkpoint' ||
                resolvedDockSteps.some((s) => s.status === 'running' || s.status === 'pending'))
          );

          if (!isMasterPlanActive || !latestMasterPlan) return null;

          const doneCount = resolvedDockSteps.filter((s) => s.status === 'completed').length;
          const totalCount = resolvedDockSteps.length;
          const runningStep = resolvedDockSteps.find((s) => s.status === 'running');
          const pct = computeDisplayPercent(latestMasterPlan);

          return (
            <div className="shrink-0 border-t border-slate-200/80 bg-white/95 backdrop-blur-xs px-4 py-2">
              <div className="max-w-3xl mx-auto space-y-2">
                <button
                  type="button"
                  onClick={() => setDockExpanded((v) => !v)}
                  className="w-full flex items-center justify-between gap-2 text-xs text-left cursor-pointer group"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="w-2 h-2 rounded-full bg-indigo-500 animate-pulse shrink-0" />
                    <span className="font-medium text-slate-800 truncate">
                      {runningStep?.title || (isDockFollowUpActive ? '正在锁定后续执行范围…' : latestMasterPlan.taskTitle || '计划执行中')}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-[11px] font-mono text-slate-400">
                      {doneCount}/{totalCount} · {pct}%
                    </span>
                    <span className="text-[11px] text-indigo-600 group-hover:text-indigo-700">
                      {dockExpanded ? '收起 ▴' : '展开 ▾'}
                    </span>
                  </div>
                </button>

                <div className="h-1 w-full rounded-full bg-slate-100 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-indigo-500 via-indigo-600 to-purple-600 transition-all duration-300"
                    style={{ width: `${Math.max(4, Math.min(100, pct))}%` }}
                  />
                </div>

                {dockExpanded && (
                  <div className="max-h-60 overflow-y-auto pt-0.5">
                    <PlanHierarchyTree
                      planPhases={latestMasterPlan.metadata?.planPhases}
                      planSteps={resolvedDockSteps}
                      isRunning
                      onRetryTask={handleRetryTask}
                      onNavigateArtifact={onNavigateArtifact}
                    />
                  </div>
                )}
              </div>
            </div>
          );
        })()}

        {/* 底部输入栏 */}
        {renderInputBar(false)}
      </div>
    </div>
  );
};
