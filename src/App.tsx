import { AlertCircle, Bot, CheckCircle2, Menu, Plus } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  cancelAutoFindJobApi,
  createCampaignApi,
  createPublishQueueItemApi,
  deleteCampaignApi,
  fetchAutoFindJobApi,
  fetchAutoFindJobsApi,
  fetchCampaigns,
  fetchDashboard,
  importSourceVideoApi,
  startAutoFindJobApi,
  syncWhopApiCampaignsApi,
  updateCampaignApi,
} from './api/client';
import { AppAssistantDrawer } from './components/AppAssistantDrawer';
import { CampaignDetailDrawer } from './components/CampaignDetailDrawer';
import { CampaignFormModal, type SaveCampaignOptions } from './components/CampaignFormModal';
import { CampaignTable } from './components/CampaignTable';
import { CampaignToolbar, type SortOption } from './components/CampaignToolbar';
import { ClipStudioView } from './components/ClipStudioView';
import { EarningsView } from './components/EarningsView';
import { KpiStrip } from './components/KpiStrip';
import { LocalSettingsModal } from './components/LocalSettingsModal';
import { PublishQueueView } from './components/PublishQueueView';
import { type NavSection, Sidebar } from './components/Sidebar';
import { BugReportModal, HelpModal, UpdatesModal } from './components/SupportModals';
import type {
  AssistantUiTarget,
  AutoFindJobStatus,
  Campaign,
  CampaignInput,
  CampaignStatus,
  Clip,
  DashboardSummary,
  Platform,
  VideoTypeOption,
} from './types/clipper';

