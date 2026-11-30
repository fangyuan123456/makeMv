/**
 * client/src/components/studio/chat/GlobalDirectorChat.tsx
 * 全局常驻自适应导演对话座舱（支持空态全屏居中 -> 产出后收缩至右侧常驻）
 *
 * 核心特性：
 * 1. 单轨连续时间线（sessionId = 'director'），按消息自带的 routedAgent/clipId 显示来源徽章；
 * 2. 顶部只读机器人指示器：随左侧页签/视口焦点/AI路由自动切换，无手动切换功能；
 * 3. 统一 Plan-and-Execute 联合计划模式：先审阅总方案卡片，批准后跨阶段自动推进。
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { TaskRecord } from '../../../types/index.js';
import {
  UnifiedDirectorConversationClient,
  type PlanStepArtifactRef,
  type RoutedAgentRole,
  type StudioActiveTab,
} from '../../../lib/DirectorConversation.js';
import { useDirectorChatFlow } from '../../../hooks/useDirectorChatFlow.js';
import { DirectorTaskCard } from './DirectorTaskCard.js';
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

const AGENT_BADGE_MAP: Record<
  RoutedAgentRole,
  { icon: string; name: string; colorClass: string }
> = {
  planner: { icon: '🎭', name: '故事总监', colorClass: 'bg-indigo-50 text-indigo-700 border-indigo-200/80' },
  lookdev: { icon: '🎨', name: '视觉定妆导演', colorClass: 'bg-amber-50 text-amber-700 border-amber-200/80' },
  storyboard: { icon: '🎬', name: '分镜导演', colorClass: 'bg-sky-50 text-sky-700 border-sky-200/80' },
  game: { icon: '🎮', name: '互动总装导演', colorClass: 'bg-emerald-50 text-emerald-700 border-emerald-200/80' },
  router: { icon: '🧭', name: '总控路由器', colorClass: 'bg-purple-50 text-purple-700 border-purple-200/80' },
  generic: { icon: '✨', name: 'AI 导演', colorClass: 'bg-slate-50 text-slate-700 border-slate-200/80' },
};

function formatAgentLabel(role?: RoutedAgentRole, clipId?: string): string {
  const meta = AGENT_BADGE_MAP[role || 'planner'] || AGENT_BADGE_MAP.generic;
  if (role === 'storyboard' && clipId) {
    return `${meta.name} · ${clipId}`;
  }
  return meta.name;
}

function normalizeDisplayText(text: string): string {
  return text.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');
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
  const [routedState, setRoutedState] = useState<{ role: RoutedAgentRole; clipId?: string } | null>(null);
  const suppressNextTabResetRef = useRef(false);

  const defaultWelcome =
    '你好，我是 MakeMv AI 总导演。你可以直接描述想创作的互动影游题材、世界观或核心冲突，我将为你制定覆盖剧本、视觉定妆、分镜摄制与游戏总装的联合制作计划。';

  const {
    messages,
    inputText,
    setInputText,
    pendingImages,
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
  } = useDirectorChatFlow({
    projectId,
    session,
    tasks,
    onRefreshProject,
    defaultWelcomeMessage: defaultWelcome,
    welcomeMessageId: 'director_welcome',
    activeTab,
    onRouteChange: (info) => {
      suppressNextTabResetRef.current = true;
      setRoutedState({ role: info.routedAgent, clipId: info.clipId });
      setTimeout(() => {
        suppressNextTabResetRef.current = false;
      }, 0);
    },
  });

  // 左侧页签或视口焦点主动变化时，自适应重置当前只读机器人显示
  useEffect(() => {
    if (suppressNextTabResetRef.current) {
      suppressNextTabResetRef.current = false;
      return;
    }
    const focusClipId =
      typeof activeFocus?.meta?.clipId === 'string' && activeFocus.meta.clipId
        ? activeFocus.meta.clipId
        : undefined;
    if (activeTab === 'planner') {
      setRoutedState({ role: 'planner' });
    } else if (activeTab === 'game') {
      setRoutedState({ role: 'game' });
    } else if (activeTab === 'visual') {
      if (focusClipId || activeFocus?.target?.kind === 'shot' || activeFocus?.location?.includes('分镜')) {
        setRoutedState({ role: 'storyboard', clipId: focusClipId });
      } else {
        setRoutedState({ role: 'lookdev' });
      }
    }
  }, [activeTab, activeFocus?.location, activeFocus?.target?.kind, activeFocus?.meta?.clipId]);

  // 当对话中产生了实际任务、提案或用户多轮交互时通知外层收缩全屏
  useEffect(() => {
    const hasSubstantiveAction = messages.some(
      (m) => Boolean(m.taskId || m.planSteps?.length || m.proposal)
    );
    if (hasSubstantiveAction) {
      onConversationActivity?.();
    }
  }, [messages, onConversationActivity]);

  const currentRole = routedState?.role || (activeTab === 'game' ? 'game' : activeTab === 'visual' ? 'lookdev' : 'planner');
  const currentMeta = AGENT_BADGE_MAP[currentRole] || AGENT_BADGE_MAP.generic;

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesViewportRef = useRef<HTMLDivElement>(null);
  const shouldAutoScrollRef = useRef(true);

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
              if (e.key === 'Enter' && !e.shiftKey) {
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
                onClick={() => void handleStopExecution()}
                className="px-3.5 py-1.5 bg-rose-600 hover:bg-rose-700 text-white font-semibold rounded-lg text-xs transition shadow-xs cursor-pointer flex items-center gap-1"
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
              const masterPlanMsgs = messages.filter(
                (m) => Boolean(m.metadata?.masterPlan && Array.isArray(m.planSteps) && m.planSteps.length > 0)
              );
              const latestMasterPlanMsg = masterPlanMsgs.length > 0 ? masterPlanMsgs[masterPlanMsgs.length - 1] : null;
              const renderTaskCard = (
                msg: typeof messages[number],
                options?: { hideSpeech?: boolean; hideProposal?: boolean }
              ) => {
                const msgRoleName = formatAgentLabel(msg.routedAgent || currentRole, msg.clipId);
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

              const renderAssistantBubble = (key: string, roleName: string, text: string, isLiveStream = false) => (
                <div key={key} className="flex flex-col items-start space-y-1">
                  <span className="text-[10px] font-medium text-slate-400 px-1">{roleName}</span>
                  <div className="max-w-[88%] p-3.5 rounded-2xl rounded-tl-xs bg-slate-50/90 border border-slate-200/80 text-xs text-slate-800 leading-relaxed break-words shadow-2xs">
                    <div className="whitespace-pre-wrap">{normalizeDisplayText(text)}</div>
                    {isLiveStream && <span className="inline-block w-1.5 h-3.5 bg-indigo-600 ml-1 animate-pulse align-middle" />}
                  </div>
                </div>
              );

              const showPendingProposal = Boolean(
                !isStreaming && !streamingTargetId && pendingProposalMsg && pendingProposalMsg.proposal
              );
              const activeCardMsgId = showPendingProposal
                ? pendingProposalMsg!.id
                : latestMasterPlanMsg?.id || null;

              return (
                <>
                  {messages.map((msg) => {
                    const isMasterPlan = Boolean(
                      msg.metadata?.masterPlan && Array.isArray(msg.planSteps) && msg.planSteps.length > 0
                    );
                    const msgRoleName = msg.role === 'user' ? '创作者' : formatAgentLabel(msg.routedAgent || currentRole, msg.clipId);
                    const isCurrentProposalOwner = showPendingProposal && pendingProposalMsg?.id === msg.id;

                    if (isMasterPlan) {
                      // 仅当该 masterPlan 仍是当前唯一活跃计划卡（未被新提案或新计划替换）时，完整渲染在气泡内
                      if (activeCardMsgId === msg.id && !isCurrentProposalOwner) {
                        return renderTaskCard(msg, { hideSpeech: false, hideProposal: true });
                      }

                      // 已被新提案或新计划替换：保留「开始执行 + 紧凑执行结果条 + 执行复盘（及新提案卡）」在同一个气泡内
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
                      const failCount = resolvedSteps.filter((s) => s.status === 'failed').length;
                      const cancelCount = resolvedSteps.filter((s) => s.status === 'cancelled').length;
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
                                      failCount > 0
                                        ? 'bg-rose-500'
                                        : cancelCount > 0
                                        ? 'bg-amber-500'
                                        : 'bg-emerald-500'
                                    }`}
                                  />
                                  <span>
                                    {failCount > 0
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
                                  <div className="whitespace-pre-wrap">{normalizeDisplayText(postSummary)}</div>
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
                      <div key={msg.id} className={`flex flex-col ${isUser ? 'items-end' : 'items-start'} space-y-1`}>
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
                      </div>
                    );
                  })}

                  {isStreaming && (
                    <div className="flex flex-col items-start space-y-1">
                      <span className="text-[10px] font-medium text-slate-400 px-1">
                        {formatAgentLabel(currentRole, routedState?.clipId)}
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

        {/* 底部输入栏 */}
        {renderInputBar(false)}
      </div>
    </div>
  );
};
