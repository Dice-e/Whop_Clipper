import type { DashboardSummary } from '../types/clipper';

interface KpiStripProps {
  summary: DashboardSummary | null;
  loading: boolean;
}

function formatCurrency(value: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

function formatViews(value: number): string {
  return new Intl.NumberFormat('en-US').format(value);
}

export function KpiStrip({ summary, loading }: KpiStripProps) {
  if (loading && !summary) {
    return (
      <section aria-label="Dashboard metrics" className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 border border-slate-800 rounded-lg bg-[#111827] divide-y sm:divide-y-0 sm:divide-x divide-slate-800">
        {[0, 1, 2, 3].map((idx) => (
          <div key={idx} className="p-5 space-y-2.5 animate-pulse">
            <div className="h-3.5 w-28 bg-slate-800 rounded" />
            <div className="h-7 w-24 bg-slate-800 rounded" />
            <div className="h-3 w-36 bg-slate-800/70 rounded" />
          </div>
        ))}
      </section>
    );
  }

  const data = summary ?? {
    activeCampaigns: 0,
    totalCampaigns: 0,
    clipsInProgress: 0,
    totalViews: 0,
    expectedEarnings: 0,
    receivedEarnings: 0,
  };

  return (
    <section
      aria-label="Dashboard metrics"
      className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 border border-slate-800 rounded-lg bg-[#111827] divide-y sm:divide-y-0 sm:divide-x divide-slate-800"
    >
      {/* Active Campaigns */}
      <div className="p-5 flex flex-col justify-between gap-1.5">
        <span className="text-xs font-medium text-slate-400">Active Campaigns</span>
        <div className="font-mono-tabular text-2xl font-semibold text-slate-100 tracking-tight">
          {data.activeCampaigns}
        </div>
        <span className="text-xs text-slate-500">
          {data.totalCampaigns} {data.totalCampaigns === 1 ? 'campaign' : 'campaigns'} saved locally
        </span>
      </div>

      {/* Clips in Progress */}
      <div className="p-5 flex flex-col justify-between gap-1.5">
        <span className="text-xs font-medium text-slate-400">Clips in Progress</span>
        <div className="font-mono-tabular text-2xl font-semibold text-amber-400 tracking-tight">
          {data.clipsInProgress}
        </div>
        <span className="text-xs text-slate-500">Queued for editing & review</span>
      </div>

      {/* Total Views */}
      <div className="p-5 flex flex-col justify-between gap-1.5">
        <span className="text-xs font-medium text-slate-400">Total Views</span>
        <div className="font-mono-tabular text-2xl font-semibold text-slate-100 tracking-tight">
          {formatViews(data.totalViews)}
        </div>
        <span className="text-xs text-slate-500">Logged across campaign posts</span>
      </div>

      {/* Expected & Received Earnings */}
      <div className="p-5 flex flex-col justify-between gap-1.5">
        <span className="text-xs font-medium text-slate-400">Received & Expected Earnings</span>
        <div className="flex items-baseline gap-2.5 flex-wrap">
          <span className="font-mono-tabular text-2xl font-semibold text-emerald-400 tracking-tight">
            {formatCurrency(data.receivedEarnings)}
          </span>
          <span className="text-xs text-slate-500">received</span>
        </div>
        <div className="flex items-center gap-1.5 text-xs text-slate-400">
          <span className="font-mono-tabular text-amber-400 font-medium">
            {formatCurrency(data.expectedEarnings)}
          </span>
          <span className="text-slate-500">pending payout</span>
        </div>
      </div>
    </section>
  );
}
