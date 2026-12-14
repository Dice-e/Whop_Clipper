import type {
  AiDraftHooksInput,
  AiDraftHooksResult,
  AppUpdateCheckResult,
  AssistantChatInput,
  AssistantChatResult,
  AutoEditResult,
  AutoFindClipsResult,
  AutoFindJobStatus,
  BoundarySnapResult,
  Campaign,
  CampaignBriefParseInput,
  CampaignBriefParseResult,
  CampaignInput,
  CaptionStyle,
  Clip,
  ClipCreateInput,
  ClipUpdateInput,
  CropFocus,
  DashboardSummary,
  DownloadFootageInput,
  DownloadFootageResult,
  EarningsLedgerResponse,
  EarningsSubmission,
  EarningsSubmissionCreateInput,
  EarningsSubmissionUpdateInput,
  ExportManifest,
  FinalCheckResult,
  FramingPreviewResult,
  KeyMomentSuggestion,
  LocalSettingsPublic,
  LocalSettingsUpdate,
  McpInfoResult,
  McpInstallResult,
  McpInstallTarget,
  MediaProbeResult,
  OllamaStatusResult,
  OpenFolderResult,
  Platform,
  PostingPackResult,
  PublishQueueArtifactsResult,
  PublishQueueCreateInput,
  PublishQueueItem,
  PublishQueueUpdateInput,
  ResolvedVideoType,
  SilenceTrimPreviewResult,
  SourceVideo,
  SourceVideoImportInput,
  SubmissionStatus,
  TranscriptionPreviewResult,
  VideoLayoutMode,
  VideoTypeOption,
  WhopApiSyncResult,
  WhopUrlInspectResult,
  WorkspaceBackupData,
} from '../types/clipper';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      'X-Whop-Clipper-Client': '1',
      ...(init?.headers ?? {}),
    },
    ...init,
  });

  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = typeof payload?.error === 'string' ? payload.error : `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return payload as T;
}

export function safeHttpHref(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function getLocalFilePath(file: File): string {
  const w = window as unknown as {
    whopClipperDesktop?: {
      getPathForFile?: (f: File) => string;
    };
  };
  const viaPreload = w.whopClipperDesktop?.getPathForFile?.(file);
  if (viaPreload) return viaPreload;
  const legacyPath = (file as File & { path?: string }).path;
  return typeof legacyPath === 'string' && legacyPath.trim() ? legacyPath.trim() : file.name;
}

export async function fetchDashboard(): Promise<DashboardSummary> {
  return requestJson<DashboardSummary>('/api/dashboard');
}

export async function fetchCampaigns(): Promise<Campaign[]> {
  const data = await requestJson<{ campaigns: Campaign[] }>('/api/campaigns');
  return data.campaigns;
}

export async function createCampaignApi(input: CampaignInput): Promise<Campaign> {
  const data = await requestJson<{ campaign: Campaign }>('/api/campaigns', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return data.campaign;
}

export async function updateCampaignApi(id: string, input: CampaignInput): Promise<Campaign> {
  const data = await requestJson<{ campaign: Campaign }>(`/api/campaigns/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  });
  return data.campaign;
}

