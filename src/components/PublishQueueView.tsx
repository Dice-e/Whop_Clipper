import {
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  FileCode2,
  FileText,
  FolderOpen,
  Link2,
  ListChecks,
  Plus,
  Send,
  ShieldCheck,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import {
  createPublishQueueItemApi,
  deletePublishQueueItemApi,
  fetchClips,
  fetchPublishQueueApi,
  fetchPublishQueueArtifactsApi,
  generateAiDraftApi,
  markPublishQueuePostedApi,
  openPublishQueueFolderApi,
  safeHttpHref,
  setPublishQueueApprovalApi,
  updatePublishQueueItemApi,
} from '../api/client';
import type {
  Campaign,
  Clip,
  OpenFolderResult,
  Platform,
  PublishQueueArtifactsResult,
  PublishQueueItem,
  PublishReviewStatus,
} from '../types/clipper';
import { ALL_PLATFORMS } from '../types/clipper';

interface PublishQueueViewProps {
  campaigns: Campaign[];
  initialSelectedQueueId?: string | null;
  onClearInitialQueueId?: () => void;
  onWorkspaceChanged: () => Promise<void>;
  onGoToClipStudio: () => void;
}

function getTodayDate(): string {
  return new Date().toISOString().slice(0, 10);
}

export function PublishQueueView({
  campaigns,
  initialSelectedQueueId,
  onClearInitialQueueId,
  onWorkspaceChanged,
  onGoToClipStudio,
}: PublishQueueViewProps) {
  const [items, setItems] = useState<PublishQueueItem[]>([]);
  const [clips, setClips] = useState<Clip[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Filters
  const [statusFilter, setStatusFilter] = useState<PublishReviewStatus | 'all'>('all');
  const [platformFilter, setPlatformFilter] = useState<Platform | 'All'>('All');

  // Active item & draft editing
  const [activeItemId, setActiveItemId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftCaption, setDraftCaption] = useState('');
  const [draftHashtags, setDraftHashtags] = useState('');
  const [draftPlatform, setDraftPlatform] = useState<Platform>('TikTok');
  const [draftPlannedDate, setDraftPlannedDate] = useState(getTodayDate);
  const [postUrlInput, setPostUrlInput] = useState('');

  const [saving, setSaving] = useState(false);
  const [approving, setApproving] = useState(false);
  const [posting, setPosting] = useState(false);
  const [copiedCaption, setCopiedCaption] = useState(false);
  const [copiedFolderPath, setCopiedFolderPath] = useState(false);
  const [folderResult, setFolderResult] = useState<OpenFolderResult | null>(null);
  const [artifacts, setArtifacts] = useState<PublishQueueArtifactsResult | null>(null);
  const [showSrtPreview, setShowSrtPreview] = useState(false);
  const [showManifestPreview, setShowManifestPreview] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [draftingAi, setDraftingAi] = useState(false);
  const [aiHookOptions, setAiHookOptions] = useState<string[]>([]);

  // Add-to-queue modal
  const [queueModalOpen, setQueueModalOpen] = useState(false);
  const [newClipId, setNewClipId] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newCaption, setNewCaption] = useState('');
  const [newHashtags, setNewHashtags] = useState('');
  const [newPlatform, setNewPlatform] = useState<Platform>('TikTok');
  const [newPlannedDate, setNewPlannedDate] = useState(getTodayDate);
  const [creatingQueueItem, setCreatingQueueItem] = useState(false);

  const loadQueueData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [queueItems, clipList] = await Promise.all([fetchPublishQueueApi(), fetchClips()]);
      setItems(queueItems);
      setClips(clipList);
      setActiveItemId((prev) => initialSelectedQueueId ?? prev ?? queueItems[0]?.id ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load publish queue.');
    } finally {
      setLoading(false);
    }
  }, [initialSelectedQueueId]);

  useEffect(() => {
    loadQueueData();
  }, [loadQueueData]);

  useEffect(() => {
    if (initialSelectedQueueId) {
      setActiveItemId(initialSelectedQueueId);
      onClearInitialQueueId?.();
    }
  }, [initialSelectedQueueId, onClearInitialQueueId]);

  const filteredItems = useMemo(() => {
    return items.filter((item) => {
      if (statusFilter !== 'all' && item.reviewStatus !== statusFilter) return false;
      if (platformFilter !== 'All' && item.platform !== platformFilter) return false;
      return true;
    });
  }, [items, statusFilter, platformFilter]);

  const activeItem = useMemo(
    () => items.find((i) => i.id === activeItemId) ?? null,
    [items, activeItemId]
  );

  useEffect(() => {
    if (!activeItem) {
      setArtifacts(null);
      return;
    }
    setDraftTitle(activeItem.title);
    setDraftCaption(activeItem.caption);
    setDraftHashtags(activeItem.hashtags);
    setDraftPlatform(activeItem.platform);
    setDraftPlannedDate(activeItem.plannedDate);
    setPostUrlInput(activeItem.postUrl || '');
    setFolderResult(null);
    setCopiedCaption(false);
    setCopiedFolderPath(false);
    setConfirmDeleteId(null);
    setAiHookOptions([]);
    setShowSrtPreview(false);
    setShowManifestPreview(false);

    fetchPublishQueueArtifactsApi(activeItem.id)
      .then((res) => setArtifacts(res))
      .catch(() => setArtifacts(null));
  }, [activeItem?.id, activeItem?.outputFilePath]);

  const counts = useMemo(() => {
    let pending = 0;
    let approved = 0;
    let posted = 0;
    for (const item of items) {
      if (item.reviewStatus === 'pending_review') pending += 1;
      else if (item.reviewStatus === 'approved') approved += 1;
      else if (item.reviewStatus === 'posted') posted += 1;
    }
    return { pending, approved, posted };
  }, [items]);

  function openNewQueueModal() {
    const preferredClip =
      clips.find((c) => c.status === 'ready' && !c.transcriptIsMock) ??
      clips.find((c) => !c.transcriptIsMock) ??
      clips[0];
    setNewClipId(preferredClip?.id ?? '');
    setNewTitle(preferredClip?.title ?? '');
    setNewCaption(preferredClip?.postCaption || preferredClip?.transcriptText || '');
    setNewHashtags('');
    const camp = campaigns.find((c) => c.id === preferredClip?.campaignId);
    setNewPlatform(camp?.allowedPlatforms[0] ?? 'TikTok');
    setNewPlannedDate(getTodayDate());
    setQueueModalOpen(true);
  }

  function handleSelectNewClip(clipId: string) {
    setNewClipId(clipId);
    const clip = clips.find((c) => c.id === clipId);
    if (!clip) return;
    setNewTitle(clip.title);
    setNewCaption(clip.postCaption || clip.transcriptText);
    const camp = campaigns.find((c) => c.id === clip.campaignId);
    if (camp && camp.allowedPlatforms.length > 0 && !camp.allowedPlatforms.includes(newPlatform)) {
      setNewPlatform(camp.allowedPlatforms[0]);
    }
  }

  async function handleCreateQueueItem(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setCreatingQueueItem(true);
    try {
      const created = await createPublishQueueItemApi({
        clipId: newClipId,
        title: newTitle,
        caption: newCaption,
        hashtags: newHashtags,
        platform: newPlatform,
        plannedDate: newPlannedDate,
      });
      setItems((prev) => [created, ...prev]);
      setActiveItemId(created.id);
      setQueueModalOpen(false);
      setNotice(`Added "${created.title}" to publish queue for review.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to queue clip.');
    } finally {
      setCreatingQueueItem(false);
    }
  }

  async function handleSaveDetails() {
    if (!activeItem) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await updatePublishQueueItemApi(activeItem.id, {
        title: draftTitle,
        caption: draftCaption,
        hashtags: draftHashtags,
        platform: draftPlatform,
        plannedDate: draftPlannedDate,
      });
      setItems((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
      setNotice('Queue post details saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save changes.');
    } finally {
      setSaving(false);
    }
  }

  async function handleApprovalToggle(approved: boolean) {
    if (!activeItem) return;
    setApproving(true);
    setError(null);
    setNotice(null);
    try {
      // Persist any unsaved caption/metadata edits right before approving
      if (approved) {
        await updatePublishQueueItemApi(activeItem.id, {
          title: draftTitle,
          caption: draftCaption,
          hashtags: draftHashtags,
          platform: draftPlatform,
          plannedDate: draftPlannedDate,
        });
      }
      const updated = await setPublishQueueApprovalApi(activeItem.id, approved);
      setItems((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
      setNotice(
        approved
          ? `"${updated.title}" approved. Manual posting controls are now unlocked.`
          : `"${updated.title}" moved back to pending review.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update approval.');
    } finally {
      setApproving(false);
    }
  }

  async function handleOpenArtifact(target: 'folder' | 'mp4' | 'srt' | 'manifest' = 'mp4') {
    if (!activeItem) return;
    setError(null);
    try {
      const res = await openPublishQueueFolderApi(activeItem.id, target);
      setFolderResult(res);
      if (res.opened) {
        setNotice(`${res.notes} (${res.filePath || res.folderPath})`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to open clip artifact.');
    }
  }

  async function handleCopyCaption() {
    const parts = [draftCaption.trim(), draftHashtags.trim()].filter(Boolean);
    const fullText = parts.join('\n\n');
    if (!fullText) return;
    try {
      await navigator.clipboard.writeText(fullText);
      setCopiedCaption(true);
      setTimeout(() => setCopiedCaption(false), 2000);
    } catch {
      setError('Clipboard copy failed. You can copy the text directly from the fields above.');
    }
  }

  async function handleCopyFolderPath(pathText: string) {
    try {
      await navigator.clipboard.writeText(pathText);
      setCopiedFolderPath(true);
      setTimeout(() => setCopiedFolderPath(false), 2000);
    } catch {
      setError('Clipboard copy failed.');
    }
  }

  async function handleMarkPosted(e: FormEvent) {
    e.preventDefault();
    if (!activeItem) return;
    setPosting(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await markPublishQueuePostedApi(activeItem.id, postUrlInput);
      setItems((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
      await onWorkspaceChanged();
      setNotice(`Recorded live post link for "${updated.title}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to mark item as posted.');
    } finally {
      setPosting(false);
    }
  }

  async function handleDeleteItem(id: string) {
    setError(null);
    try {
      await deletePublishQueueItemApi(id);
      const remaining = items.filter((i) => i.id !== id);
      setItems(remaining);
      if (activeItemId === id) {
        setActiveItemId(remaining[0]?.id ?? null);
      }
      setConfirmDeleteId(null);
      await onWorkspaceChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove queue item.');
    }
  }

  async function handleDraftPostWithAi() {
    if (!activeItem) return;
    setDraftingAi(true);
    setError(null);
    setNotice(null);
    try {
      const campaign = campaigns.find((c) => c.id === activeItem.campaignId);
      const sourceClip = clips.find((c) => c.id === activeItem.clipId);
      const result = await generateAiDraftApi({
        transcript: sourceClip?.transcriptText || draftCaption || activeItem.caption,
        clipTitle: draftTitle || activeItem.clipTitle,
        campaignName: activeItem.campaignName,
        campaignRules: campaign?.rules.map((r) => r.ruleText) ?? [],
        platform: draftPlatform,
      });

      if (result.caption) setDraftCaption(result.caption);
      if (result.hashtags) setDraftHashtags(result.hashtags);
      setAiHookOptions(result.hooks);
      setNotice(`${result.notes} Click Save Post Details to store changes.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to draft caption with local Ollama AI.');
    } finally {
      setDraftingAi(false);
    }
  }

  const safePostedUrl = activeItem?.postUrl ? safeHttpHref(activeItem.postUrl) : null;

  return (
    <div className="space-y-6">
      {error && (
        <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-xs text-red-200">
          {error}
        </div>
      )}

      {notice && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200">
          <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {/* Queue Status Strip */}
      <section
        aria-label="Publish queue summary"
        className="grid grid-cols-1 sm:grid-cols-3 border border-slate-800 rounded-lg bg-[#111827] divide-y sm:divide-y-0 sm:divide-x divide-slate-800"
      >
        <div className="p-4 flex items-center justify-between">
          <div>
            <div className="text-xs text-slate-400">Pending Review</div>
            <div className="mt-1 font-mono-tabular text-xl font-semibold text-amber-400">
              {counts.pending}
            </div>
          </div>
          <span className="text-xs text-slate-500">Awaiting approval</span>
        </div>

        <div className="p-4 flex items-center justify-between">
          <div>
            <div className="text-xs text-slate-400">Approved & Ready</div>
            <div className="mt-1 font-mono-tabular text-xl font-semibold text-blue-400">
              {counts.approved}
            </div>
          </div>
          <span className="text-xs text-slate-500">Ready to post manually</span>
        </div>

        <div className="p-4 flex items-center justify-between">
          <div>
            <div className="text-xs text-slate-400">Posted</div>
            <div className="mt-1 font-mono-tabular text-xl font-semibold text-emerald-400">
              {counts.posted}
            </div>
          </div>
          <span className="text-xs text-slate-500">Post URL recorded</span>
        </div>
      </section>

      {/* Toolbar */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="flex items-center gap-2.5 flex-wrap">
          <div
            role="group"
            aria-label="Filter by review status"
            className="flex items-center gap-1 rounded-md border border-slate-800 bg-[#111827] p-1"
          >
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'pending_review', label: 'Pending Review' },
                { id: 'approved', label: 'Approved' },
                { id: 'posted', label: 'Posted' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStatusFilter(tab.id)}
                className={`px-2.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                  statusFilter === tab.id
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/70'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <select
            aria-label="Filter queue by platform"
            value={platformFilter}
            onChange={(e) => setPlatformFilter(e.target.value as Platform | 'All')}
            className="rounded-md border border-slate-800 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-200 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
          >
            <option value="All">All platforms</option>
            {ALL_PLATFORMS.map((plat) => (
              <option key={plat} value={plat}>
                {plat}
              </option>
            ))}
          </select>
        </div>

        <button
          type="button"
          disabled={clips.length === 0}
          onClick={openNewQueueModal}
          className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-45 transition-colors whitespace-nowrap shrink-0"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>Queue Clip</span>
        </button>
      </div>

      {/* Empty State when no clips or queue items exist */}
      {!loading && items.length === 0 ? (
        <div className="border border-slate-800 rounded-lg bg-[#111827] px-6 py-16 text-center max-w-2xl mx-auto">
          <ListChecks className="mx-auto h-9 w-9 text-slate-500 mb-3" />
          <h2 className="font-display text-base font-semibold text-slate-100">
            Publish queue is empty
          </h2>
          <p className="mt-1.5 text-sm text-slate-400 max-w-md mx-auto">
            {clips.length === 0
              ? 'Create and export a 9:16 clip in Clip Studio first, then queue it here for review and manual posting.'
              : 'Queue an exported clip with a title, caption, hashtags, platform, and planned publish date.'}
          </p>
          {clips.length === 0 ? (
            <button
              type="button"
              onClick={onGoToClipStudio}
              className="mt-5 inline-flex items-center gap-2 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 transition-colors"
            >
              <span>Open Clip Studio</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={openNewQueueModal}
              className="mt-5 inline-flex items-center gap-2 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 transition-colors"
            >
              <Plus className="h-4 w-4" />
              <span>Queue First Clip</span>
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Column: Queue Items */}
          <div className="lg:col-span-5 border border-slate-800 rounded-lg bg-[#111827] overflow-hidden">
            <div className="border-b border-slate-800 bg-[#0E131D] px-4 py-3 text-xs font-semibold text-slate-200 font-display">
              Scheduled Clips ({filteredItems.length})
            </div>

            {loading && items.length === 0 ? (
              <div className="p-5 text-xs text-slate-500">Loading queue...</div>
            ) : filteredItems.length === 0 ? (
              <div className="p-5 text-xs text-slate-400">
                No queued posts match the current filter.
              </div>
            ) : (
              <div className="divide-y divide-slate-800/80">
                {filteredItems.map((item) => {
                  const isActive = activeItemId === item.id;
                  return (
                    <div
                      key={item.id}
                      onClick={() => setActiveItemId(item.id)}
                      className={`p-4 cursor-pointer transition-colors ${
                        isActive ? 'bg-blue-500/10' : 'hover:bg-slate-800/35'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-sm font-medium text-slate-100 truncate">
                            {item.title}
                          </div>
                          <div className="mt-1 flex items-center gap-1.5 text-xs text-slate-500 flex-wrap">
                            <span className="truncate max-w-[140px]">{item.campaignName}</span>
                            <span aria-hidden="true">·</span>
                            <span>{item.platform}</span>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono-tabular">{item.plannedDate}</span>
                          </div>
                        </div>

                        <span
                          className={`inline-flex items-center gap-1 text-xs font-medium shrink-0 ${
                            item.reviewStatus === 'posted'
                              ? 'text-emerald-400'
                              : item.reviewStatus === 'approved'
                                ? 'text-blue-400'
                                : 'text-amber-400'
                          }`}
                        >
                          {item.reviewStatus === 'posted' ? (
                            <>
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              <span>Posted</span>
                            </>
                          ) : item.reviewStatus === 'approved' ? (
                            <>
                              <ShieldCheck className="h-3.5 w-3.5" />
                              <span>Approved</span>
                            </>
                          ) : (
                            <>
                              <Clock className="h-3.5 w-3.5" />
                              <span>Pending Review</span>
                            </>
                          )}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Right Column: Review & Manual Posting Workspace */}
          <div className="lg:col-span-7">
            {!activeItem ? (
              <div className="border border-slate-800 rounded-lg bg-[#111827] p-12 text-center">
                <p className="text-sm text-slate-400">
                  Select a queued clip on the left to review its caption, approve it, and post manually.
                </p>
              </div>
            ) : (
              <div className="border border-slate-800 rounded-lg bg-[#111827] overflow-hidden">
                {/* Header */}
                <div className="flex items-center justify-between gap-4 border-b border-slate-800 bg-[#0E131D] px-5 py-3.5">
                  <div className="min-w-0">
                    <div className="text-xs text-slate-400 truncate">
                      {activeItem.campaignName} · Source clip: {activeItem.clipTitle}
                    </div>
                    <div className="font-display text-sm font-semibold text-slate-100 truncate">
                      {activeItem.title}
                    </div>
                  </div>

                  {confirmDeleteId === activeItem.id ? (
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleDeleteItem(activeItem.id)}
                        className="rounded bg-red-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-500"
                      >
                        Confirm Remove
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="rounded px-2 py-1 text-xs text-slate-400 hover:bg-slate-800"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(activeItem.id)}
                      aria-label="Remove from queue"
                      className="rounded-md p-1.5 text-slate-400 hover:bg-red-500/15 hover:text-red-400 transition-colors"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  )}
                </div>

                <div className="p-5 space-y-6">
                  {activeItem.clipTranscriptIsMock && (
                    <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
                      Mock transcript (preview only): approval and posting are disabled until this clip is re-transcribed and exported locally with faster-whisper.
                    </div>
                  )}
                  {/* Post Metadata Editor */}
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div className="sm:col-span-2">
                        <label htmlFor="pub-title" className="block text-xs font-medium text-slate-300 mb-1.5">
                          Post Title
                        </label>
                        <input
                          id="pub-title"
                          type="text"
                          disabled={activeItem.reviewStatus === 'posted'}
                          value={draftTitle}
                          onChange={(e) => setDraftTitle(e.target.value)}
                          className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 disabled:opacity-60 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        />
                      </div>

                      <div>
                        <label htmlFor="pub-platform" className="block text-xs font-medium text-slate-300 mb-1.5">
                          Platform
                        </label>
                        <select
                          id="pub-platform"
                          disabled={activeItem.reviewStatus === 'posted'}
                          value={draftPlatform}
                          onChange={(e) => setDraftPlatform(e.target.value as Platform)}
                          className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 disabled:opacity-60 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        >
                          {ALL_PLATFORMS.map((plat) => (
                            <option key={plat} value={plat}>
                              {plat}
                              {activeItem.allowedPlatforms.includes(plat) ? '' : ' (not in campaign list)'}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label htmlFor="pub-date" className="block text-xs font-medium text-slate-300 mb-1.5">
                          Planned Publish Date
                        </label>
                        <input
                          id="pub-date"
                          type="date"
                          disabled={activeItem.reviewStatus === 'posted'}
                          value={draftPlannedDate}
                          onChange={(e) => setDraftPlannedDate(e.target.value)}
                          className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-xs text-slate-100 disabled:opacity-60 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                        />
                      </div>
                    </div>

                    <div>
                      <div className="flex items-center justify-between gap-2 mb-1.5">
                        <label htmlFor="pub-caption" className="text-xs font-medium text-slate-300">
                          Post Caption
                        </label>
                        {activeItem.reviewStatus !== 'posted' && (
                          <button
                            type="button"
                            disabled={draftingAi}
                            onClick={handleDraftPostWithAi}
                            className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800/80 px-2.5 py-1 text-[11px] font-medium text-blue-300 hover:bg-slate-700 disabled:opacity-50 transition-colors"
                          >
                            <Wand2 className="h-3 w-3" />
                            <span>{draftingAi ? 'Drafting...' : 'Draft Caption & Tags (AI)'}</span>
                          </button>
                        )}
                      </div>
                      <textarea
                        id="pub-caption"
                        rows={3}
                        disabled={activeItem.reviewStatus === 'posted'}
                        value={draftCaption}
                        onChange={(e) => setDraftCaption(e.target.value)}
                        placeholder="Write the post description or hook..."
                        className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 leading-relaxed disabled:opacity-60 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                      />
                      {aiHookOptions.length > 0 && activeItem.reviewStatus !== 'posted' && (
                        <div className="mt-2 rounded-md border border-slate-800 bg-[#0B0F17] p-2.5 space-y-1.5">
                          <div className="text-[11px] text-slate-400">
                            AI hook ideas for Post Title (click to apply):
                          </div>
                          <div className="flex flex-col gap-1">
                            {aiHookOptions.map((hook, idx) => (
                              <button
                                key={`${idx}-${hook}`}
                                type="button"
                                onClick={() => setDraftTitle(hook)}
                                className="rounded border border-slate-700/80 bg-[#111827] px-2.5 py-1 text-left text-xs text-slate-200 hover:border-blue-500/60 hover:bg-slate-800 transition-colors"
                              >
                                {hook}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>

                    <div>
                      <label htmlFor="pub-hashtags" className="block text-xs font-medium text-slate-300 mb-1.5">
                        Hashtags
                      </label>
                      <input
                        id="pub-hashtags"
                        type="text"
                        disabled={activeItem.reviewStatus === 'posted'}
                        value={draftHashtags}
                        onChange={(e) => setDraftHashtags(e.target.value)}
                        placeholder="#whop #clips #founder"
                        className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 disabled:opacity-60 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                      />
                    </div>

                    {activeItem.reviewStatus !== 'posted' && (
                      <div className="flex justify-end">
                        <button
                          type="button"
                          disabled={saving}
                          onClick={handleSaveDetails}
                          className="rounded-md border border-slate-700 px-3.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50 transition-colors"
                        >
                          {saving ? 'Saving...' : 'Save Post Details'}
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Review & Approval Gate */}
                  <div className="border-t border-slate-800 pt-5 space-y-3">
                    <div className="flex items-center justify-between gap-4 flex-wrap">
                      <div>
                        <h3 className="font-display text-sm font-semibold text-slate-100">
                          Review & Approval Gate
                        </h3>
                        <p className="text-xs text-slate-400 mt-0.5">
                          {activeItem.reviewStatus === 'pending_review'
                            ? 'Inspect the title, caption, hashtags, and platform before unlocking manual posting.'
                            : activeItem.reviewStatus === 'approved'
                              ? 'Approved for manual posting. Follow the steps below to publish and log the URL.'
                              : 'Posted and logged to your campaign history.'}
                        </p>
                      </div>

                      {activeItem.reviewStatus === 'pending_review' ? (
                        <button
                          type="button"
                          disabled={approving || Boolean(activeItem.clipTranscriptIsMock)}
                          onClick={() => handleApprovalToggle(true)}
                          className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50 transition-colors whitespace-nowrap"
                        >
                          <ShieldCheck className="h-3.5 w-3.5" />
                          <span>
                            {activeItem.clipTranscriptIsMock
                              ? 'Preview Only (Mock)'
                              : approving
                                ? 'Approving...'
                                : 'Approve for Posting'}
                          </span>
                        </button>
                      ) : activeItem.reviewStatus === 'approved' ? (
                        <button
                          type="button"
                          disabled={approving}
                          onClick={() => handleApprovalToggle(false)}
                          className="rounded-md border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap"
                        >
                          Revoke Approval
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {/* Export Sidecars (.mp4, .srt, .export.json) */}
                  {(activeItem.outputFilePath || artifacts?.mp4Exists) && (
                    <div className="border-t border-slate-800 pt-5 space-y-3">
                      <div className="flex items-center justify-between gap-3 flex-wrap">
                        <div>
                          <h3 className="font-display text-sm font-semibold text-slate-100">
                            Exported Clip &amp; Sidecars
                          </h3>
                          {artifacts?.manifest ? (
                            <p className="text-xs text-slate-400 mt-0.5 font-mono-tabular">
                              {artifacts.manifest.resolution} ·{' '}
                              {artifacts.manifest.fps !== null && artifacts.manifest.fps !== undefined
                                ? `${artifacts.manifest.fps} fps`
                                : 'unknown fps'}{' '}
                              · {artifacts.manifest.captionStyle} ·{' '}
                              {artifacts.manifest.loudnessNormalization.enabled
                                ? `${artifacts.manifest.loudnessNormalization.targetLufs} LUFS`
                                : 'Loudness norm off'}
                            </p>
                          ) : artifacts?.adapterMode === 'mock' && !artifacts.mp4Exists ? (
                            <p className="text-xs text-amber-300 mt-0.5">
                              Preview sandbox active: MP4, .srt, and .export.json files are only created on disk during a local FFmpeg export.
                            </p>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <button
                            type="button"
                            disabled={artifacts?.adapterMode === 'mock' && !artifacts?.mp4Exists}
                            onClick={() => handleOpenArtifact('mp4')}
                            className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-45"
                          >
                            <FolderOpen className="h-3.5 w-3.5 text-slate-400" />
                            <span>{artifacts?.mp4Exists ? 'Open MP4' : 'No local MP4'}</span>
                          </button>
                          <button
                            type="button"
                            disabled={!artifacts?.srtExists}
                            onClick={() => handleOpenArtifact('srt')}
                            className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-45"
                          >
                            <FileText className="h-3.5 w-3.5 text-slate-400" />
                            <span>Open .srt</span>
                          </button>
                          <button
                            type="button"
                            disabled={!artifacts?.manifestExists}
                            onClick={() => handleOpenArtifact('manifest')}
                            className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-45"
                          >
                            <FileCode2 className="h-3.5 w-3.5 text-slate-400" />
                            <span>Open .export.json</span>
                          </button>
                        </div>
                      </div>

                      <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-3 space-y-1.5 text-[11px]">
                        <div className="flex items-center justify-between gap-3">
                          <span className="text-slate-400">MP4</span>
                          <span className="font-mono-tabular text-slate-200 truncate">
                            {artifacts?.mp4Exists
                              ? artifacts.mp4Path
                              : artifacts?.adapterMode === 'mock'
                                ? 'Not created in preview mode'
                                : artifacts?.mp4Path || activeItem.outputFilePath}
                          </span>
                        </div>
                        {artifacts?.srtPath && (
                          <div className="flex items-center justify-between gap-3">
                            <button
                              type="button"
                              disabled={!artifacts.srtExists}
                              onClick={() => setShowSrtPreview((v) => !v)}
                              className="text-blue-400 hover:underline disabled:text-slate-500 disabled:no-underline shrink-0"
                            >
                              {showSrtPreview ? 'Hide .srt' : 'Preview .srt'}
                            </button>
                            <span className="font-mono-tabular text-slate-400 truncate">
                              {artifacts.srtExists
                                ? artifacts.srtPath
                                : artifacts.adapterMode === 'mock'
                                  ? 'Unavailable in preview mode'
                                  : 'Not found on disk'}
                            </span>
                          </div>
                        )}
                        {artifacts?.manifestPath && (
                          <div className="flex items-center justify-between gap-3">
                            <button
                              type="button"
                              disabled={!artifacts.manifestExists}
                              onClick={() => setShowManifestPreview((v) => !v)}
                              className="text-blue-400 hover:underline disabled:text-slate-500 disabled:no-underline shrink-0"
                            >
                              {showManifestPreview ? 'Hide .export.json' : 'Inspect .export.json'}
                            </button>
                            <span className="font-mono-tabular text-slate-400 truncate">
                              {artifacts.manifestExists
                                ? artifacts.manifestPath
                                : artifacts.adapterMode === 'mock'
                                  ? 'Unavailable in preview mode'
                                  : 'Not found on disk'}
                            </span>
                          </div>
                        )}
                      </div>

                      {showSrtPreview && artifacts?.srtPreview && (
                        <pre className="max-h-44 overflow-auto rounded-md border border-slate-800 bg-[#080B11] p-3 font-mono-tabular text-[11px] text-slate-300 whitespace-pre-wrap">
                          {artifacts.srtPreview}
                        </pre>
                      )}

                      {showManifestPreview && artifacts?.manifest && (
                        <pre className="max-h-56 overflow-auto rounded-md border border-slate-800 bg-[#080B11] p-3 font-mono-tabular text-[11px] text-slate-300 whitespace-pre-wrap">
                          {JSON.stringify(artifacts.manifest, null, 2)}
                        </pre>
                      )}
                    </div>
                  )}

                  {/* Manual Posting Workflow */}
                  {activeItem.reviewStatus !== 'pending_review' && (
                    <div className="border-t border-slate-800 pt-5 space-y-4">
                      <h3 className="font-display text-sm font-semibold text-slate-100">
                        Manual Posting Steps
                      </h3>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <button
                          type="button"
                          onClick={() => handleOpenArtifact('mp4')}
                          className="inline-flex items-center justify-center gap-2 rounded-md border border-slate-700 bg-[#0B0F17] px-3.5 py-2.5 text-xs font-medium text-slate-200 hover:border-slate-500 hover:bg-slate-800/70 transition-colors"
                        >
                          <FolderOpen className="h-4 w-4 text-slate-400" />
                          <span>1. Open File Folder</span>
                        </button>

                        <button
                          type="button"
                          onClick={handleCopyCaption}
                          className="inline-flex items-center justify-center gap-2 rounded-md border border-slate-700 bg-[#0B0F17] px-3.5 py-2.5 text-xs font-medium text-slate-200 hover:border-slate-500 hover:bg-slate-800/70 transition-colors"
                        >
                          {copiedCaption ? (
                            <>
                              <Check className="h-4 w-4 text-emerald-400" />
                              <span className="text-emerald-400">2. Caption Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-4 w-4 text-slate-400" />
                              <span>2. Copy Caption & Hashtags</span>
                            </>
                          )}
                        </button>
                      </div>

                      {folderResult && (
                        <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-3.5 space-y-2 text-xs">
                          <div className="flex items-center justify-between gap-3">
                            <span className="font-mono-tabular text-slate-200 truncate">
                              {folderResult.filePath || folderResult.folderPath}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleCopyFolderPath(folderResult.folderPath)}
                              className="inline-flex items-center gap-1 text-blue-400 hover:underline shrink-0"
                            >
                              <Copy className="h-3 w-3" />
                              <span>{copiedFolderPath ? 'Copied' : 'Copy folder'}</span>
                            </button>
                          </div>
                          <div className="text-slate-500">{folderResult.notes}</div>
                        </div>
                      )}

                      {/* Paste Back Post Link */}
                      {activeItem.reviewStatus === 'approved' ? (
                        <form onSubmit={handleMarkPosted} className="space-y-2 pt-1">
                          <label htmlFor="post-url-input" className="block text-xs font-medium text-slate-300">
                            3. Paste Published Post Link
                          </label>
                          <div className="flex flex-col sm:flex-row gap-2.5">
                            <div className="relative flex-1">
                              <Link2 className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-500" />
                              <input
                                id="post-url-input"
                                type="url"
                                required
                                value={postUrlInput}
                                onChange={(e) => setPostUrlInput(e.target.value)}
                                placeholder="https://www.tiktok.com/@you/video/..."
                                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] pl-8 pr-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                              />
                            </div>
                            <button
                              type="submit"
                              disabled={posting || Boolean(activeItem.clipTranscriptIsMock)}
                              className="inline-flex items-center justify-center gap-1.5 rounded-md bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                            >
                              <Send className="h-3.5 w-3.5" />
                              <span>
                                {activeItem.clipTranscriptIsMock
                                  ? 'Preview Only (Mock)'
                                  : posting
                                    ? 'Recording...'
                                    : 'Mark as Posted'}
                              </span>
                            </button>
                          </div>
                        </form>
                      ) : (
                        <div className="rounded-md border border-emerald-500/30 bg-emerald-500/8 p-3.5 flex items-center justify-between gap-3 flex-wrap">
                          <div className="space-y-0.5 min-w-0">
                            <div className="text-xs font-medium text-emerald-300">
                              Published on {activeItem.platform}
                            </div>
                            <div className="text-xs text-slate-400 truncate max-w-md">
                              {activeItem.postUrl}
                            </div>
                          </div>
                          {safePostedUrl && (
                            <a
                              href={safePostedUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/40 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/15 transition-colors whitespace-nowrap"
                            >
                              <span>Open Post</span>
                              <ExternalLink className="h-3.5 w-3.5" />
                            </a>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Queue Clip Modal */}
      {queueModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-xs"
            onClick={() => setQueueModalOpen(false)}
            aria-hidden="true"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="queue-modal-title"
            className="relative z-10 w-full max-w-lg rounded-lg border border-slate-800 bg-[#111827] text-slate-100"
          >
            <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
              <h2 id="queue-modal-title" className="font-display text-base font-semibold">
                Add Clip to Publish Queue
              </h2>
              <button
                type="button"
                onClick={() => setQueueModalOpen(false)}
                aria-label="Close modal"
                className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleCreateQueueItem} className="p-6 space-y-4">
              <div>
                <label htmlFor="q-clip" className="block text-xs font-medium text-slate-300 mb-1.5">
                  Clip
                </label>
                <select
                  id="q-clip"
                  required
                  value={newClipId}
                  onChange={(e) => handleSelectNewClip(e.target.value)}
                  className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                >
                  {clips.map((c) => (
                    <option key={c.id} value={c.id} disabled={Boolean(c.transcriptIsMock)}>
                      {c.title} (
                      {c.transcriptIsMock
                        ? 'Mock transcript — preview only'
                        : c.status === 'ready'
                          ? 'Ready 9:16'
                          : c.status}
                      )
                    </option>
                  ))}
                </select>
                {clips.find((c) => c.id === newClipId)?.transcriptIsMock && (
                  <p className="mt-1.5 text-[11px] text-amber-300">
                    Mock transcript (preview only): switch to Local mode with faster-whisper before queuing for publish.
                  </p>
                )}
              </div>

              <div>
                <label htmlFor="q-title" className="block text-xs font-medium text-slate-300 mb-1.5">
                  Post Title
                </label>
                <input
                  id="q-title"
                  type="text"
                  required
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="q-platform" className="block text-xs font-medium text-slate-300 mb-1.5">
                    Platform
                  </label>
                  <select
                    id="q-platform"
                    value={newPlatform}
                    onChange={(e) => setNewPlatform(e.target.value as Platform)}
                    className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  >
                    {ALL_PLATFORMS.map((plat) => (
                      <option key={plat} value={plat}>
                        {plat}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="q-date" className="block text-xs font-medium text-slate-300 mb-1.5">
                    Planned Date
                  </label>
                  <input
                    id="q-date"
                    type="date"
                    required
                    value={newPlannedDate}
                    onChange={(e) => setNewPlannedDate(e.target.value)}
                    className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono-tabular text-xs text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="q-caption" className="block text-xs font-medium text-slate-300 mb-1.5">
                  Caption
                </label>
                <textarea
                  id="q-caption"
                  rows={3}
                  value={newCaption}
                  onChange={(e) => setNewCaption(e.target.value)}
                  className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
              </div>

              <div>
                <label htmlFor="q-hashtags" className="block text-xs font-medium text-slate-300 mb-1.5">
                  Hashtags
                </label>
                <input
                  id="q-hashtags"
                  type="text"
                  value={newHashtags}
                  onChange={(e) => setNewHashtags(e.target.value)}
                  placeholder="#clips #whop"
                  className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
              </div>

              <div className="flex items-center justify-end gap-3 border-t border-slate-800 pt-4">
                <button
                  type="button"
                  onClick={() => setQueueModalOpen(false)}
                  className="rounded-md border border-slate-700 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    creatingQueueItem ||
                    !newClipId ||
                    Boolean(clips.find((c) => c.id === newClipId)?.transcriptIsMock)
                  }
                  className="rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                >
                  {creatingQueueItem ? 'Adding...' : 'Add to Queue'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
