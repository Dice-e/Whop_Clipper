import {
  Archive,
  Check,
  CheckCircle2,
  ExternalLink,
  FileText,
  FileVideo,
  Film,
  Package,
  PauseCircle,
  Pencil,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { safeHttpHref } from '../api/client';
import type { Campaign } from '../types/clipper';

interface CampaignDetailDrawerProps {
  campaign: Campaign | null;
  onClose: () => void;
  onEdit: (campaign: Campaign) => void;
  onDelete: (id: string) => Promise<void>;
}

export function CampaignDetailDrawer({
  campaign,
  onClose,
  onEdit,
  onDelete,
}: CampaignDetailDrawerProps) {
  const [checkedPreviewIds, setCheckedPreviewIds] = useState<Record<string, boolean>>({});
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    setCheckedPreviewIds({});
    setConfirmDelete(false);
  }, [campaign?.id]);

  useEffect(() => {
    if (!campaign) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [campaign, onClose]);

  if (!campaign) return null;

  const safeWhopLink = safeHttpHref(campaign.link);
  const safeFootageLink = safeHttpHref(campaign.sourceFootageLink);

  function toggleRulePreview(ruleId: string) {
    setCheckedPreviewIds((prev) => ({ ...prev, [ruleId]: !prev[ruleId] }));
  }

  async function handleDelete() {
    if (!campaign) return;
    setDeleting(true);
    try {
      await onDelete(campaign.id);
      onClose();
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <div
        className="fixed inset-0 bg-black/60 backdrop-blur-xs"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        aria-label="Campaign details"
        className="relative z-10 flex h-full w-full max-w-lg flex-col border-l border-slate-800 bg-[#111827] text-slate-100"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-800 px-6 py-5">
          <div className="min-w-0 space-y-1.5">
            <div className="flex items-center gap-2 text-xs">
              {campaign.status === 'active' && (
                <span className="inline-flex items-center gap-1.5 font-medium text-emerald-400">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  <span>Active</span>
                </span>
              )}
              {campaign.status === 'paused' && (
                <span className="inline-flex items-center gap-1.5 font-medium text-amber-400">
                  <PauseCircle className="h-3.5 w-3.5" />
                  <span>Paused</span>
                </span>
              )}
              {campaign.status === 'completed' && (
                <span className="inline-flex items-center gap-1.5 font-medium text-slate-400">
                  <Archive className="h-3.5 w-3.5" />
                  <span>Completed</span>
                </span>
              )}
              <span className="text-slate-600" aria-hidden="true">·</span>
              <span className="font-mono-tabular text-slate-400">Deadline {campaign.deadline}</span>
            </div>
            <h2 className="font-display text-lg font-semibold text-slate-100 leading-snug text-balance">
              {campaign.name}
            </h2>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close campaign details"
            className="rounded-md p-2 text-slate-400 hover:bg-slate-800 hover:text-slate-100 transition-colors shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto px-6 py-6 space-y-6">
          {/* Core Metrics Grid */}
          <div className="grid grid-cols-2 gap-4 border border-slate-800 rounded-lg bg-[#0E131D] p-4">
            <div>
              <div className="text-xs text-slate-400">Pay per 1,000 Views</div>
              <div className="mt-1 font-mono-tabular text-lg font-semibold text-emerald-400">
                ${campaign.payPer1kViews.toFixed(2)}
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-400">Campaign Budget</div>
              <div className="mt-1 font-mono-tabular text-lg font-semibold text-slate-100">
                ${campaign.budget.toLocaleString('en-US', { maximumFractionDigits: 0 })}
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-400">Views & Clips</div>
              <div className="mt-1 font-mono-tabular text-sm font-medium text-slate-200">
                {campaign.totalViews.toLocaleString('en-US')} views · {campaign.clipsInProgressCount} active
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-400">Received / Expected</div>
              <div className="mt-1 font-mono-tabular text-sm font-medium text-slate-200">
                <span className="text-emerald-400">${campaign.receivedEarnings.toFixed(2)}</span>
                <span className="text-slate-500"> / </span>
                <span className="text-amber-400">${campaign.expectedEarnings.toFixed(2)}</span>
              </div>
            </div>
          </div>

          {/* Platforms & External Links */}
          <div className="space-y-3 border-b border-slate-800/80 pb-5">
            <div>
              <div className="text-xs font-medium text-slate-400">Allowed Platforms</div>
              <div className="mt-1 text-sm text-slate-200">
                {campaign.allowedPlatforms.join(' · ')}
              </div>
            </div>

            {campaign.requiredOverlayText?.trim() && (
              <div>
                <div className="text-xs font-medium text-slate-400">Required On-Screen Text (Whole Clip)</div>
                <div className="mt-1 rounded border border-slate-800 bg-[#0E131D] px-3 py-1.5 text-xs text-slate-200">
                  {campaign.requiredOverlayText}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              {safeWhopLink ? (
                <a
                  href={safeWhopLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-between gap-2 rounded-md border border-slate-800 bg-[#0E131D] px-3.5 py-2.5 text-xs font-medium text-slate-200 hover:border-blue-500/50 hover:text-blue-400 transition-colors"
                >
                  <span className="truncate">Open Whop Campaign</span>
                  <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                </a>
              ) : (
                <div className="rounded-md border border-slate-800/70 bg-[#0E131D] px-3.5 py-2.5 text-xs text-slate-500">
                  No valid campaign link
                </div>
              )}

              {safeFootageLink ? (
                <a
                  href={safeFootageLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-between gap-2 rounded-md border border-slate-800 bg-[#0E131D] px-3.5 py-2.5 text-xs font-medium text-slate-200 hover:border-blue-500/50 hover:text-blue-400 transition-colors"
                >
                  <span className="inline-flex items-center gap-1.5 truncate">
                    <Film className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                    <span className="truncate">Source Footage</span>
                  </span>
                  <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                </a>
              ) : (
                <div className="rounded-md border border-slate-800/70 bg-[#0E131D] px-3.5 py-2.5 text-xs text-slate-500">
                  No source footage link
                </div>
              )}
            </div>
          </div>

          {/* Structured Campaign Rules Checklist */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="font-display text-sm font-semibold text-slate-100">
                Campaign Rules Checklist
              </h3>
              <span className="text-xs text-slate-500">
                Synced with Clip Studio verification
              </span>
            </div>

            {campaign.rules.length === 0 ? (
              <p className="text-sm text-slate-400 border border-dashed border-slate-800 rounded-md p-4">
                No checklist rules added yet. Edit this campaign to add or import rules.
              </p>
            ) : (
              <ul className="divide-y divide-slate-800/80 border border-slate-800 rounded-lg bg-[#0E131D]">
                {campaign.rules.map((rule) => {
                  const checked = Boolean(checkedPreviewIds[rule.id]);
                  return (
                    <li key={rule.id}>
                      <button
                        type="button"
                        onClick={() => toggleRulePreview(rule.id)}
                        className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-slate-800/35 transition-colors"
                      >
                        <span
                          className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${
                            checked
                              ? 'border-blue-500 bg-blue-600 text-white'
                              : 'border-slate-600 bg-transparent'
                          }`}
                        >
                          {checked && <Check className="h-3 w-3" />}
                        </span>
                        <span className="flex-1 space-y-0.5">
                          <span
                            className={`block text-sm leading-snug ${
                              checked ? 'text-slate-400 line-through' : 'text-slate-200'
                            }`}
                          >
                            {rule.ruleText}
                          </span>
                          <span className="block text-[11px] text-slate-500">
                            {rule.isRequired ? 'Required for payout' : 'Recommended guideline'}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Given Campaign Materials */}
          {campaign.materials && campaign.materials.length > 0 && (
            <div className="space-y-3 border-t border-slate-800/80 pt-5">
              <h3 className="font-display text-sm font-semibold text-slate-100">
                Given Campaign Materials ({campaign.materials.length})
              </h3>
              <ul className="divide-y divide-slate-800/80 border border-slate-800 rounded-lg bg-[#0E131D]">
                {campaign.materials.map((mat) => (
                  <li key={mat.id} className="flex items-center gap-3 px-4 py-2.5 text-xs">
                    {mat.materialType === 'video' ? (
                      <FileVideo className="h-4 w-4 text-blue-400 shrink-0" />
                    ) : mat.materialType === 'brief' ? (
                      <FileText className="h-4 w-4 text-emerald-400 shrink-0" />
                    ) : (
                      <Package className="h-4 w-4 text-amber-400 shrink-0" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-slate-200 truncate">{mat.fileName}</div>
                      {mat.filePath && mat.filePath !== mat.fileName && (
                        <div className="font-mono-tabular text-[11px] text-slate-500 truncate">
                          {mat.filePath}
                        </div>
                      )}
                    </div>
                    <span className="text-[11px] uppercase tracking-wide text-slate-400 shrink-0">
                      {mat.materialType}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="border-t border-slate-800 bg-[#0E131D] px-6 py-4 flex items-center justify-between gap-3">
          {confirmDelete ? (
            <div className="flex items-center gap-2 w-full justify-between">
              <span className="text-xs text-red-400 font-medium">Delete this campaign permanently?</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="rounded-md border border-slate-700 px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={deleting}
                  onClick={handleDelete}
                  className="rounded-md bg-red-600 px-3 py-2 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50 transition-colors"
                >
                  {deleting ? 'Deleting...' : 'Confirm Delete'}
                </button>
              </div>
            </div>
          ) : (
            <>
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-800 px-3.5 py-2 text-xs font-medium text-slate-300 hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-400 transition-colors whitespace-nowrap"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Delete</span>
              </button>

              <button
                type="button"
                onClick={() => onEdit(campaign)}
                className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-500 transition-colors whitespace-nowrap"
              >
                <Pencil className="h-3.5 w-3.5" />
                <span>Edit Campaign</span>
              </button>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
