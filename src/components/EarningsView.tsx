import {
  AlertCircle,
  Calculator,
  CheckCircle2,
  Clock,
  DollarSign,
  Download,
  ExternalLink,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import {
  createSubmissionApi,
  deleteSubmissionApi,
  fetchEarningsLedgerApi,
  getEarningsCsvDownloadUrl,
  safeHttpHref,
  updateSubmissionApi,
} from '../api/client';
import type {
  Campaign,
  EarningsBreakdownRow,
  EarningsLedgerResponse,
  EarningsSubmission,
  Platform,
  SubmissionStatus,
} from '../types/clipper';
import { ALL_PLATFORMS } from '../types/clipper';

interface EarningsViewProps {
  campaigns: Campaign[];
  onWorkspaceChanged: () => Promise<void>;
  onCreateCampaign: () => void;
}

function getTodayDate(): string {
  return new Date().toISOString().slice(0, 10);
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

function formatMonthLabel(monthKey: string): string {
  if (!/^\d{4}-\d{2}$/.test(monthKey)) return monthKey;
  const [year, month] = monthKey.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, 1));
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

interface BreakdownColumnProps {
  title: string;
  emptyText: string;
  rows: EarningsBreakdownRow[];
  formatLabel?: (row: EarningsBreakdownRow) => string;
}

function BreakdownColumn({ title, emptyText, rows, formatLabel }: BreakdownColumnProps) {
  return (
    <div className="p-5 flex flex-col gap-3">
      <div className="flex items-center justify-between border-b border-slate-800/80 pb-2.5">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">{title}</h3>
        <span className="font-mono-tabular text-xs text-slate-500">
          {rows.length} {rows.length === 1 ? 'group' : 'groups'}
        </span>
      </div>

      {rows.length === 0 ? (
        <p className="text-xs text-slate-500 py-4">{emptyText}</p>
      ) : (
        <div className="divide-y divide-slate-800/70">
          {rows.map((row) => (
            <div key={row.key} className="py-2.5 first:pt-0 last:pb-0 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-medium text-slate-200 truncate">
                  {formatLabel ? formatLabel(row) : row.label}
                </div>
                <div className="font-mono-tabular text-xs text-slate-500">
                  {row.postCount} {row.postCount === 1 ? 'post' : 'posts'} · {formatViews(row.totalViews)} views
                </div>
              </div>
              <div className="text-right shrink-0">
                <div className="font-mono-tabular text-sm font-semibold text-emerald-400">
                  {formatCurrency(row.approvedPayout)}
                </div>
                {row.pendingPayout > 0 && (
                  <div className="font-mono-tabular text-xs text-amber-400">
                    +{formatCurrency(row.pendingPayout)} pending
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function EarningsView({
  campaigns,
  onWorkspaceChanged,
  onCreateCampaign,
}: EarningsViewProps) {
  const [ledger, setLedger] = useState<EarningsLedgerResponse | null>(null);
  const [availableMonths, setAvailableMonths] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Filters
  const [campaignFilter, setCampaignFilter] = useState<string>('all');
  const [platformFilter, setPlatformFilter] = useState<Platform | 'All'>('All');
  const [statusFilter, setStatusFilter] = useState<SubmissionStatus | 'all'>('all');
  const [monthFilter, setMonthFilter] = useState<string>('all');

  // Inline delete confirm
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Add / Edit modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingSub, setEditingSub] = useState<EarningsSubmission | null>(null);
  const [formCampaignId, setFormCampaignId] = useState('');
  const [formTitle, setFormTitle] = useState('');
  const [formUrl, setFormUrl] = useState('');
  const [formPlatform, setFormPlatform] = useState<Platform>('TikTok');
  const [formPostedDate, setFormPostedDate] = useState(getTodayDate);
  const [formViews, setFormViews] = useState('0');
  const [formStatus, setFormStatus] = useState<SubmissionStatus>('pending');
  const [formPayout, setFormPayout] = useState('0.00');
  const [formNotes, setFormNotes] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const activeFilters = useMemo(
    () => ({
      campaignId: campaignFilter,
      platform: platformFilter,
      status: statusFilter,
      month: monthFilter,
    }),
    [campaignFilter, platformFilter, statusFilter, monthFilter]
  );

  const hasActiveFilters =
    campaignFilter !== 'all' ||
    platformFilter !== 'All' ||
    statusFilter !== 'all' ||
    monthFilter !== 'all';

  const loadLedger = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [filteredData, unfilteredData] = await Promise.all([
        fetchEarningsLedgerApi(activeFilters),
        hasActiveFilters ? fetchEarningsLedgerApi() : Promise.resolve(null),
      ]);
      setLedger(filteredData);
      const monthSource = unfilteredData ?? filteredData;
      setAvailableMonths(monthSource.byMonth.map((m) => m.key));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load earnings ledger.');
    } finally {
      setLoading(false);
    }
  }, [activeFilters, hasActiveFilters]);

  useEffect(() => {
    loadLedger();
  }, [loadLedger]);

  function resetFilters() {
    setCampaignFilter('all');
    setPlatformFilter('All');
    setStatusFilter('all');
    setMonthFilter('all');
  }

  function openCreateModal() {
    const defaultCampaign = campaigns.find((c) => c.status === 'active') ?? campaigns[0];
    setEditingSub(null);
    setFormCampaignId(defaultCampaign?.id ?? '');
    setFormTitle('');
    setFormUrl('');
    setFormPlatform(defaultCampaign?.allowedPlatforms[0] ?? 'TikTok');
    setFormPostedDate(getTodayDate());
    setFormViews('0');
    setFormStatus('pending');
    setFormPayout('0.00');
    setFormNotes('');
    setFormError(null);
    setModalOpen(true);
  }

  function openEditModal(sub: EarningsSubmission) {
    setEditingSub(sub);
    setFormCampaignId(sub.campaignId);
    setFormTitle(sub.postTitle);
    setFormUrl(sub.postUrl);
    setFormPlatform(sub.platform);
    setFormPostedDate(sub.postedDate);
    setFormViews(String(sub.views));
    setFormStatus(sub.status);
    setFormPayout(sub.payout.toFixed(2));
    setFormNotes(sub.notes);
    setFormError(null);
    setModalOpen(true);
  }

  const selectedFormCampaign = useMemo(
    () => campaigns.find((c) => c.id === formCampaignId) ?? null,
    [campaigns, formCampaignId]
  );

  function handleCalculateFromRate() {
    if (!selectedFormCampaign) return;
    const viewsNum = Math.max(0, Number(formViews) || 0);
    const calculated = Math.round((viewsNum / 1000) * selectedFormCampaign.payPer1kViews * 100) / 100;
    setFormPayout(calculated.toFixed(2));
  }

  async function handleSaveSubmission(e: FormEvent) {
    e.preventDefault();
    setFormError(null);

    if (!formCampaignId) {
      setFormError('Select a campaign.');
      return;
    }
    if (!formTitle.trim()) {
      setFormError('Enter a post title.');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(formPostedDate)) {
      setFormError('Posted date must be YYYY-MM-DD.');
      return;
    }
    if (formUrl.trim() && !safeHttpHref(formUrl.trim())) {
      setFormError('Post link must be a valid http:// or https:// URL.');
      return;
    }

    const views = Math.max(0, Math.round(Number(formViews) || 0));
    const payout = Math.max(0, Math.round((Number(formPayout) || 0) * 100) / 100);

    setSaving(true);
    try {
      if (editingSub) {
        await updateSubmissionApi(editingSub.id, {
          campaignId: formCampaignId,
          postTitle: formTitle.trim(),
          postUrl: formUrl.trim(),
          platform: formPlatform,
          postedDate: formPostedDate,
          views,
          status: formStatus,
          payout,
          notes: formNotes.trim(),
        });
      } else {
        await createSubmissionApi({
          campaignId: formCampaignId,
          postTitle: formTitle.trim(),
          postUrl: formUrl.trim(),
          platform: formPlatform,
          postedDate: formPostedDate,
          views,
          status: formStatus,
          payout,
          notes: formNotes.trim(),
        });
      }
      setModalOpen(false);
      await Promise.all([loadLedger(), onWorkspaceChanged()]);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to save submission.');
    } finally {
      setSaving(false);
    }
  }

  async function handleQuickStatusChange(sub: EarningsSubmission, nextStatus: SubmissionStatus) {
    if (sub.status === nextStatus) return;
    setError(null);
    try {
      await updateSubmissionApi(sub.id, { status: nextStatus });
      await Promise.all([loadLedger(), onWorkspaceChanged()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update status.');
    }
  }

  async function handleDeleteSubmission(id: string) {
    setDeletingId(id);
    setError(null);
    try {
      await deleteSubmissionApi(id);
      setConfirmDeleteId(null);
      await Promise.all([loadLedger(), onWorkspaceChanged()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete submission.');
    } finally {
      setDeletingId(null);
    }
  }

  const totals = ledger?.totals ?? {
    totalPosts: 0,
    totalViews: 0,
    pendingPayout: 0,
    approvedPayout: 0,
    pendingCount: 0,
    approvedCount: 0,
    rejectedCount: 0,
  };

  const submissions = ledger?.submissions ?? [];
  const csvDownloadUrl = getEarningsCsvDownloadUrl(activeFilters);

  return (
    <div className="space-y-6">
      {error && (
        <div className="flex items-center justify-between gap-4 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200">
          <div className="flex items-center gap-2.5">
            <AlertCircle className="h-4 w-4 text-red-400 shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={loadLedger}
            className="rounded border border-red-500/40 px-3 py-1 text-xs font-medium text-red-200 hover:bg-red-500/20 transition-colors whitespace-nowrap shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* Stage 4 Summary Strip */}
      <section
        aria-label="Earnings summary"
        className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 border border-slate-800 rounded-lg bg-[#111827] divide-y sm:divide-y-0 sm:divide-x divide-slate-800"
      >
        <div className="p-5 flex flex-col justify-between gap-1.5">
          <span className="text-xs font-medium text-slate-400">Logged Views</span>
          <div className="font-mono-tabular text-2xl font-semibold text-slate-100 tracking-tight">
            {formatViews(totals.totalViews)}
          </div>
          <span className="text-xs text-slate-500">
            {hasActiveFilters ? 'Matching active filters' : 'Across all recorded posts'}
          </span>
        </div>

        <div className="p-5 flex flex-col justify-between gap-1.5">
          <span className="text-xs font-medium text-slate-400">Approved Payout</span>
          <div className="font-mono-tabular text-2xl font-semibold text-emerald-400 tracking-tight">
            {formatCurrency(totals.approvedPayout)}
          </div>
          <span className="text-xs text-slate-500">
            {totals.approvedCount} approved {totals.approvedCount === 1 ? 'post' : 'posts'}
          </span>
        </div>

        <div className="p-5 flex flex-col justify-between gap-1.5">
          <span className="text-xs font-medium text-slate-400">Pending Payout</span>
          <div className="font-mono-tabular text-2xl font-semibold text-amber-400 tracking-tight">
            {formatCurrency(totals.pendingPayout)}
          </div>
          <span className="text-xs text-slate-500">
            {totals.pendingCount} awaiting approval
          </span>
        </div>

        <div className="p-5 flex flex-col justify-between gap-1.5">
          <span className="text-xs font-medium text-slate-400">Submission Counts</span>
          <div className="font-mono-tabular text-2xl font-semibold text-slate-100 tracking-tight">
            {totals.totalPosts}
          </div>
          <span className="font-mono-tabular text-xs text-slate-500">
            {totals.approvedCount} approved · {totals.pendingCount} pending · {totals.rejectedCount} rejected
          </span>
        </div>
      </section>

      {/* Filter & Export Toolbar */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#111827] p-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <select
            aria-label="Filter by campaign"
            value={campaignFilter}
            onChange={(e) => setCampaignFilter(e.target.value)}
            className="rounded-md border border-slate-700/80 bg-[#0B0F17] px-3 py-2 text-xs sm:text-sm text-slate-200 focus:border-blue-500 focus:outline-none"
          >
            <option value="all">All Campaigns</option>
            {campaigns.map((camp) => (
              <option key={camp.id} value={camp.id}>
                {camp.name}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by platform"
            value={platformFilter}
            onChange={(e) => setPlatformFilter(e.target.value as Platform | 'All')}
            className="rounded-md border border-slate-700/80 bg-[#0B0F17] px-3 py-2 text-xs sm:text-sm text-slate-200 focus:border-blue-500 focus:outline-none"
          >
            <option value="All">All Platforms</option>
            {ALL_PLATFORMS.map((platform) => (
              <option key={platform} value={platform}>
                {platform}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by submission status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as SubmissionStatus | 'all')}
            className="rounded-md border border-slate-700/80 bg-[#0B0F17] px-3 py-2 text-xs sm:text-sm text-slate-200 focus:border-blue-500 focus:outline-none"
          >
            <option value="all">All Statuses</option>
            <option value="pending">Pending</option>
            <option value="approved">Approved</option>
            <option value="rejected">Rejected</option>
          </select>

          <select
            aria-label="Filter by month"
            value={monthFilter}
            onChange={(e) => setMonthFilter(e.target.value)}
            className="rounded-md border border-slate-700/80 bg-[#0B0F17] px-3 py-2 text-xs sm:text-sm text-slate-200 focus:border-blue-500 focus:outline-none"
          >
            <option value="all">All Months</option>
            {availableMonths.map((m) => (
              <option key={m} value={m}>
                {formatMonthLabel(m)} ({m})
              </option>
            ))}
          </select>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Reset</span>
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <a
            href={csvDownloadUrl}
            download="whop-clipper-earnings.csv"
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-[#0B0F17] px-3.5 py-2 text-xs sm:text-sm font-medium text-slate-200 hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="h-4 w-4 text-slate-400" />
            <span>Export CSV</span>
          </a>

          <button
            type="button"
            onClick={openCreateModal}
            disabled={campaigns.length === 0}
            className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3.5 py-2 text-xs sm:text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="h-4 w-4" />
            <span>Log Post Earnings</span>
          </button>
        </div>
      </div>

      {/* Totals by Campaign, Platform & Month */}
      <section
        aria-label="Totals by campaign, platform, and month"
        className="grid grid-cols-1 lg:grid-cols-3 border border-slate-800 rounded-lg bg-[#111827] divide-y lg:divide-y-0 lg:divide-x divide-slate-800"
      >
        <BreakdownColumn
          title="By Campaign"
          emptyText="No campaign payouts logged yet."
          rows={ledger?.byCampaign ?? []}
        />
        <BreakdownColumn
          title="By Platform"
          emptyText="No platform payouts logged yet."
          rows={ledger?.byPlatform ?? []}
        />
        <BreakdownColumn
          title="By Month"
          emptyText="No monthly payouts logged yet."
          rows={ledger?.byMonth ?? []}
          formatLabel={(row) => `${formatMonthLabel(row.key)} (${row.key})`}
        />
      </section>

      {/* Submissions Ledger Table */}
      <section className="rounded-lg border border-slate-800 bg-[#111827] overflow-hidden">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <DollarSign className="h-4 w-4 text-slate-400" />
            <h2 className="text-sm font-semibold text-slate-100">Post Earnings Ledger</h2>
          </div>
          <span className="font-mono-tabular text-xs text-slate-400">
            {submissions.length} {submissions.length === 1 ? 'entry' : 'entries'}
          </span>
        </div>

        {loading && !ledger ? (
          <div className="p-8 text-center text-sm text-slate-400">Loading earnings ledger…</div>
        ) : campaigns.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <p className="text-sm text-slate-300">
              Add a campaign first before logging post views and payouts.
            </p>
            <button
              type="button"
              onClick={onCreateCampaign}
              className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 transition-colors whitespace-nowrap"
            >
              <Plus className="h-4 w-4" />
              <span>New Campaign</span>
            </button>
          </div>
        ) : submissions.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <p className="text-sm text-slate-300">
              {hasActiveFilters
                ? 'No logged posts match your active filters.'
                : 'No posts logged yet. Posts marked as posted in Publish Queue appear here automatically, or you can log a post manually.'}
            </p>
            {hasActiveFilters ? (
              <button
                type="button"
                onClick={resetFilters}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 transition-colors"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>Clear Filters</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={openCreateModal}
                className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 transition-colors"
              >
                <Plus className="h-4 w-4" />
                <span>Log Post Earnings</span>
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 bg-[#0E1420] text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  <th className="py-3 px-4">Post</th>
                  <th className="py-3 px-4">Campaign</th>
                  <th className="py-3 px-4">Platform</th>
                  <th className="py-3 px-4">Posted</th>
                  <th className="py-3 px-4 text-right">Views</th>
                  <th className="py-3 px-4 text-right">Payout</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80 text-sm">
                {submissions.map((sub) => {
                  const safeHref = sub.postUrl ? safeHttpHref(sub.postUrl) : null;
                  const isConfirmingDelete = confirmDeleteId === sub.id;
                  return (
                    <tr key={sub.id} className="hover:bg-slate-800/30 transition-colors">
                      <td className="py-3.5 px-4 align-top max-w-[260px]">
                        <div className="font-medium text-slate-100 truncate">{sub.postTitle}</div>
                        <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                          {safeHref && (
                            <a
                              href={safeHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-xs text-blue-400 hover:text-blue-300"
                            >
                              <ExternalLink className="h-3 w-3" />
                              <span>Post link</span>
                            </a>
                          )}
                          {sub.notes && (
                            <span className="text-xs text-slate-500 truncate max-w-[200px]" title={sub.notes}>
                              {sub.notes}
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="py-3.5 px-4 align-top">
                        <div className="text-slate-200">{sub.campaignName}</div>
                        <div className="font-mono-tabular text-xs text-slate-500">
                          {formatCurrency(sub.campaignPayPer1k)} / 1K
                        </div>
                      </td>

                      <td className="py-3.5 px-4 align-top text-slate-300 whitespace-nowrap">
                        {sub.platform}
                      </td>

                      <td className="py-3.5 px-4 align-top font-mono-tabular text-xs text-slate-300 whitespace-nowrap">
                        {sub.postedDate}
                      </td>

                      <td className="py-3.5 px-4 align-top text-right font-mono-tabular text-slate-200 whitespace-nowrap">
                        {formatViews(sub.views)}
                      </td>

                      <td className="py-3.5 px-4 align-top text-right font-mono-tabular font-semibold whitespace-nowrap">
                        <span
                          className={
                            sub.status === 'approved'
                              ? 'text-emerald-400'
                              : sub.status === 'pending'
                                ? 'text-amber-400'
                                : 'text-slate-500 line-through'
                          }
                        >
                          {formatCurrency(sub.payout)}
                        </span>
                      </td>

                      <td className="py-3.5 px-4 align-top whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          {sub.status === 'approved' ? (
                            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                          ) : sub.status === 'pending' ? (
                            <Clock className="h-3.5 w-3.5 text-amber-400 shrink-0" />
                          ) : (
                            <XCircle className="h-3.5 w-3.5 text-red-400 shrink-0" />
                          )}
                          <select
                            aria-label={`Submission status for ${sub.postTitle}`}
                            value={sub.status}
                            onChange={(e) =>
                              handleQuickStatusChange(sub, e.target.value as SubmissionStatus)
                            }
                            className={`bg-transparent text-xs font-medium focus:outline-none cursor-pointer ${
                              sub.status === 'approved'
                                ? 'text-emerald-400'
                                : sub.status === 'pending'
                                  ? 'text-amber-400'
                                  : 'text-red-400'
                            }`}
                          >
                            <option value="pending" className="bg-[#111827] text-slate-200">
                              Pending
                            </option>
                            <option value="approved" className="bg-[#111827] text-slate-200">
                              Approved
                            </option>
                            <option value="rejected" className="bg-[#111827] text-slate-200">
                              Rejected
                            </option>
                          </select>
                        </div>
                      </td>

                      <td className="py-3.5 px-4 align-top text-right whitespace-nowrap">
                        {isConfirmingDelete ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={deletingId === sub.id}
                              onClick={() => handleDeleteSubmission(sub.id)}
                              className="rounded border border-red-500/50 bg-red-500/15 px-2.5 py-1 text-xs font-medium text-red-300 hover:bg-red-500/25 transition-colors"
                            >
                              {deletingId === sub.id ? 'Deleting…' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="rounded border border-slate-700 px-2 py-1 text-xs text-slate-400 hover:text-slate-200"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => openEditModal(sub)}
                              aria-label={`Edit ${sub.postTitle}`}
                              className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 transition-colors"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(sub.id)}
                              aria-label={`Delete ${sub.postTitle}`}
                              className="rounded p-1.5 text-slate-400 hover:bg-red-500/15 hover:text-red-400 transition-colors"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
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
        )}
      </section>

      {/* Add / Edit Post Earnings Modal */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="earnings-modal-title"
        >
          <div className="w-full max-w-lg rounded-lg border border-slate-800 bg-[#111827] shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
              <h2 id="earnings-modal-title" className="font-display text-base font-semibold text-slate-100">
                {editingSub ? 'Update Post Earnings' : 'Log Post Earnings'}
              </h2>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                aria-label="Close modal"
                className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 transition-colors"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleSaveSubmission} className="p-5 space-y-4">
              {formError && (
                <div className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                  {formError}
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Campaign
                </label>
                <select
                  value={formCampaignId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setFormCampaignId(nextId);
                    const nextCamp = campaigns.find((c) => c.id === nextId);
                    if (nextCamp && !nextCamp.allowedPlatforms.includes(formPlatform)) {
                      setFormPlatform(nextCamp.allowedPlatforms[0] ?? 'TikTok');
                    }
                  }}
                  className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
                >
                  {campaigns.map((camp) => (
                    <option key={camp.id} value={camp.id}>
                      {camp.name} ({formatCurrency(camp.payPer1kViews)} / 1K views)
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Post Title
                </label>
                <input
                  type="text"
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                  placeholder="e.g. Podcast highlight hook #1"
                  required
                  className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Post URL (optional)
                </label>
                <input
                  type="url"
                  value={formUrl}
                  onChange={(e) => setFormUrl(e.target.value)}
                  placeholder="https://www.tiktok.com/@handle/video/..."
                  className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    Platform
                  </label>
                  <select
                    value={formPlatform}
                    onChange={(e) => setFormPlatform(e.target.value as Platform)}
                    className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
                  >
                    {ALL_PLATFORMS.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    Posted Date
                  </label>
                  <input
                    type="date"
                    value={formPostedDate}
                    onChange={(e) => setFormPostedDate(e.target.value)}
                    required
                    className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    Views
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={formViews}
                    onChange={(e) => setFormViews(e.target.value)}
                    className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    Submission Status
                  </label>
                  <select
                    value={formStatus}
                    onChange={(e) => setFormStatus(e.target.value as SubmissionStatus)}
                    className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
                  >
                    <option value="pending">Pending</option>
                    <option value="approved">Approved</option>
                    <option value="rejected">Rejected</option>
                  </select>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="block text-xs font-medium text-slate-300">
                      Payout (USD)
                    </label>
                    {selectedFormCampaign && (
                      <button
                        type="button"
                        onClick={handleCalculateFromRate}
                        title={`Calculate using ${formatCurrency(selectedFormCampaign.payPer1kViews)} per 1K views`}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-400 hover:text-blue-300"
                      >
                        <Calculator className="h-3 w-3" />
                        <span>Calc</span>
                      </button>
                    )}
                  </div>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={formPayout}
                    onChange={(e) => setFormPayout(e.target.value)}
                    className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Notes (optional)
                </label>
                <textarea
                  rows={2}
                  value={formNotes}
                  onChange={(e) => setFormNotes(e.target.value)}
                  placeholder="Payout verification details or rejection reason..."
                  className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none resize-none"
                />
              </div>

              <div className="flex items-center justify-end gap-2.5 border-t border-slate-800 pt-4">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="rounded-md border border-slate-700 px-4 py-2 text-sm font-medium text-slate-300 hover:bg-slate-800 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50 transition-colors"
                >
                  {saving ? 'Saving…' : editingSub ? 'Save Changes' : 'Save Entry'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
