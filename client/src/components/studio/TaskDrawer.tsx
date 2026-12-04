/**
 * client/src/components/studio/TaskDrawer.tsx
 * 全局任务监控抽屉组件 (Task Center)
 */

import React, { useState, useMemo, useRef, useEffect } from 'react';
import type { TaskRecord } from '../../types/index.js';
import { upsertTaskRecords } from '../../lib/taskUtils.js';

interface TaskDrawerProps {
  tasks: TaskRecord[];
  onRefreshTasks?: () => void;
  onCancelTask?: (taskId: string) => Promise<void>;
}

const POSITION_STORAGE_KEY = 'makemv_task_drawer_pos';

function clampPosition(x: number, y: number): { x: number; y: number } {
  if (typeof window === 'undefined') return { x, y };
  const maxX = Math.max(12, window.innerWidth - 150);
  const maxY = Math.max(12, window.innerHeight - 56);
  return {
    x: Math.min(Math.max(12, x), maxX),
    y: Math.min(Math.max(12, y), maxY),
  };
}

function getInitialPosition(): { x: number; y: number } {
  if (typeof window === 'undefined') return { x: 20, y: 600 };
  try {
    const saved = localStorage.getItem(POSITION_STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (typeof parsed?.x === 'number' && typeof parsed?.y === 'number') {
        return clampPosition(parsed.x, parsed.y);
      }
    }
  } catch {}
  return clampPosition(20, window.innerHeight - 84);
}

const FAILURE_TYPE_MAP: Record<string, { label: string; className: string }> = {
  llm_contract_error: { label: 'LLM契约误差', className: 'bg-purple-50 text-purple-700 border-purple-200' },
  media_service_error: { label: '媒体服务异常', className: 'bg-orange-50 text-orange-700 border-orange-200' },
  system_interrupted: { label: '服务重启中断', className: 'bg-amber-50 text-amber-700 border-amber-200' },
  transient_network_error: { label: '网络抖动', className: 'bg-blue-50 text-blue-700 border-blue-200' },
  system_fault: { label: '系统异常', className: 'bg-rose-50 text-rose-700 border-rose-200' },
};

