import React from 'react';
import type { PlanPhasePreview } from '../../../lib/DirectorConversation.js';
import { PlanHierarchyTree } from './PlanHierarchyTree.js';

interface ProposalCardProps {
  proposal: any;
  onApprove: () => void;
  disabled?: boolean;
  accentClassName?: string;
}

export const ProposalCard: React.FC<ProposalCardProps> = ({
  proposal,
  onApprove,
  disabled = false,
  accentClassName = 'bg-slate-900 hover:bg-slate-800',
}) => {
  const title = proposal.title || '制片工序方案';
  const description = typeof proposal.description === 'string' ? proposal.description.trim() : '';
  const operations = Array.isArray(proposal.operations) ? proposal.operations : [];
  const planPhases: PlanPhasePreview[] | undefined =
    Array.isArray(proposal.planPhases) && proposal.planPhases.length > 0
      ? proposal.planPhases
      : undefined;
  const isMultiPhase = Boolean(planPhases);

  const singleStepDiffers =
    !isMultiPhase &&
    operations.length === 1 &&
    operations[0]?.title &&
    operations[0].title !== title;

  const badgeText = planPhases
    ? `联合计划 · ${planPhases.length} 阶段`
    : operations.length > 1
    ? `执行计划 · ${operations.length} 步`
    : '待确认方案';

  return (
    <div className="mt-3 rounded-xl border border-slate-200/90 bg-slate-50/75 overflow-hidden shadow-xs">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 px-3.5 py-2 border-b border-slate-200/70 bg-white/70">
        <div className="flex items-center gap-2 text-[11px] font-medium text-slate-600">
          <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />
          <span>{badgeText}</span>
        </div>
        <span className="text-[10px] font-medium text-amber-700 bg-amber-50 border border-amber-200/70 px-1.5 py-0.5 rounded">
          待授权
        </span>
      </div>

      {/* Body */}
      <div className="px-3.5 py-3 space-y-2.5">
        <div className="text-[13px] font-semibold text-slate-900 leading-snug">{title}</div>

        {singleStepDiffers && (
          <div className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 bg-white border border-slate-200/80 rounded-md px-2 py-0.5">
            <span className="w-1 h-1 rounded-full bg-slate-400" />
            <span>{operations[0].title}</span>
          </div>
        )}

        {description && (
          <div className="whitespace-pre-wrap text-xs leading-relaxed text-slate-600">{description}</div>
        )}

        {planPhases ? (
          <PlanHierarchyTree planPhases={planPhases} />
        ) : operations.length > 1 ? (
          <div className="rounded-lg border border-slate-200/80 bg-white divide-y divide-slate-100 max-h-48 overflow-y-auto">
            {operations.map((op: any, index: number) => (
              <div
                key={index}
                className="flex items-center justify-between gap-2.5 px-2.5 py-1.5 text-[11px] text-slate-700"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-4 h-4 rounded bg-slate-100 text-slate-500 font-mono text-[10px] font-semibold flex items-center justify-center shrink-0">
                    {index + 1}
                  </span>
                  <span className="truncate">{op.title || `步骤 ${index + 1}`}</span>
                </div>
                {op.tool && (
                  <span className="text-[10px] text-slate-400 font-mono shrink-0 hidden sm:inline">
                    {op.tool}
                  </span>
                )}
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between gap-3 px-3.5 py-2 border-t border-slate-200/70 bg-white/60">
        <span className="text-[11px] text-slate-400 truncate">可直接回复修改意见</span>
        <button
          type="button"
          onClick={onApprove}
          disabled={disabled}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 ${accentClassName} text-white font-medium rounded-lg text-xs transition shadow-xs disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer shrink-0`}
        >
          <svg className="w-3.5 h-3.5" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <path d="M4.5 3.25a.75.75 0 0 1 1.14-.64l7.25 4.5a.75.75 0 0 1 0 1.28l-7.25 4.5A.75.75 0 0 1 4.5 12.25v-9Z" />
          </svg>
          <span>批准执行</span>
        </button>
      </div>
    </div>
  );
};
