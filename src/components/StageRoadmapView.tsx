import { ArrowLeft, Lock } from 'lucide-react';
import type { NavSection } from './Sidebar';

interface StageRoadmapViewProps {
  section: Exclude<NavSection, 'campaigns' | 'clip-studio'>;
  onBackToCampaigns: () => void;
}

const STAGE_DETAILS: Record<
  Exclude<NavSection, 'campaigns' | 'clip-studio'>,
  { stageLabel: string; title: string; summary: string; items: string[] }
> = {
  'publish-queue': {
    stageLabel: 'Stage 3',
    title: 'Publish Queue',
    summary:
      'Review and approve every exported clip before posting, copy captions and hashtags, open output folders, and log published post URLs.',
    items: [
      'Store title, caption, hashtags, target platform, and planned publish date',
      'Explicit manual approval gate before any clip enters posted state',
      'One-click caption copy, folder open, and post URL attachment',
    ],
  },
  earnings: {
    stageLabel: 'Stage 4',
    title: 'Earnings Ledger',
    summary:
      'Track views, pending/approved/rejected submission statuses, and actual payouts broken down by campaign, platform, and month with CSV export.',
    items: [
      'Log view snapshots and submission payout status per post',
      'Summarize earnings by campaign, platform, and calendar month',
      'Export full ledger history to CSV for personal bookkeeping',
    ],
  },
};

export function StageRoadmapView({ section, onBackToCampaigns }: StageRoadmapViewProps) {
  const detail = STAGE_DETAILS[section];

  return (
    <div className="border border-slate-800 rounded-lg bg-[#111827] p-8 max-w-2xl">
      <div className="flex items-center gap-2 text-xs font-medium text-slate-400 mb-3">
        <Lock className="h-3.5 w-3.5 text-slate-500" />
        <span>{detail.stageLabel} · Scheduled Next</span>
      </div>
      <h2 className="font-display text-xl font-semibold text-slate-100">{detail.title}</h2>
      <p className="mt-2 text-sm text-slate-400 leading-relaxed">{detail.summary}</p>

      <ul className="mt-6 space-y-2.5 border-t border-slate-800 pt-5 text-sm text-slate-300">
        {detail.items.map((item) => (
          <li key={item} className="flex items-start gap-2.5">
            <span className="text-blue-400 font-mono-tabular">-</span>
            <span>{item}</span>
          </li>
        ))}
      </ul>

      <div className="mt-7 pt-5 border-t border-slate-800 flex items-center justify-between gap-4 flex-wrap">
        <span className="text-xs text-slate-500">
          Stage 1 is active now. Tell me when you are ready to build {detail.stageLabel}.
        </span>
        <button
          type="button"
          onClick={onBackToCampaigns}
          className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-500 transition-colors whitespace-nowrap"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Back to Campaigns</span>
        </button>
      </div>
    </div>
  );
}