export async function deleteCampaignApi(id: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/campaigns/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

// Stage 2: Source Videos & Clips

export async function fetchSourceVideos(): Promise<SourceVideo[]> {
  const data = await requestJson<{ videos: SourceVideo[] }>('/api/videos');
  return data.videos;
}

export async function importSourceVideoApi(input: SourceVideoImportInput): Promise<{
  video: SourceVideo;
  probe: MediaProbeResult;
}> {
  return requestJson('/api/videos/import', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function downloadFootageApi(input: DownloadFootageInput): Promise<{
  video: SourceVideo;
  download: DownloadFootageResult;
  probe: MediaProbeResult;
}> {
  return requestJson('/api/videos/download', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function getVideoStreamUrl(videoId: string): string {
  return `/api/videos/${encodeURIComponent(videoId)}/stream`;
}

export async function updateSourceVideoTermsApi(
  videoId: string,
  termsJargon: string
): Promise<SourceVideo> {
  const data = await requestJson<{ video: SourceVideo }>(
    `/api/videos/${encodeURIComponent(videoId)}/terms`,
    {
      method: 'PUT',
      body: JSON.stringify({ termsJargon }),
    }
  );
  return data.video;
}

export async function transcribeSourceVideoApi(
  videoId: string,
  opts?: { termsJargon?: string; videoType?: VideoTypeOption }
): Promise<{
  video: SourceVideo;
  transcription: TranscriptionPreviewResult;
}> {
  return requestJson(`/api/videos/${encodeURIComponent(videoId)}/transcribe`, {
    method: 'POST',
    body: JSON.stringify(opts ?? {}),
  });
}

export async function autoFindClipsApi(
  videoId: string,
  campaignId?: string | null,
  maxClips = 3
): Promise<AutoFindClipsResult> {
  return requestJson<AutoFindClipsResult>(`/api/videos/${encodeURIComponent(videoId)}/auto-clips`, {
    method: 'POST',
    body: JSON.stringify({
      campaignId: campaignId || undefined,
      maxClips,
    }),
  });
}

export async function startAutoFindJobApi(
  videoId: string,
  campaignId?: string | null,
  videoType: VideoTypeOption = 'auto'
): Promise<AutoFindJobStatus> {
  const data = await requestJson<{ job: AutoFindJobStatus }>(
    `/api/videos/${encodeURIComponent(videoId)}/auto-find/start`,
    {
      method: 'POST',
      body: JSON.stringify({
        campaignId: campaignId || undefined,
        videoType,
      }),
    }
  );
  return data.job;
}

export async function fetchAutoFindJobsApi(): Promise<AutoFindJobStatus[]> {
  const data = await requestJson<{ jobs: AutoFindJobStatus[] }>('/api/videos/auto-find/jobs');
  return data.jobs;
}

export async function fetchAutoFindJobApi(jobId: string): Promise<AutoFindJobStatus> {
  const data = await requestJson<{ job: AutoFindJobStatus }>(
    `/api/videos/auto-find/jobs/${encodeURIComponent(jobId)}`
  );
  return data.job;
}

export async function cancelAutoFindJobApi(jobId: string): Promise<AutoFindJobStatus> {
  const data = await requestJson<{ job: AutoFindJobStatus }>(
    `/api/videos/auto-find/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: 'POST' }
  );
  return data.job;
}

export async function deleteSourceVideoApi(videoId: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/videos/${encodeURIComponent(videoId)}`, {
    method: 'DELETE',
  });
}

export async function fetchClips(campaignId?: string): Promise<Clip[]> {
  const query = campaignId ? `?campaignId=${encodeURIComponent(campaignId)}` : '';
  const data = await requestJson<{ clips: Clip[] }>(`/api/clips${query}`);
  return data.clips;
}

export async function createClipApi(input: ClipCreateInput): Promise<Clip> {
  const data = await requestJson<{ clip: Clip }>('/api/clips', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return data.clip;
}

export async function updateClipApi(clipId: string, patch: ClipUpdateInput): Promise<Clip> {
  const data = await requestJson<{ clip: Clip }>(`/api/clips/${encodeURIComponent(clipId)}`, {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
  return data.clip;
}

export async function autoEditCandidateApi(input: {
  videoId: string;
  campaignId: string;
  startSeconds: number;
  endSeconds: number;
  hook?: string;
  transcriptText?: string;
  title?: string;
  videoType?: ResolvedVideoType;
}): Promise<AutoEditResult> {
  return requestJson<AutoEditResult>('/api/clips/auto-edit-candidate', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function autoEditClipApi(clipId: string): Promise<AutoEditResult> {
  return requestJson<AutoEditResult>(`/api/clips/${encodeURIComponent(clipId)}/auto-edit`, {
    method: 'POST',
  });
}

export async function suggestKeyMomentApi(
  clipId: string,
  videoType?: ResolvedVideoType
): Promise<KeyMomentSuggestion> {
  const data = await requestJson<{ suggestion: KeyMomentSuggestion }>(
    `/api/clips/${encodeURIComponent(clipId)}/suggest-key-moment`,
    {
      method: 'POST',
      body: JSON.stringify({ videoType }),
    }
  );
  return data.suggestion;
}

export async function toggleClipRuleApi(clipId: string, ruleId: string, checked: boolean): Promise<Clip> {
  const data = await requestJson<{ clip: Clip }>(
    `/api/clips/${encodeURIComponent(clipId)}/rules/${encodeURIComponent(ruleId)}`,
    {
      method: 'PUT',
      body: JSON.stringify({ checked }),
    }
  );
  return data.clip;
}

export async function exportClipApi(clipId: string): Promise<{
  clip: Clip;
  exportResult: {
    adapter: 'mock' | 'local';
    outputPath: string;
    srtPath?: string;
    manifestPath?: string;
    manifest?: ExportManifest;
    durationSeconds: number;
    notes: string;
  };
  finalCheck?: FinalCheckResult;
}> {
  return requestJson(`/api/clips/${encodeURIComponent(clipId)}/export`, {
    method: 'POST',
  });
}

export async function generatePostingPackApi(clipIds: string[]): Promise<PostingPackResult> {
  const data = await requestJson<{ postingPack: PostingPackResult }>('/api/clips/posting-pack', {
    method: 'POST',
    body: JSON.stringify({ clipIds }),
  });
  return data.postingPack;
}

export async function runFinalCheckApi(clipId: string): Promise<FinalCheckResult> {
  const data = await requestJson<{ finalCheck: FinalCheckResult }>(
    `/api/clips/${encodeURIComponent(clipId)}/final-check`,
    { method: 'POST' }
  );
  return data.finalCheck;
}

export async function snapBoundaryApi(input: {
  videoId?: string;
  startSeconds: number;
  endSeconds: number;
  sourceDuration?: number;
}): Promise<BoundarySnapResult> {
  const data = await requestJson<{ snapped: BoundarySnapResult }>('/api/clips/snap-boundary', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return data.snapped;
}

export async function previewClipFramingApi(
  clipId: string,
  opts?: {
    cropFocus?: CropFocus;
    cropFocusX?: number;
    layoutMode?: VideoLayoutMode;
    startSeconds?: number;
    endSeconds?: number;
    captionsEnabled?: boolean;
    captionStyle?: CaptionStyle;
    transcriptText?: string;
  }
): Promise<FramingPreviewResult> {
  const data = await requestJson<{ preview: FramingPreviewResult }>(
    `/api/clips/${encodeURIComponent(clipId)}/framing-preview`,
    {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }
  );
  return data.preview;
}

export async function previewClipSilenceApi(
  clipId: string,
  opts?: { startSeconds?: number; endSeconds?: number; transcriptText?: string }
): Promise<SilenceTrimPreviewResult> {
  const data = await requestJson<{ preview: SilenceTrimPreviewResult }>(
    `/api/clips/${encodeURIComponent(clipId)}/silence-preview`,
    {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }
  );
  return data.preview;
}

export async function deleteClipApi(clipId: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/clips/${encodeURIComponent(clipId)}`, {
    method: 'DELETE',
  });
}

// Stage 3: Publishing Queue

export async function fetchPublishQueueApi(): Promise<PublishQueueItem[]> {
  const data = await requestJson<{ items: PublishQueueItem[] }>('/api/publish-queue');
  return data.items;
}

export async function createPublishQueueItemApi(input: PublishQueueCreateInput): Promise<PublishQueueItem> {
  const data = await requestJson<{ item: PublishQueueItem }>('/api/publish-queue', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return data.item;
}

export async function updatePublishQueueItemApi(
  id: string,
  patch: PublishQueueUpdateInput
): Promise<PublishQueueItem> {
  const data = await requestJson<{ item: PublishQueueItem }>(
    `/api/publish-queue/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      body: JSON.stringify(patch),
    }
  );
  return data.item;
}

export async function setPublishQueueApprovalApi(
  id: string,
  approved: boolean
): Promise<PublishQueueItem> {
  const data = await requestJson<{ item: PublishQueueItem }>(
    `/api/publish-queue/${encodeURIComponent(id)}/approve`,
    {
      method: 'POST',
      body: JSON.stringify({ approved }),
    }
  );
  return data.item;
}

export async function markPublishQueuePostedApi(
  id: string,
  postUrl: string
): Promise<PublishQueueItem> {
  const data = await requestJson<{ item: PublishQueueItem }>(
    `/api/publish-queue/${encodeURIComponent(id)}/mark-posted`,
    {
      method: 'POST',
      body: JSON.stringify({ postUrl }),
    }
  );
  return data.item;
}

export async function fetchPublishQueueArtifactsApi(
  id: string
): Promise<PublishQueueArtifactsResult> {
  return requestJson<PublishQueueArtifactsResult>(
    `/api/publish-queue/${encodeURIComponent(id)}/artifacts`
  );
}

export async function openPublishQueueFolderApi(
  id: string,
  target: 'folder' | 'mp4' | 'srt' | 'manifest' = 'mp4'
): Promise<OpenFolderResult> {
  return requestJson<OpenFolderResult>(
    `/api/publish-queue/${encodeURIComponent(id)}/open-folder`,
    {
      method: 'POST',
      body: JSON.stringify({ target }),
    }
  );
}

export async function deletePublishQueueItemApi(id: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/publish-queue/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

// Stage 4: Earnings Tracking

export interface EarningsFilterParams {
  campaignId?: string;
  platform?: Platform | 'All';
  status?: SubmissionStatus | 'all';
  month?: string;
}

function buildEarningsQueryString(filters?: EarningsFilterParams): string {
  const params = new URLSearchParams();
  if (filters?.campaignId && filters.campaignId !== 'all') {
    params.set('campaignId', filters.campaignId);
  }
  if (filters?.platform && filters.platform !== 'All') {
    params.set('platform', filters.platform);
  }
  if (filters?.status && filters.status !== 'all') {
    params.set('status', filters.status);
  }
  if (filters?.month && filters.month !== 'all') {
    params.set('month', filters.month);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export async function fetchEarningsLedgerApi(
  filters?: EarningsFilterParams
): Promise<EarningsLedgerResponse> {
  return requestJson<EarningsLedgerResponse>(`/api/earnings${buildEarningsQueryString(filters)}`);
}

export async function createSubmissionApi(
  input: EarningsSubmissionCreateInput
): Promise<EarningsSubmission> {
  const data = await requestJson<{ submission: EarningsSubmission }>('/api/earnings', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return data.submission;
}

export async function updateSubmissionApi(
  id: string,
  patch: EarningsSubmissionUpdateInput
): Promise<EarningsSubmission> {
  const data = await requestJson<{ submission: EarningsSubmission }>(
    `/api/earnings/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      body: JSON.stringify(patch),
    }
  );
  return data.submission;
}

export async function deleteSubmissionApi(id: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/earnings/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function getEarningsCsvDownloadUrl(filters?: EarningsFilterParams): string {
  return `/api/earnings/export.csv${buildEarningsQueryString(filters)}`;
}

// Local Settings & Media Test

export async function fetchLocalSettings(): Promise<LocalSettingsPublic> {
  const data = await requestJson<{ settings: LocalSettingsPublic }>('/api/settings');
  return data.settings;
}

export async function updateLocalSettingsApi(patch: LocalSettingsUpdate): Promise<LocalSettingsPublic> {
  const data = await requestJson<{ settings: LocalSettingsPublic }>('/api/settings', {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
  return data.settings;
}

export async function testMediaAdaptersApi(): Promise<{
  probe: MediaProbeResult;
  transcription: TranscriptionPreviewResult;
}> {
  return requestJson('/api/media/test-adapters', { method: 'POST' });
}

// Integrations & Local Backup

export async function inspectWhopUrlApi(url: string): Promise<WhopUrlInspectResult> {
  return requestJson<WhopUrlInspectResult>('/api/integrations/whop/inspect-url', {
    method: 'POST',
    body: JSON.stringify({ url }),
  });
}

export async function parseCampaignBriefApi(
  input: CampaignBriefParseInput
): Promise<CampaignBriefParseResult> {
  return requestJson<CampaignBriefParseResult>('/api/integrations/campaign/parse-brief', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function syncWhopApiCampaignsApi(): Promise<WhopApiSyncResult> {
  return requestJson<WhopApiSyncResult>('/api/integrations/whop/sync', {
    method: 'POST',
  });
}

export function getWorkspaceBackupDownloadUrl(): string {
  return '/api/backup/export';
}

export async function restoreWorkspaceBackupApi(backup: WorkspaceBackupData): Promise<{
  ok: boolean;
  restored: { campaigns: number; clips: number; queueItems: number; submissions: number };
}> {
  return requestJson('/api/backup/restore', {
    method: 'POST',
    body: JSON.stringify(backup),
  });
}

export async function checkAppUpdatesApi(): Promise<AppUpdateCheckResult> {
  return requestJson('/api/app/check-updates');
}

export async function fetchOllamaStatusApi(overrideUrl?: string): Promise<OllamaStatusResult> {
  const qs = overrideUrl && overrideUrl.trim() ? `?url=${encodeURIComponent(overrideUrl.trim())}` : '';
  return requestJson<OllamaStatusResult>(`/api/ai/ollama/status${qs}`);
}

export async function generateAiDraftApi(input: AiDraftHooksInput): Promise<AiDraftHooksResult> {
  return requestJson<AiDraftHooksResult>('/api/ai/ollama/draft', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function sendAssistantChatApi(input: AssistantChatInput): Promise<AssistantChatResult> {
  return requestJson<AssistantChatResult>('/api/ai/assistant/chat', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function fetchMcpInfoApi(): Promise<McpInfoResult> {
  return requestJson<McpInfoResult>('/api/mcp/info');
}

export async function installMcpClientApi(target: McpInstallTarget): Promise<McpInstallResult> {
  return requestJson<McpInstallResult>('/api/mcp/install', {
    method: 'POST',
    body: JSON.stringify({ target }),
  });
}
