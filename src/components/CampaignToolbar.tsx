import { ArrowUpDown, RefreshCw, RotateCcw, Search } from 'lucide-react';
import type { CampaignStatus, Platform } from '../types/clipper';
import { ALL_PLATFORMS } from '../types/clipper';

export type SortOption =
  | 'pay-desc'
  | 'pay-asc'
  | 'deadline-asc'
  | 'deadline-desc'
  | 'budget-desc';

interface CampaignToolbarProps {
  search: string;
  onSearchChange: (val: string) => void;
  platformFilter: Platform | 'All';
  onPlatformFilterChange: (platform: Platform | 'All') => void;
  statusFilter: CampaignStatus | 'all';
  onStatusFilterChange: (status: CampaignStatus | 'all') => void;
  sortBy: SortOption;
  onSortByChange: (sort: SortOption) => void;
  filteredCount: number;
  totalCount: number;
  onResetFilters: () => void;
  onSyncWhop?: () => void;
  syncingWhop?: boolean;
}

export function CampaignToolbar({
  search,
  onSearchChange,
  platformFilter,
  onPlatformFilterChange,
  statusFilter,
  onStatusFilterChange,
  sortBy,
  onSortByChange,
  filteredCount,
  totalCount,
  onResetFilters,
  onSyncWhop,
  syncingWhop,
}: CampaignToolbarProps) {
  const hasActiveFilter =
    search.trim().length > 0 || platformFilter !== 'All' || statusFilter !== 'all';

  return (
    <div className="space-y-3">
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        {/* Search + Platform Filter Buttons */}
        <div className="flex flex-col sm:flex-row sm:items-center gap-3 flex-1 min-w-0">
          <div className="relative w-full sm:w-72 shrink-0">
            <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-500" />
            <input
              type="search"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Search campaigns or rules..."
              aria-label="Search campaigns or rules"
              className="w-full rounded-md border border-slate-800 bg-[#111827] pl-9 pr-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>

          <div
            role="group"
            aria-label="Filter by platform"
            className="flex items-center gap-1 rounded-md border border-slate-800 bg-[#111827] p-1 overflow-x-auto"
          >
            {(['All', ...ALL_PLATFORMS] as const).map((plat) => {
              const active = platformFilter === plat;
              const shortLabel =
                plat === 'YouTube Shorts'
                  ? 'Shorts'
                  : plat === 'Instagram Reels'
                    ? 'Reels'
                    : plat;
              return (
                <button
                  key={plat}
                  type="button"
                  onClick={() => onPlatformFilterChange(plat)}
                  className={`px-2.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-blue-600 text-white'
                      : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/70'
                  }`}
                >
                  {shortLabel}
                </button>
              );
            })}
          </div>
        </div>

        {/* Status Filter + Sort Select */}
        <div className="flex items-center gap-2.5 flex-wrap sm:flex-nowrap shrink-0">
          <select
            value={statusFilter}
            onChange={(e) => onStatusFilterChange(e.target.value as CampaignStatus | 'all')}
            aria-label="Filter by status"
            className="rounded-md border border-slate-800 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-200 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
          >
            <option value="all">All statuses</option>
            <option value="active">Active only</option>
            <option value="paused">Paused only</option>
            <option value="completed">Completed only</option>
          </select>

          <div className="relative flex items-center">
            <ArrowUpDown className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-slate-400" />
            <select
              value={sortBy}
              onChange={(e) => onSortByChange(e.target.value as SortOption)}
              aria-label="Sort campaigns"
              className="rounded-md border border-slate-800 bg-[#111827] pl-8 pr-3 py-2 text-xs font-medium text-slate-200 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
            >
              <option value="pay-desc">Pay rate: High to low</option>
              <option value="pay-asc">Pay rate: Low to high</option>
              <option value="deadline-asc">Deadline: Soonest first</option>
              <option value="deadline-desc">Deadline: Latest first</option>
              <option value="budget-desc">Budget: High to low</option>
            </select>
          </div>

          {onSyncWhop && (
            <button
              type="button"
              disabled={syncingWhop}
              onClick={onSyncWhop}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-800 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 text-blue-400 ${syncingWhop ? 'animate-spin' : ''}`} />
              <span>{syncingWhop ? 'Syncing...' : 'Sync Whop API'}</span>
            </button>
          )}

          {hasActiveFilter && (
            <button
              type="button"
              onClick={onResetFilters}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-800 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-slate-100 transition-colors whitespace-nowrap shrink-0"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Reset</span>
            </button>
          )}
        </div>
      </div>

      {/* Quiet count line */}
      <div className="flex items-center justify-between text-xs text-slate-500">
        <span>
          Showing <span className="font-mono-tabular text-slate-300">{filteredCount}</span> of{' '}
          <span className="font-mono-tabular text-slate-300">{totalCount}</span> campaigns
        </span>
        <span className="hidden sm:inline">Click any campaign row to inspect rules & links</span>
      </div>
    </div>
  );
}