export default function App() {
  const [activeSection, setActiveSection] = useState<NavSection>('campaigns');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Filters & sorting
  const [search, setSearch] = useState('');
  const [platformFilter, setPlatformFilter] = useState<Platform | 'All'>('All');
  const [statusFilter, setStatusFilter] = useState<CampaignStatus | 'all'>('all');
  const [sortBy, setSortBy] = useState<SortOption>('pay-desc');

  // Interactive drawers & modals
  const [selectedCampaignId, setSelectedCampaignId] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editingCampaign, setEditingCampaign] = useState<Campaign | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [bugReportOpen, setBugReportOpen] = useState(false);
  const [initialQueueId, setInitialQueueId] = useState<string | null>(null);
  const [syncingWhop, setSyncingWhop] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

  // Persisted Clip Studio Auto-Find state across tab/page switches
  const [studioActiveVideoId, setStudioActiveVideoId] = useState<string | null>(null);
  const [videoTypeOption, setVideoTypeOption] = useState<VideoTypeOption>('auto');
  const [autoFindJob, setAutoFindJob] = useState<AutoFindJobStatus | null>(null);
  const [autoFindResultsByVideo, setAutoFindResultsByVideo] = useState<Record<string, AutoFindJobStatus>>({});
  const [autoFindBannerNotice, setAutoFindBannerNotice] = useState<string | null>(null);
  const [autoFindBannerError, setAutoFindBannerError] = useState<string | null>(null);

  const loadWorkspaceData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [campList, dashSummary] = await Promise.all([
        fetchCampaigns(),
        fetchDashboard(),
      ]);
      setCampaigns(campList);
      setSummary(dashSummary);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load workspace data.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadWorkspaceData();
    fetchAutoFindJobsApi()
      .then((jobs) => {
        const running = jobs.find((j) => j.status === 'running') ?? null;
        if (running) {
          setAutoFindJob(running);
          setStudioActiveVideoId((prev) => prev ?? running.videoId);
        }
        const resultsMap: Record<string, AutoFindJobStatus> = {};
        for (const job of jobs) {
          if (job.status === 'completed' && job.candidates.length > 0 && !resultsMap[job.videoId]) {
            resultsMap[job.videoId] = job;
          }
        }
        if (Object.keys(resultsMap).length > 0) {
          setAutoFindResultsByVideo(resultsMap);
        }
      })
      .catch(() => {});
  }, [loadWorkspaceData]);

  useEffect(() => {
    if (!autoFindJob || autoFindJob.status !== 'running') return;
    let active = true;
    const timer = window.setInterval(async () => {
      try {
        const latest = await fetchAutoFindJobApi(autoFindJob.jobId);
        if (!active) return;
        setAutoFindJob(latest);
        if (latest.status !== 'running') {
          if (latest.status === 'completed') {
            setAutoFindResultsByVideo((prev) => ({ ...prev, [latest.videoId]: latest }));
            setStudioActiveVideoId(latest.videoId);
            setAutoFindBannerNotice(latest.notes || `Found top ${latest.candidates.length} candidates.`);
          } else if (latest.status === 'cancelled') {
            setAutoFindBannerNotice(latest.notes || 'Auto-Find Clips cancelled.');
          } else if (latest.status === 'error') {
            setAutoFindBannerError(latest.error || latest.notes || 'Auto-Find Clips failed.');
          }
        }
      } catch {
        // ignore transient poll error
      }
    }, 650);

    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [autoFindJob]);

  async function handleStartAutoFind(
    videoId: string,
    campaignId: string,
    videoType: VideoTypeOption
  ): Promise<void> {
    setAutoFindBannerError(null);
    setAutoFindBannerNotice(null);
    setStudioActiveVideoId(videoId);
    const job = await startAutoFindJobApi(videoId, campaignId, videoType);
    setAutoFindJob(job);
  }

  async function handleCancelAutoFind(): Promise<void> {
    if (!autoFindJob || autoFindJob.status !== 'running') return;
    const cancelled = await cancelAutoFindJobApi(autoFindJob.jobId);
    setAutoFindJob(cancelled);
    setAutoFindBannerNotice(cancelled.notes || 'Auto-Find Clips cancelled.');
  }

  const filteredAndSortedCampaigns = useMemo(() => {
    const q = search.trim().toLowerCase();

    const filtered = campaigns.filter((c) => {
      if (platformFilter !== 'All' && !c.allowedPlatforms.includes(platformFilter)) {
        return false;
      }
      if (statusFilter !== 'all' && c.status !== statusFilter) {
        return false;
      }
      if (q) {
        const nameMatch = c.name.toLowerCase().includes(q);
        const ruleMatch = c.rules.some((r) => r.ruleText.toLowerCase().includes(q));
        const platformMatch = c.allowedPlatforms.some((p) => p.toLowerCase().includes(q));
        if (!nameMatch && !ruleMatch && !platformMatch) {
          return false;
        }
      }
      return true;
    });

    const sorted = [...filtered];
    sorted.sort((a, b) => {
      switch (sortBy) {
        case 'pay-desc':
          return b.payPer1kViews - a.payPer1kViews || a.deadline.localeCompare(b.deadline);
        case 'pay-asc':
          return a.payPer1kViews - b.payPer1kViews || a.deadline.localeCompare(b.deadline);
        case 'deadline-asc':
          return a.deadline.localeCompare(b.deadline) || b.payPer1kViews - a.payPer1kViews;
        case 'deadline-desc':
          return b.deadline.localeCompare(a.deadline) || b.payPer1kViews - a.payPer1kViews;
        case 'budget-desc':
          return b.budget - a.budget || b.payPer1kViews - a.payPer1kViews;
      }
    });
    return sorted;
  }, [campaigns, search, platformFilter, statusFilter, sortBy]);

  const selectedCampaign = useMemo(
    () => campaigns.find((c) => c.id === selectedCampaignId) ?? null,
    [campaigns, selectedCampaignId]
  );

  function handleOpenCreate() {
    setEditingCampaign(null);
    setFormOpen(true);
  }

  function handleOpenEdit(campaign: Campaign) {
    setEditingCampaign(campaign);
    setFormOpen(true);
  }

  async function handleSaveCampaign(
    input: CampaignInput,
    editingId?: string,
    options?: SaveCampaignOptions
  ) {
    let savedCampaign: Campaign;
    if (editingId) {
      savedCampaign = await updateCampaignApi(editingId, input);
    } else {
      savedCampaign = await createCampaignApi(input);
      setSelectedCampaignId(savedCampaign.id);
    }

    const videosToImport = options?.newVideoMaterials ?? [];
    let importedVideosCount = 0;
    for (const vid of videosToImport) {
      try {
        await importSourceVideoApi({
          campaignId: savedCampaign.id,
          fileName: vid.fileName,
          filePath: vid.filePath || vid.fileName,
        });
        importedVideosCount += 1;
      } catch {
        // Skip failed file probe without blocking campaign creation
      }
    }

    await loadWorkspaceData();

    if (importedVideosCount > 0) {
      setSyncNotice(
        `Saved "${savedCampaign.name}" and imported ${importedVideosCount} video file(s) straight into Clip Studio.`
      );
    }

    if (options?.openClipStudio) {
      setActiveSection('clip-studio');
    }
  }

  async function handleDeleteCampaign(id: string) {
    await deleteCampaignApi(id);
    if (selectedCampaignId === id) {
      setSelectedCampaignId(null);
    }
    await loadWorkspaceData();
  }

  function handleResetFilters() {
    setSearch('');
    setPlatformFilter('All');
    setStatusFilter('all');
  }

  async function handleSendClipToQueue(clip: Clip) {
    const camp = campaigns.find((c) => c.id === clip.campaignId);
    const defaultPlatform = camp?.allowedPlatforms[0] ?? 'TikTok';
    const today = new Date().toISOString().slice(0, 10);
    const created = await createPublishQueueItemApi({
      clipId: clip.id,
      title: clip.title,
      caption: clip.postCaption || clip.transcriptText,
      hashtags: '',
      platform: defaultPlatform,
      plannedDate: today,
    });
    setInitialQueueId(created.id);
    setActiveSection('publish-queue');
  }

  async function handleSyncWhopApi() {
    setSyncingWhop(true);
    setSyncNotice(null);
    setError(null);
    try {
      const result = await syncWhopApiCampaignsApi();
      setSyncNotice(result.notes);
      if (result.importedCount > 0 || result.updatedCount > 0) {
        await loadWorkspaceData();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to sync Whop API.');
    } finally {
      setSyncingWhop(false);
    }
  }

  function handleAssistantNavigate(target: AssistantUiTarget) {
    if (target === 'new-campaign') {
      setActiveSection('campaigns');
      setAssistantOpen(false);
      handleOpenCreate();
      return;
    }
    if (target === 'local-settings') {
      setSettingsOpen(true);
      return;
    }
    if (target === 'help') {
      setHelpOpen(true);
      return;
    }
    setActiveSection(target);
  }

  const pageHeading =
    activeSection === 'campaigns'
      ? 'Campaigns & Dashboard'
      : activeSection === 'clip-studio'
        ? 'Clip Studio'
        : activeSection === 'publish-queue'
          ? 'Publish Queue'
          : 'Earnings';

  return (
    <div className="min-h-screen flex bg-[#0B0F17] text-slate-100">
      <Sidebar
        activeSection={activeSection}
        onSelectSection={setActiveSection}
        onOpenAssistant={() => setAssistantOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenUpdates={() => setUpdatesOpen(true)}
        onOpenHelp={() => setHelpOpen(true)}
        onOpenBugReport={() => setBugReportOpen(true)}
        mobileOpen={mobileNavOpen}
        onCloseMobile={() => setMobileNavOpen(false)}
      />

      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Header */}
        <header className="sticky top-0 z-20 flex h-16 items-center justify-between gap-4 border-b border-slate-800/90 bg-[#0B0F17]/95 px-5 lg:px-8 backdrop-blur-xs">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation"
              className="lg:hidden rounded-md p-2 text-slate-400 hover:bg-slate-800 hover:text-slate-100 transition-colors"
            >
              <Menu className="h-5 w-5" />
            </button>
            <h1 className="font-display text-base sm:text-lg font-semibold tracking-tight text-slate-100 truncate">
              {pageHeading}
            </h1>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => setAssistantOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-[#131A26] px-3 py-2 text-xs sm:text-sm font-medium text-slate-200 hover:border-blue-500/60 hover:text-white transition-colors whitespace-nowrap"
            >
              <Bot className="h-4 w-4 text-blue-400" />
              <span>AI Assistant</span>
            </button>

            <button
              type="button"
              onClick={handleOpenCreate}
              className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3.5 py-2 text-xs sm:text-sm font-medium text-white hover:bg-blue-500 transition-colors whitespace-nowrap"
            >
              <Plus className="h-4 w-4" />
              <span>New Campaign</span>
            </button>
          </div>
        </header>

        {/* Main Content Viewport */}
        <main className="flex-1 px-5 py-6 lg:px-8 lg:py-7 max-w-[1400px] w-full mx-auto space-y-6">
          {error && (
            <div className="flex items-center justify-between gap-4 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200">
              <div className="flex items-center gap-2.5">
                <AlertCircle className="h-4 w-4 text-red-400 shrink-0" />
                <span>{error}</span>
              </div>
              <button
                type="button"
                onClick={loadWorkspaceData}
                className="rounded border border-red-500/40 px-3 py-1 text-xs font-medium text-red-200 hover:bg-red-500/20 transition-colors whitespace-nowrap"
              >
                Retry
              </button>
            </div>
          )}

          {syncNotice && activeSection === 'campaigns' && (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-blue-500/40 bg-blue-500/10 px-4 py-2.5 text-xs text-blue-200">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-blue-400 shrink-0" />
                <span>{syncNotice}</span>
              </div>
              <button
                type="button"
                onClick={() => setSyncNotice(null)}
                className="text-slate-400 hover:text-slate-200 text-[11px]"
              >
                Dismiss
              </button>
            </div>
          )}

          {activeSection === 'campaigns' ? (
            <>
              <KpiStrip summary={summary} loading={loading} />

              <div className="space-y-4">
                <CampaignToolbar
                  search={search}
                  onSearchChange={setSearch}
                  platformFilter={platformFilter}
                  onPlatformFilterChange={setPlatformFilter}
                  statusFilter={statusFilter}
                  onStatusFilterChange={setStatusFilter}
                  sortBy={sortBy}
                  onSortByChange={setSortBy}
                  filteredCount={filteredAndSortedCampaigns.length}
                  totalCount={campaigns.length}
                  onResetFilters={handleResetFilters}
                  onSyncWhop={handleSyncWhopApi}
                  syncingWhop={syncingWhop}
                />

                <CampaignTable
                  campaigns={filteredAndSortedCampaigns}
                  totalCount={campaigns.length}
                  loading={loading}
                  selectedCampaignId={selectedCampaignId}
                  onSelectCampaign={(c) => setSelectedCampaignId(c.id)}
                  onEditCampaign={handleOpenEdit}
                  onDeleteCampaign={handleDeleteCampaign}
                  onCreateNew={handleOpenCreate}
                  onResetFilters={handleResetFilters}
                />
              </div>
            </>
          ) : activeSection === 'clip-studio' ? (
            <ClipStudioView
              campaigns={campaigns}
              onWorkspaceChanged={loadWorkspaceData}
              onCreateCampaign={handleOpenCreate}
              onSendToPublishQueue={handleSendClipToQueue}
              studioActiveVideoId={studioActiveVideoId}
              onSelectStudioVideoId={setStudioActiveVideoId}
              videoTypeOption={videoTypeOption}
              onVideoTypeOptionChange={setVideoTypeOption}
              autoFindJob={autoFindJob}
              autoFindResultsByVideo={autoFindResultsByVideo}
              autoFindNotice={autoFindBannerNotice}
              autoFindError={autoFindBannerError}
              onClearAutoFindFeedback={() => {
                setAutoFindBannerNotice(null);
                setAutoFindBannerError(null);
              }}
              onStartAutoFind={handleStartAutoFind}
              onCancelAutoFind={handleCancelAutoFind}
            />
          ) : activeSection === 'publish-queue' ? (
            <PublishQueueView
              campaigns={campaigns}
              initialSelectedQueueId={initialQueueId}
              onClearInitialQueueId={() => setInitialQueueId(null)}
              onWorkspaceChanged={loadWorkspaceData}
              onGoToClipStudio={() => setActiveSection('clip-studio')}
            />
          ) : (
            <EarningsView
              campaigns={campaigns}
              onWorkspaceChanged={loadWorkspaceData}
              onCreateCampaign={handleOpenCreate}
            />
          )}
        </main>
      </div>

      {/* Slide-Over Detail & Rules Drawer */}
      <CampaignDetailDrawer
        campaign={selectedCampaign}
        onClose={() => setSelectedCampaignId(null)}
        onEdit={(c) => handleOpenEdit(c)}
        onDelete={handleDeleteCampaign}
      />

      {/* Add / Edit Campaign Modal */}
      <CampaignFormModal
        open={formOpen}
        editingCampaign={editingCampaign}
        onClose={() => setFormOpen(false)}
        onSubmit={handleSaveCampaign}
      />

      {/* Local Settings Modal */}
      <LocalSettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onWorkspaceChanged={loadWorkspaceData}
      />

      {/* Updates, Help & Bug Report Modals */}
      <UpdatesModal open={updatesOpen} onClose={() => setUpdatesOpen(false)} />
      <HelpModal open={helpOpen} onClose={() => setHelpOpen(false)} />
      <BugReportModal open={bugReportOpen} onClose={() => setBugReportOpen(false)} />

      {/* Scoped In-App AI Assistant Drawer */}
      <AppAssistantDrawer
        open={assistantOpen}
        onClose={() => setAssistantOpen(false)}
        activeSection={activeSection}
        selectedCampaignId={selectedCampaignId}
        onNavigate={handleAssistantNavigate}
        onWorkspaceMutated={loadWorkspaceData}
      />
    </div>
  );
}
