/**
 * client/src/components/studio/canvas/ContinuityFramePickerModal.tsx
 * 接戏参考帧选取弹窗：支持直接浏览「整幕成片」或任意已生成的上游片段，
 * 拖动进度条并精细微调时刻，一键定格当前画面作为本镜的接戏参考图。
 */

import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export interface ContinuityVideoSource {
  id: string;
  label: string;
  videoUrl: string;
  isMerged?: boolean;
}

interface ContinuityFramePickerModalProps {
  open: boolean;
  targetShotTitle: string;
  sources: ContinuityVideoSource[];
  onClose: () => void;
  onConfirm: (videoUrl: string, timeSec: number) => Promise<void>;
}

function formatTimeSec(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00.0';
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

export const ContinuityFramePickerModal: React.FC<ContinuityFramePickerModalProps> = ({
  open,
  targetShotTitle,
  sources,
  onClose,
  onConfirm,
}) => {
  const [activeIdx, setActiveIdx] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (open) {
      setActiveIdx(0);
      setCurrentTime(0);
      setDuration(0);
      setErrorMsg(null);
    }
  }, [open, sources.length]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const activeSource = sources[activeIdx] || sources[0];

  const nudgeTime = (deltaSec: number) => {
    const v = videoRef.current;
    if (!v) return;
    const maxT = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 999;
    const next = Math.max(0, Math.min(maxT, v.currentTime + deltaSec));
    v.pause();
    v.currentTime = next;
    setCurrentTime(next);
  };

  const handleConfirm = async () => {
    if (!activeSource) return;
    const t = videoRef.current ? videoRef.current.currentTime : currentTime;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await onConfirm(activeSource.videoUrl, t);
      onClose();
    } catch (err: any) {
      setErrorMsg(err?.message || '截取接戏帧失败');
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[120] bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="w-full max-w-3xl bg-white rounded-3xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]"
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* 顶栏 */}
        <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between bg-slate-50/80">
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-slate-800 truncate">
              🎞️ 选择接戏参考帧 · {targetShotTitle}
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              拖动进度条或微调时刻，定格你最满意的画面作为本镜的空间/接戏基准图
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-xl text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 flex items-center justify-center text-sm font-bold"
          >
            ✕
          </button>
        </div>

        {/* 仅当有多个视频源（未合片回退分段时）展示切换栏 */}
        {sources.length > 0 ? (
          <>
            {sources.length > 1 && (
              <div className="px-5 pt-3 pb-2 flex items-center gap-1.5 overflow-x-auto border-b border-slate-100 bg-white">
                {sources.map((src, idx) => (
                  <button
                    key={src.id}
                    type="button"
                    onClick={() => {
                      setActiveIdx(idx);
                      setCurrentTime(0);
                      setDuration(0);
                    }}
                    className={`px-3 py-1.5 rounded-full text-xs font-medium whitespace-nowrap border transition ${
                      idx === activeIdx
                        ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                        : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    {src.isMerged ? '🎬 ' : ''}
                    {src.label}
                  </button>
                ))}
              </div>
            )}

            {/* 视频播放区 */}
            <div className="p-5 bg-slate-950 flex flex-col items-center justify-center">
              <div className="w-full aspect-video rounded-2xl overflow-hidden bg-black border border-white/10">
                <video
                  ref={videoRef}
                  key={activeSource.videoUrl}
                  src={activeSource.videoUrl}
                  controls
                  playsInline
                  onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                  onLoadedMetadata={(e) => {
                    setDuration(e.currentTarget.duration || 0);
                    setCurrentTime(e.currentTarget.currentTime || 0);
                  }}
                  className="w-full h-full object-contain"
                />
              </div>
            </div>

            {/* 底部精细微调与确认栏 */}
            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200/80 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <span className="text-xs font-mono font-semibold text-indigo-700 bg-indigo-50 border border-indigo-200 px-2.5 py-1 rounded-lg">
                  {formatTimeSec(currentTime)}
                  {duration > 0 ? ` / ${formatTimeSec(duration)}` : ''}
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => nudgeTime(-0.5)}
                    className="px-2 py-1 rounded-lg text-[11px] font-medium bg-white border border-slate-200 text-slate-600 hover:bg-slate-100"
                  >
                    -0.5s
                  </button>
                  <button
                    type="button"
                    onClick={() => nudgeTime(-0.1)}
                    className="px-2 py-1 rounded-lg text-[11px] font-medium bg-white border border-slate-200 text-slate-600 hover:bg-slate-100"
                  >
                    -0.1s
                  </button>
                  <button
                    type="button"
                    onClick={() => nudgeTime(0.1)}
                    className="px-2 py-1 rounded-lg text-[11px] font-medium bg-white border border-slate-200 text-slate-600 hover:bg-slate-100"
                  >
                    +0.1s
                  </button>
                  <button
                    type="button"
                    onClick={() => nudgeTime(0.5)}
                    className="px-2 py-1 rounded-lg text-[11px] font-medium bg-white border border-slate-200 text-slate-600 hover:bg-slate-100"
                  >
                    +0.5s
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-2">
                {errorMsg && <span className="text-xs text-rose-600">{errorMsg}</span>}
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3.5 py-2 rounded-xl text-xs font-semibold text-slate-600 bg-white border border-slate-200 hover:bg-slate-100"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={handleConfirm}
                  className="px-4 py-2 rounded-xl text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 shadow-xs disabled:opacity-50"
                >
                  {submitting ? '⏳ 定格中...' : '📌 选定当前帧作为接戏参考'}
                </button>
              </div>
            </div>
          </>
        ) : (
          <div className="p-10 text-center text-sm text-slate-500">
            当前分幕还没有已生成的上游视频片段，请先生成前序片段后再选接戏帧。
          </div>
        )}
      </div>
    </div>,
    document.body
  );
};