export const TaskDrawer: React.FC<TaskDrawerProps> = ({
  tasks,
  onRefreshTasks,
  onCancelTask,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [position, setPosition] = useState<{ x: number; y: number }>(() => getInitialPosition());
  const dragStateRef = useRef<{
    dragging: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  }>({ dragging: false, moved: false, startX: 0, startY: 0, originX: 0, originY: 0 });

  useEffect(() => {
    const handleResize = () => {
      setPosition((prev) => clampPosition(prev.x, prev.y));
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStateRef.current = {
      dragging: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      originX: position.x,
      originY: position.y,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const st = dragStateRef.current;
    if (!st.dragging) return;
    const dx = e.clientX - st.startX;
    const dy = e.clientY - st.startY;
    if (!st.moved && Math.hypot(dx, dy) > 4) {
      st.moved = true;
    }
    if (st.moved) {
      setPosition(clampPosition(st.originX + dx, st.originY + dy));
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const st = dragStateRef.current;
    if (!st.dragging) return;
    st.dragging = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
    if (st.moved) {
      try {
        localStorage.setItem(POSITION_STORAGE_KEY, JSON.stringify(position));
      } catch {}
    } else {
      setIsOpen((prev) => !prev);
    }
  };

  // 严格基于 taskId 执行单一事实来源（SSOT）去重，杜绝任何 key 冲突与重复卡片渲染
  const uniqueTasks = useMemo(() => upsertTaskRecords([], tasks), [tasks]);
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({});

  const { topLevelTasks, childrenByParent } = useMemo(() => {
    const byId = new Set(uniqueTasks.map((t) => t.taskId));
    const childrenMap = new Map<string, TaskRecord[]>();
    const topLevel: TaskRecord[] = [];
    for (const task of uniqueTasks) {
      if (task.parentTaskId && byId.has(task.parentTaskId)) {
        const list = childrenMap.get(task.parentTaskId) || [];
        list.push(task);
        childrenMap.set(task.parentTaskId, list);
      } else {
        topLevel.push(task);
      }
    }
    return { topLevelTasks: topLevel, childrenByParent: childrenMap };
  }, [uniqueTasks]);

  const runningCount = topLevelTasks.filter((t) => t.status === 'running' || t.status === 'pending').length;
  const failedCount = topLevelTasks.filter((t) => t.status === 'failed').length;

  const panelWidth = 384;
  const openLeft =
    typeof window !== 'undefined'
      ? Math.min(Math.max(12, position.x), Math.max(12, window.innerWidth - panelWidth - 12))
      : position.x;
  const openUpward = typeof window === 'undefined' || position.y > window.innerHeight * 0.45;

  return (
    <>
      {/* 可拖拽悬浮任务触发条 */}
      <div
        className="fixed z-[75] touch-none"
        style={{ left: `${position.x}px`, top: `${position.y}px` }}
      >
        <button
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          className={`flex items-center space-x-2 px-4 py-2.5 rounded-full shadow-[0_4px_20px_-2px_rgba(15,23,42,0.12)] border text-xs font-bold transition-colors backdrop-blur-xl cursor-grab active:cursor-grabbing select-none ${
            runningCount > 0
              ? 'bg-indigo-600 text-white border-indigo-500 shadow-indigo-600/30 animate-pulse'
              : failedCount > 0
              ? 'bg-white text-rose-600 border-rose-200 shadow-rose-500/10 hover:bg-rose-50/50'
              : 'bg-white/95 text-slate-800 border-slate-200/90 hover:bg-slate-50'
          }`}
          title="拖拽可移动位置，点击展开/收起任务中心"
        >
          <span className="text-slate-400 text-[10px] mr-0.5">⋮⋮</span>
          <span>⚡ 任务中心</span>
          {runningCount > 0 && (
            <span className="w-5 h-5 rounded-full bg-white text-indigo-700 text-[10px] font-black flex items-center justify-center shadow-xs">
              {runningCount}
            </span>
          )}
          {runningCount === 0 && failedCount > 0 && (
            <span className="w-5 h-5 rounded-full bg-rose-100 text-rose-600 text-[10px] font-bold flex items-center justify-center">
              !
            </span>
          )}
          <span className="text-slate-400 text-[10px]">{isOpen ? '▼' : '▲'}</span>
        </button>
      </div>

      {/* 展开的任务面板（自动跟随气泡位置向空闲区域展开） */}
      {isOpen && (
        <div
          className="fixed w-96 max-h-[min(580px,calc(100vh-6rem))] bg-white/95 border border-slate-200/90 rounded-3xl shadow-[0_20px_60px_-15px_rgba(15,23,42,0.18)] z-[80] flex flex-col overflow-hidden backdrop-blur-xl ring-1 ring-black/5 animate-in fade-in zoom-in-95 duration-150"
          style={{
            left: `${openLeft}px`,
            ...(openUpward
              ? { bottom: `${typeof window !== 'undefined' ? Math.max(12, window.innerHeight - position.y + 8) : 72}px` }
              : { top: `${position.y + 48}px` }),
          }}
        >
          <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between bg-slate-50/70">
            <div className="flex items-center space-x-2">
              <span className="text-sm font-black text-slate-900 tracking-tight">任务调度总览</span>
              <span className="text-xs font-mono font-semibold text-slate-400">({topLevelTasks.length})</span>
            </div>
            <div className="flex items-center space-x-1.5">
              {onRefreshTasks && (
                <button
                  onClick={onRefreshTasks}
                  className="text-xs text-slate-600 hover:text-slate-900 p-1.5 rounded-lg bg-white border border-slate-200 shadow-2xs transition cursor-pointer"
                  title="刷新任务列表"
                >
                  🔄
                </button>
              )}
              <button
                onClick={() => setIsOpen(false)}
                className="text-slate-400 hover:text-slate-700 text-xs p-1.5 rounded-lg hover:bg-slate-100 transition cursor-pointer"
              >
                ✕
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-3.5 space-y-2.5">
            {topLevelTasks.length === 0 ? (
              <div className="text-center py-10 text-slate-400 text-xs">
                <span className="text-2xl block mb-1 opacity-60">📋</span>
                暂无任务记录，点击上方工具按钮发起任务
              </div>
            ) : (
              topLevelTasks.map((task) => {
                const isRunning = task.status === 'running' || task.status === 'pending';
                const isSuccess = task.status === 'completed';
                const isFailed = task.status === 'failed';
                const isCancelled = task.status === 'cancelled';
                const children = childrenByParent.get(task.taskId) || [];
                const isPlanParent = task.toolName === 'director.master_plan' || children.length > 0;
                const isExpanded = Boolean(expandedParents[task.taskId]);
                const taskParams = (task.input ?? (task as { params?: Record<string, unknown> }).params) as
                  | Record<string, unknown>
                  | undefined;
                const targetTag =
                  typeof taskParams?.shotId === 'string' && taskParams.shotId.trim()
                    ? taskParams.shotId.trim()
                    : typeof taskParams?.entityName === 'string' && taskParams.entityName.trim()
                      ? taskParams.entityName.trim()
                      : typeof taskParams?.entityId === 'string' && taskParams.entityId.trim()
                        ? taskParams.entityId.trim()
                        : typeof taskParams?.clipId === 'string' && taskParams.clipId.trim()
                          ? taskParams.clipId.trim()
                          : '';

                return (
                  <div
                    key={task.taskId}
                    className="p-3 rounded-xl bg-slate-50/60 border border-slate-200/80 text-xs hover:border-slate-300 transition"
                  >
                    <div className="flex items-center justify-between mb-1 gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="font-mono font-bold text-slate-800 truncate">
                          {isPlanParent ? `📋 ${task.progress?.message || '联合制片计划'}` : task.toolName}
                        </span>
                        {!isPlanParent && targetTag && (
                          <span className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200/80 font-mono text-[10px] font-semibold shrink-0">
                            {targetTag}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center space-x-1.5 shrink-0">
                        {isRunning && onCancelTask && (
                          <button
                            onClick={() => onCancelTask(task.taskId)}
                            className="px-2 py-0.5 rounded text-[10px] bg-rose-50 hover:bg-rose-100 text-rose-600 border border-rose-200 font-medium transition cursor-pointer"
                            title="中止任务"
                          >
                            取消
                          </button>
                        )}
                        {task.failureType && FAILURE_TYPE_MAP[task.failureType] && (
                          <span className={`px-1.5 py-0.5 rounded text-[9px] font-medium border ${FAILURE_TYPE_MAP[task.failureType].className}`}>
                            {FAILURE_TYPE_MAP[task.failureType].label}
                          </span>
                        )}
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                            isRunning
                              ? 'bg-amber-50 text-amber-700 border-amber-200 animate-pulse'
                              : isSuccess
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : isFailed
                              ? 'bg-rose-50 text-rose-700 border-rose-200'
                              : isCancelled
                              ? 'bg-amber-50 text-amber-700 border-amber-200'
                              : 'bg-slate-100 text-slate-600 border-slate-200'
                          }`}
                        >
                          {isCancelled ? '已取消' : task.status}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between text-[10px] text-slate-400 font-mono gap-2">
                      <span className="truncate">{task.taskId}</span>
                      {isPlanParent && task.progress && (
                        <span className="shrink-0 text-slate-500 font-semibold">
                          {task.progress.current}/{task.progress.total}
                        </span>
                      )}
                    </div>

                    {task.durationMs !== undefined && (
                      <div className="text-[10px] text-slate-500 font-medium mt-1">
                        耗时: {(task.durationMs / 1000).toFixed(1)}s
                      </div>
                    )}

                    {task.error && (
                      <div className="text-[10px] text-rose-700 bg-rose-50/80 border border-rose-200 p-2 rounded-lg mt-2 break-words">
                        {task.lastFailure?.attempt && task.lastFailure.attempt > 1 && (
                          <span className="font-bold mr-1">[已重试 {task.lastFailure.attempt - 1} 次]</span>
                        )}
                        {task.error}
                      </div>
                    )}

                    {children.length > 0 && (
                      <div className="mt-2 pt-2 border-t border-slate-200/70">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedParents((prev) => ({ ...prev, [task.taskId]: !prev[task.taskId] }))
                          }
                          className="text-[10px] font-semibold text-indigo-600 hover:text-indigo-700 cursor-pointer"
                        >
                          {isExpanded ? `收起子任务 (${children.length}) ▴` : `展开子任务 (${children.length}) ▾`}
                        </button>
                        {isExpanded && (
                          <div className="mt-1.5 space-y-1 pl-2 border-l-2 border-indigo-100">
                            {children.map((child) => (
                              <div key={child.taskId} className="flex items-center justify-between text-[10px] py-0.5 gap-2">
                                <span className="font-mono text-slate-700 truncate">{child.toolName}</span>
                                <span
                                  className={`shrink-0 px-1.5 py-0.5 rounded-full text-[9px] font-medium ${
                                    child.status === 'completed'
                                      ? 'bg-emerald-50 text-emerald-700'
                                      : child.status === 'failed'
                                      ? 'bg-rose-50 text-rose-700'
                                      : child.status === 'cancelled'
                                      ? 'bg-amber-50 text-amber-700'
                                      : 'bg-indigo-50 text-indigo-700'
                                  }`}
                                >
                                  {child.status === 'cancelled' ? '已取消' : child.status}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </>
  );
};
