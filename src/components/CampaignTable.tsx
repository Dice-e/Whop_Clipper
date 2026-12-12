import {
  Archive,
  CheckCircle2,
  ExternalLink,
  FolderPlus,
  PauseCircle,
  Pencil,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import { safeHttpHref } from '../api/client';
import type { Campaign, Platform } from '../types/clipper';

interface CampaignTableProps {
  campaigns: Campaign[];
  totalCount: number;
  loading: boolean;
  selectedCampaignId: string | null;
  onSelectCampaign: (campaign: Campaign) => void;
  onEditCampaign: (campaign: Campaign) => void;
  onDeleteCampaign: (id: string) => Promise<void>;
  onCreateNew: () => void;
  onResetFilters: () => void;
}

function formatPlatformLabel(platform: Platform): string {
  if (platform === 'YouTube Shorts') return 'Shorts';
  if (platform === 'Instagram Reels') return 'Reels';
  return platform;
}

function formatDateDisplay(isoDate: string): { label: string; tone: 'normal' | 'warning' | 'overdue'; hint: string } {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const target = new Date(`${isoDate}T00:00:00`);
  if (Number.isNaN(target.getTime())) {
    return { label: isoDate, tone: 'normal', hint: '' };
  }

  const diffDays = Math.round((target.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
  const label = target.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

  if (diffDays < 0) {
    return { label, tone: 'overdue', hint: `${Math.abs(diffDays)}d ago` };
  }
  if (diffDays === 0) {
    return { label, tone: 'warning', hint: 'Due today' };
  }
  if (diffDays <= 5) {
    return { label, tone: 'warning', hint: `${diffDays}d left` };
  }
  return { label, tone: 'normal', hint: `${diffDays}d left` };
}

function StatusCell({ status }: { status: Campaign['status'] }) {
  if (status === 'active') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400 whitespace-nowrap">
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
        <span>Active</span>
      </span>
    );
  }
  if (status === 'paused') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-400 whitespace-nowrap">
        <PauseCircle className="h-3.5 w-3.5 shrink-0" />
        <span>Paused</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-400 whitespace-nowrap">
      <Archive className="h-3.5 w-3.5 shrink-0" />
      <span>Completed</span>
    </span>
  );
}

export function CampaignTable({
  campaigns,
  totalCount,
  loading,
  selectedCampaignId,
  onSelectCampaign,
  onEditCampaign,
  onDeleteCampaign,
  onCreateNew,
  onResetFilters,
}: CampaignTableProps) {
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  if (loading && campaigns.length === 0) {
    return (
      <div className="border border-slate-800 rounded-lg bg-[#111827] overflow-hidden">
        <div className="divide-y divide-slate-800/80">
          {[0, 1, 2, 3, 4].map((row) => (
            <div key={row} className="px-5 py-4 flex items-center justify-between gap-6 animate-pulse">
              <div className="space-y-2 flex-1">
                <div className="h-4 w-56 bg-slate-800 rounded" />
                <div className="h-3 w-40 bg-slate-800/70 rounded" />
              </div>
              <div className="h-4 w-28 bg-slate-800 rounded hidden md:block" />
              <div className="h-4 w-16 bg-slate-800 rounded" />
              <div className="h-4 w-20 bg-slate-800 rounded hidden sm:block" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (totalCount === 0) {
    return (
      <div className="border border-slate-800 rounded-lg bg-[#111827] px-6 py-12 text-center space-y-6">
        <div>
          <FolderPlus className="mx-auto h-9 w-9 text-slate-500 mb-3" />
          <h3 className="font-display text-base font-semibold text-slate-100">
            Start by importing your campaign brief &amp; materials
          </h3>
          <p className="mt-1.5 max-w-lg mx-auto text-sm text-slate-400">
            Drop the campaign&apos;s rules file, video files, or copy-pasted text—Whop Clipper extracts the rules checklist and feeds your footage through transcription, 9:16 export, review queue, and payout tracking.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 max-w-4xl mx-auto text-left">
          <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-3.5">
            <div className="text-xs font-semibold text-blue-400">1. Import Campaign</div>
            <p className="mt-1 text-[11px] text-slate-400 leading-relaxed">
              Drop your rules file (<span className="font-mono-tabular">.txt/.pdf</span>) or paste the Cliphouse brief to auto-fill pay rate, links, and checklist rules.
            </p>
          </div>
          <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-3.5">
            <div className="text-xs font-semibold text-blue-400">2. Clip Studio</div>
            <p className="mt-1 text-[11px] text-slate-400 leading-relaxed">
              Transcribe VODs locally (<span className="font-mono-tabular">faster-whisper</span>), generate AI hooks, verify rules, and export <span className="font-mono-tabular">9:16</span> MP4s with captions.
            </p>
          </div>
          <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-3.5">
            <div className="text-xs font-semibold text-blue-400">3. Publish Queue</div>
            <p className="mt-1 text-[11px] text-slate-400 leading-relaxed">
              Approve clips, copy AI-tailored captions &amp; hashtags, open the exported video folder, and save your live post link.
            </p>
          </div>
          <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-3.5">
            <div className="text-xs font-semibold text-blue-400">4. Earnings Ledger</div>
            <p className="mt-1 text-[11px] text-slate-400 leading-relaxed">
              Track views, pending vs. approved payouts per campaign &amp; platform, and export CSV reports.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onCreateNew}
          className="inline-flex items-center gap-2 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 transition-colors whitespace-nowrap"
        >
          Import or Add First Campaign
        </button>
      </div>
    );
  }

  if (campaigns.length === 0) {
    return (
      <div className="border border-slate-800 rounded-lg bg-[#111827] px-6 py-14 text-center">
        <h3 className="font-display text-base font-semibold text-slate-100">No matching campaigns</h3>
        <p className="mt-1.5 text-sm text-slate-400">
          Adjust your search query, platform filter, or status filter to view saved campaigns.
        </p>
        <button
          type="button"
          onClick={onResetFilters}
          className="mt-4 inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800/70 px-4 py-2 text-sm font-medium text-slate-200 hover:bg-slate-800 transition-colors whitespace-nowrap"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          <span>Reset Filters</span>
        </button>
      </div>
    );
  }

  async function handleConfirmDelete(id: string) {
    setDeletingId(id);
    try {
      await onDeleteCampaign(id);
      setConfirmDeleteId(null);
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div className="border border-slate-800 rounded-lg bg-[#111827] overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-slate-800 bg-[#0E131D] text-xs font-medium text-slate-400">
              <th scope="col" className="py-3 pl-5 pr-4">Campaign</th>
              <th scope="col" className="py-3 px-4 hidden md:table-cell">Platforms</th>
              <th scope="col" className="py-3 px-4 text-right whitespace-nowrap">Pay / 1K</th>
              <th scope="col" className="py-3 px-4 text-right whitespace-nowrap hidden sm:table-cell">Budget</th>
              <th scope="col" className="py-3 px-4 whitespace-nowrap hidden lg:table-cell">Deadline</th>
              <th scope="col" className="py-3 px-4 whitespace-nowrap">Status</th>
              <th scope="col" className="py-3 pl-3 pr-5 text-right whitespace-nowrap">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/80 text-sm">
            {campaigns.map((campaign) => {
              const isSelected = selectedCampaignId === campaign.id;
              const requiredRules = campaign.rules.filter((r) => r.isRequired).length;
              const deadlineInfo = formatDateDisplay(campaign.deadline);
              const safeCampaignHref = safeHttpHref(campaign.link);
              const isConfirming = confirmDeleteId === campaign.id;

              return (
                <tr
                  key={campaign.id}
                  onClick={() => onSelectCampaign(campaign)}
                  className={`cursor-pointer transition-colors ${
                    isSelected
                      ? 'bg-blue-500/8 hover:bg-blue-500/12'
                      : 'hover:bg-slate-800/45'
                  }`}
                >
                  {/* Campaign Name + Quiet Unboxed Metadata */}
                  <td className="py-3.5 pl-5 pr-4 min-w-[220px]">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-slate-100 truncate max-w-[280px] sm:max-w-[340px]">
                        {campaign.name}
                      </span>
                      {safeCampaignHref && (
                        <a
                          href={safeCampaignHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          title="Open Whop campaign link"
                          aria-label={`Open ${campaign.name} on Whop`}
                          className="text-slate-500 hover:text-blue-400 transition-colors shrink-0"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      )}
                    </div>
                    <div className="mt-1 flex items-center gap-1.5 text-xs text-slate-500 flex-wrap">
                      <span>
                        {campaign.rules.length} {campaign.rules.length === 1 ? 'rule' : 'rules'}
                        {requiredRules > 0 ? ` (${requiredRules} required)` : ''}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {campaign.clipsInProgressCount} in progress
                      </span>
                      <span className="md:hidden" aria-hidden="true">·</span>
                      <span className="md:hidden">
                        {campaign.allowedPlatforms.map(formatPlatformLabel).join(' · ')}
                      </span>
                    </div>
                  </td>

                  {/* Allowed Platforms (Zero-Pill Text) */}
                  <td className="py-3.5 px-4 hidden md:table-cell text-xs text-slate-300 whitespace-nowrap">
                    {campaign.allowedPlatforms.map(formatPlatformLabel).join(' · ')}
                  </td>

                  {/* Pay Rate */}
                  <td className="py-3.5 px-4 text-right font-mono-tabular text-sm font-medium text-emerald-400 whitespace-nowrap">
                    ${campaign.payPer1kViews.toFixed(2)}
                  </td>

                  {/* Budget */}
                  <td className="py-3.5 px-4 text-right font-mono-tabular whitespace-nowrap hidden sm:table-cell">
                    {(() => {
                      const remaining = Math.max(
                        0,
                        campaign.budget - campaign.receivedEarnings - campaign.expectedEarnings
                      );
                      const isLow = campaign.budget > 0 && remaining / campaign.budget <= 0.15;
                      return (
                        <>
                          <div className="text-sm text-slate-200">
                            ${campaign.budget.toLocaleString('en-US', { maximumFractionDigits: 0 })}
                          </div>
                          <div
                            className={`text-[11px] ${
                              remaining === 0 && campaign.budget > 0
                                ? 'text-red-400'
                                : isLow
                                  ? 'text-amber-400'
                                  : 'text-slate-500'
                            }`}
                          >
                            ${remaining.toLocaleString('en-US', { maximumFractionDigits: 0 })} left
                          </div>
                        </>
                      );
                    })()}
                  </td>

                  {/* Deadline */}
                  <td className="py-3.5 px-4 whitespace-nowrap hidden lg:table-cell">
                    <div className="font-mono-tabular text-xs text-slate-200">{deadlineInfo.label}</div>
                    <div
                      className={`text-[11px] ${
                        campaign.status === 'completed'
                          ? 'text-slate-500'
                          : deadlineInfo.tone === 'overdue'
                            ? 'text-red-400'
                            : deadlineInfo.tone === 'warning'
                              ? 'text-amber-400'
                              : 'text-slate-500'
                      }`}
                    >
                      {campaign.status === 'completed' ? 'Archived' : deadlineInfo.hint}
                    </div>
                  </td>

                  {/* Status */}
                  <td className="py-3.5 px-4 whitespace-nowrap">
                    <StatusCell status={campaign.status} />
                  </td>

                  {/* Actions */}
                  <td
                    className="py-3.5 pl-3 pr-5 text-right whitespace-nowrap"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {isConfirming ? (
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={deletingId === campaign.id}
                          onClick={() => handleConfirmDelete(campaign.id)}
                          className="rounded px-2.5 py-1 text-xs font-medium bg-red-600 text-white hover:bg-red-500 disabled:opacity-50 transition-colors"
                        >
                          {deletingId === campaign.id ? 'Deleting...' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="rounded px-2 py-1 text-xs font-medium text-slate-400 hover:bg-slate-800 hover:text-slate-100 transition-colors"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => onEditCampaign(campaign)}
                          title="Edit campaign"
                          aria-label={`Edit ${campaign.name}`}
                          className="rounded-md p-2 text-slate-400 hover:bg-slate-800 hover:text-slate-100 transition-colors"
                        >
                          <Pencil className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(campaign.id)}
                          title="Delete campaign"
                          aria-label={`Delete ${campaign.name}`}
                          className="rounded-md p-2 text-slate-400 hover:bg-red-500/15 hover:text-red-400 transition-colors"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
