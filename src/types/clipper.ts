export type Platform = 'TikTok' | 'YouTube Shorts' | 'Instagram Reels' | 'X';

export const ALL_PLATFORMS: Platform[] = [
  'TikTok',
  'YouTube Shorts',
  'Instagram Reels',
  'X',
];

export type CampaignStatus = 'active' | 'paused' | 'completed';

export interface CampaignRule {
  id: string;
  campaignId: string;
  ruleText: string;
  isRequired: boolean;
  sortOrder: number;
}

export interface CampaignRuleInput {
  id?: string;
  ruleText: string;
  isRequired: boolean;
}

export type CampaignMaterialType = 'brief' | 'video' | 'asset';

export interface CampaignMaterial {
  id: string;
  campaignId: string;
  fileName: string;
  filePath: string;
  materialType: CampaignMaterialType;
  fileSize: number;
  notes: string;
  createdAt: string;
}

export interface CampaignMaterialInput {
  id?: string;
  fileName: string;
  filePath: string;
  materialType: CampaignMaterialType;
  fileSize?: number;
  notes?: string;
}

export interface TranscriptCorrectionEntry {
  heard: string;
  correct: string;
}

export interface Campaign {
  id: string;
  name: string;
  link: string;
  payPer1kViews: number;
  budget: number;
  allowedPlatforms: Platform[];
  deadline: string;
  sourceFootageLink: string;
  requiredOverlayText: string;
  termsJargon?: string;
  correctionsDictionary?: TranscriptCorrectionEntry[];
  status: CampaignStatus;
  rules: CampaignRule[];
  materials: CampaignMaterial[];
  clipsInProgressCount: number;
  totalClipsCount: number;
  totalViews: number;
  expectedEarnings: number;
  receivedEarnings: number;
  createdAt: string;
  updatedAt: string;
}

export interface CampaignInput {
  name: string;
  link: string;
  payPer1kViews: number;
  budget: number;
  allowedPlatforms: Platform[];
  deadline: string;
  sourceFootageLink: string;
  requiredOverlayText?: string;
  termsJargon?: string;
  correctionsDictionary?: TranscriptCorrectionEntry[];
  status: CampaignStatus;
  rules: CampaignRuleInput[];
  materials?: CampaignMaterialInput[];
}

export interface DashboardSummary {
  activeCampaigns: number;
  totalCampaigns: number;
  clipsInProgress: number;
  totalViews: number;
  expectedEarnings: number;
  receivedEarnings: number;
}

export type WhisperModelSize = 'tiny' | 'base' | 'small' | 'medium' | 'large-v3';
export type WhisperDevice = 'auto' | 'cuda' | 'cpu';

export interface LocalSettingsPublic {
  dataDir: string;
  dbPath: string;
  settingsPath: string;
  mediaMode: 'mock' | 'local';
  ffmpegPath: string;
  ytdlpPath: string;
  whisperCommand: string;
  whisperModel: WhisperModelSize;
  whisperDevice: WhisperDevice;
  whisperCacheDir?: string;
  outputDir: string;
  hasWhopApiKey: boolean;
  whopApiKeyPreview: string;
  ollamaUrl: string;
  ollamaModel: string;
}

export interface LocalSettingsUpdate {
  ffmpegPath?: string;
  ytdlpPath?: string;
  whisperCommand?: string;
  whisperModel?: WhisperModelSize;
  whisperDevice?: WhisperDevice;
  outputDir?: string;
  whopApiKey?: string | null;
  ollamaUrl?: string;
  ollamaModel?: string;
}

export interface MediaProbeResult {
  adapter: 'mock' | 'local';
  available: boolean;
  fileName: string;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  isEstimated?: boolean;
  notes: string;
}

export interface TranscriptWordTiming {
  word: string;
  start: number;
  end: number;
  probability?: number;
}

export interface TranscriptSegmentSuggestion {
  id: string;
  startSeconds: number;
  endSeconds: number;
  title: string;
  transcript: string;
  confidence: number | null;
  words?: TranscriptWordTiming[];
  isMock?: boolean;
}

export interface TranscriptionPreviewResult {
  adapter: 'mock' | 'local';
  deviceUsed: 'cuda' | 'cpu' | 'mock';
  model: WhisperModelSize;
  language: string;
  segments: TranscriptSegmentSuggestion[];
  isMock?: boolean;
  notes: string;
}

// Stage 2: Clip Production types

export type ClipStatus = 'in_progress' | 'ready' | 'posted';
export type CaptionStyle = 'bold-bottom' | 'center-highlight' | 'word-highlight' | 'minimal-clean';
export type CropFocus = 'left' | 'center' | 'right';
export type VideoZoomMode = 'none' | 'slow-push' | 'punch-in';
export type VideoLayoutMode = 'single' | 'split-screen';
export type KeyMomentSlowMo = 1 | 0.75 | 0.5;

export interface SourceVideo {
  id: string;
  campaignId: string | null;
  fileName: string;
  filePath: string;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  segments: TranscriptSegmentSuggestion[];
  transcribedDevice: string;
  transcriptIsMock?: boolean;
  termsJargon?: string;
  adapterMode: 'mock' | 'local';
  createdAt: string;
}

export interface SourceVideoImportInput {
  campaignId: string | null;
  fileName: string;
  filePath: string;
  durationSeconds?: number;
  width?: number;
  height?: number;
  fps?: number;
}

export interface ClipRuleChecklistItem {
  ruleId: string;
  ruleText: string;
  isRequired: boolean;
  checked: boolean;
}

export interface Clip {
  id: string;
  campaignId: string;
  campaignName: string;
  sourceVideoId: string | null;
  title: string;
  status: ClipStatus;
  sourceFileName: string;
  sourceFilePath: string;
  sourceDuration: number | null;
  startSeconds: number;
  endSeconds: number;
  transcriptText: string;
  captionStyle: CaptionStyle;
  captionsEnabled: boolean;
  cropFocus: CropFocus;
  cropFocusX?: number;
  trimSilence: boolean;
  hookText: string;
  postCaption: string;
  zoomMode: VideoZoomMode;
  layoutMode: VideoLayoutMode;
  overlayAssetPath: string;
  keyMomentStart: number | null;
  keyMomentEnd: number | null;
  keyMomentSlowMo: KeyMomentSlowMo;
  keyMomentZoom: boolean;
  zoomCenterX: number;
  zoomCenterY: number;
  loudnessNormalize: boolean;
  outputFilePath: string;
  adapterMode: 'mock' | 'local';
  exportNotes: string;
  transcriptIsMock?: boolean;
  ruleChecklist: ClipRuleChecklistItem[];
  createdAt: string;
  updatedAt: string;
}

export interface ClipCreateInput {
  campaignId: string;
  sourceVideoId?: string | null;
  title: string;
  sourceFileName: string;
  sourceFilePath: string;
  sourceDuration?: number | null;
  startSeconds: number;
  endSeconds: number;
  transcriptText: string;
  captionStyle?: CaptionStyle;
  captionsEnabled?: boolean;
  cropFocus?: CropFocus;
  cropFocusX?: number;
  trimSilence?: boolean;
  hookText?: string;
  postCaption?: string;
  zoomMode?: VideoZoomMode;
  layoutMode?: VideoLayoutMode;
  overlayAssetPath?: string;
  keyMomentStart?: number | null;
  keyMomentEnd?: number | null;
  keyMomentSlowMo?: KeyMomentSlowMo;
  keyMomentZoom?: boolean;
  zoomCenterX?: number;
  zoomCenterY?: number;
  loudnessNormalize?: boolean;
  transcriptIsMock?: boolean;
}

export interface ClipUpdateInput {
  title?: string;
  startSeconds?: number;
  endSeconds?: number;
  transcriptText?: string;
  captionStyle?: CaptionStyle;
  captionsEnabled?: boolean;
  cropFocus?: CropFocus;
  cropFocusX?: number;
  trimSilence?: boolean;
  hookText?: string;
  postCaption?: string;
  zoomMode?: VideoZoomMode;
  layoutMode?: VideoLayoutMode;
  overlayAssetPath?: string;
  keyMomentStart?: number | null;
  keyMomentEnd?: number | null;
  keyMomentSlowMo?: KeyMomentSlowMo;
  keyMomentZoom?: boolean;
  zoomCenterX?: number;
  zoomCenterY?: number;
  loudnessNormalize?: boolean;
  status?: ClipStatus;
}

export interface AutoFindClipsResult {
  video: SourceVideo;
  clips: Clip[];
  usedAi: boolean;
  notes: string;
}

export type VideoTypeOption = 'auto' | 'sports' | 'talking' | 'gaming' | 'other';
export type ResolvedVideoType = 'sports' | 'talking' | 'gaming' | 'other';

export interface AutoFindCandidate {
  id: string;
  title?: string;
  startSeconds: number;
  endSeconds: number;
  score: number;
  scoreIsEstimated?: boolean;
  reason: string;
  hook: string;
  transcriptText: string;
  loudnessDb: number | null;
  source: 'loudness' | 'transcript' | 'sampled';
  selectionNotes?: string[];
}

export interface AutoFindJobStatus {
  jobId: string;
  videoId: string;
  status: 'running' | 'completed' | 'cancelled' | 'error';
  phase: string;
  videoTypeRequested: VideoTypeOption;
  resolvedVideoType: ResolvedVideoType;
  processed: number;
  total: number;
  etaSeconds: number | null;
  candidates: AutoFindCandidate[];
  usedAi: boolean;
  usedVision: boolean;
  modelUsed: string;
  isPreviewOnly?: boolean;
  notes: string;
  error: string | null;
}

export interface AutoEditResult {
  clip: Clip;
  usedAi: boolean;
  usedVision: boolean;
  modelUsed: string;
  keptExisting: boolean;
  notes: string;
}

export interface KeyMomentSuggestion {
  startSeconds: number;
  endSeconds: number;
  zoomCenterX: number;
  zoomCenterY: number;
  slowMo: KeyMomentSlowMo;
  zoom: boolean;
  reason: string;
  usedAi: boolean;
  usedVision: boolean;
  modelUsed: string;
  notes: string;
}

export type FinalCheckWarningCode =
  | 'subject_not_visible'
  | 'text_covering_subject'
  | 'required_text_missing'
  | 'weak_opening';

export interface FinalCheckWarning {
  code: FinalCheckWarningCode;
  message: string;
  timestampSeconds?: number;
}

export interface Layer1CheckItem {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'info';
  detail: string;
}

export interface FinalCheckResult {
  checked: boolean;
  usedVision: boolean;
  modelUsed: string;
  layer1Passed?: boolean;
  layer1Checks?: Layer1CheckItem[];
  layer2Status?: 'ran' | 'skipped_offline' | 'skipped_no_vision' | 'skipped_preview' | 'error';
  warnings: FinalCheckWarning[];
  notes: string;
  manifestSaved?: boolean;
  manifestSaveError?: string;
}

export interface BoundarySnapResult {
  startSeconds: number;
  endSeconds: number;
  trimmedLeadingBlackSeconds: number;
  trimmedTrailingBlackSeconds: number;
  notes: string[];
}

export interface FramingPreviewFrame {
  label: string;
  timestampSeconds: number;
  imageDataUrl: string | null;
  sampleCaption: string;
}

export interface FramingPreviewResult {
  cropFocusX: number;
  cropFocus: CropFocus;
  frames: FramingPreviewFrame[];
  warnings: string[];
  notes: string;
}

export interface SilenceTrimRemoval {
  startSeconds: number;
  endSeconds: number;
  savedSeconds: number;
}

export interface SilenceTrimPreviewResult {
  removals: SilenceTrimRemoval[];
  totalRemovedSeconds: number;
  originalDurationSeconds: number;
  trimmedDurationSeconds: number;
  percentRemoved: number;
  estimatedWpmAfter: number;
  shouldWarn: boolean;
  warningReasons: string[];
  notes: string;
}

export interface PostingPackItem {
  clipId: string;
  orderIndex: number;
  title: string;
  hookText: string;
  caption: string;
  hashtags: string;
  durationSeconds: number;
  outputFilePath: string;
}

export interface PostingPackResult {
  campaignName: string;
  suggestedOrderNote: string;
  items: PostingPackItem[];
  formattedText: string;
}

// Stage 3: Publishing Queue types

export type PublishReviewStatus = 'pending_review' | 'approved' | 'posted';

export interface PublishQueueItem {
  id: string;
  clipId: string;
  campaignId: string;
  campaignName: string;
  clipTitle: string;
  clipStatus: ClipStatus;
  clipTranscriptIsMock?: boolean;
  outputFilePath: string;
  sourceFileName: string;
  allowedPlatforms: Platform[];
  title: string;
  caption: string;
  hashtags: string;
  platform: Platform;
  plannedDate: string;
  reviewStatus: PublishReviewStatus;
  postUrl: string;
  approvedAt: string;
  postedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublishQueueCreateInput {
  clipId: string;
  title: string;
  caption: string;
  hashtags: string;
  platform: Platform;
  plannedDate: string;
}

export interface PublishQueueUpdateInput {
  title?: string;
  caption?: string;
  hashtags?: string;
  platform?: Platform;
  plannedDate?: string;
}

export interface ExportManifest {
  sourceFileName: string;
  sourceStartSeconds: number;
  sourceEndSeconds: number;
  plannedDurationSeconds?: number;
  exportedDurationSeconds: number | null;
  cropFocus: CropFocus;
  cropFocusX?: number;
  layoutMode: VideoLayoutMode;
  captionStyle: CaptionStyle;
  captionsEnabled: boolean;
  advancedEdits: {
    trimSilence: boolean;
    zoomMode: VideoZoomMode;
    keyMomentZoom: boolean;
    keyMomentSlowMo: KeyMomentSlowMo;
    keyMomentStart: number | null;
    keyMomentEnd: number | null;
    hookText: string;
    splitScreen: boolean;
    logoOverlay: boolean;
    requiredOverlayText: string;
  };
  loudnessNormalization: {
    enabled: boolean;
    applied: boolean;
    targetLufs: number;
    targetTruePeakDbTp: number;
    lra: number;
  };
  encoder: {
    videoCodec: string;
    crf: number;
    preset: string;
    pixFmt: string;
    audioCodec: string | null;
    audioBitrate: string | null;
    sampleRate: number | null;
    channels: number | null;
  };
  resolution: string;
  fps: number | null;
  captionFont?: string;
  usedFallbackFont?: boolean;
  firstSpeechOffsetSeconds?: number | null;
  exportWarnings?: string[];
  finalCheckWarnings: FinalCheckWarning[];
  appVersion: string;
  exportedAt: string;
  sidecars: {
    mp4Path: string;
    srtPath: string | null;
    manifestPath: string;
  };
}

export interface PublishQueueArtifactsResult {
  adapterMode?: 'mock' | 'local';
  mp4Path: string;
  srtPath: string;
  manifestPath: string;
  mp4Exists: boolean;
  srtExists: boolean;
  manifestExists: boolean;
  srtPreview: string | null;
  manifest: ExportManifest | null;
}

export interface OpenFolderResult {
  adapter: 'mock' | 'local';
  opened: boolean;
  folderPath: string;
  filePath: string;
  notes: string;
}

// Stage 4: Earnings Tracking types

export type SubmissionStatus = 'pending' | 'approved' | 'rejected';

export interface EarningsSubmission {
  id: string;
  campaignId: string;
  campaignName: string;
  campaignPayPer1k: number;
  queueItemId: string | null;
  postTitle: string;
  postUrl: string;
  platform: Platform;
  postedDate: string;
  views: number;
  status: SubmissionStatus;
  payout: number;
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export interface EarningsSubmissionCreateInput {
  campaignId: string;
  postTitle: string;
  postUrl: string;
  platform: Platform;
  postedDate: string;
  views: number;
  status: SubmissionStatus;
  payout: number;
  notes: string;
}

export interface EarningsSubmissionUpdateInput {
  campaignId?: string;
  postTitle?: string;
  postUrl?: string;
  platform?: Platform;
  postedDate?: string;
  views?: number;
  status?: SubmissionStatus;
  payout?: number;
  notes?: string;
}

export interface EarningsBreakdownRow {
  key: string;
  label: string;
  postCount: number;
  totalViews: number;
  pendingPayout: number;
  approvedPayout: number;
}

export interface EarningsLedgerResponse {
  submissions: EarningsSubmission[];
  totals: {
    totalPosts: number;
    totalViews: number;
    pendingPayout: number;
    approvedPayout: number;
    pendingCount: number;
    approvedCount: number;
    rejectedCount: number;
  };
  byCampaign: EarningsBreakdownRow[];
  byPlatform: EarningsBreakdownRow[];
  byMonth: EarningsBreakdownRow[];
}

// Integrations, yt-dlp Downloader & Backup types

export interface DownloadFootageInput {
  url: string;
  campaignId: string | null;
}

export interface DownloadFootageResult {
  adapter: 'mock' | 'local';
  fileName: string;
  filePath: string;
  notes: string;
}

export interface WhopUrlInspectResult {
  url: string;
  suggestedName: string;
  description: string;
}

export interface WhopApiSyncResult {
  connected: boolean;
  importedCount: number;
  updatedCount: number;
  accountLabel: string;
  notes: string;
}

export interface WorkspaceBackupData {
  version: number;
  exportedAt: string;
  tables: {
    campaigns: Record<string, unknown>[];
    campaign_rules: Record<string, unknown>[];
    campaign_materials?: Record<string, unknown>[];
    source_videos: Record<string, unknown>[];
    clips: Record<string, unknown>[];
    clip_rule_checks: Record<string, unknown>[];
    publish_queue_items: Record<string, unknown>[];
    submissions: Record<string, unknown>[];
  };
}

export interface CampaignBriefParseInput {
  text?: string;
  fileName?: string;
  base64Pdf?: string;
}

export interface CampaignBriefParseResult {
  name: string;
  link: string;
  payPer1kViews: number | null;
  budget: number | null;
  deadline: string;
  sourceFootageLink: string;
  allowedPlatforms: Platform[];
  rules: CampaignRuleInput[];
  usedAi: boolean;
  notes: string;
}

export interface AppUpdateCheckResult {
  currentVersion: string;
  latestTag: string;
  releaseName: string;
  publishedAt: string;
  assetName: string;
  downloadUrl: string;
  releasesPageUrl: string;
  updateAvailable: boolean;
  isPrivateOrUnavailable: boolean;
  notes: string;
}

export interface OllamaStatusResult {
  online: boolean;
  baseUrl: string;
  selectedModel: string;
  models: string[];
  notes: string;
}

export interface AiDraftHooksInput {
  transcript: string;
  clipTitle?: string;
  campaignName?: string;
  campaignRules?: string[];
  platform?: Platform;
  model?: string;
}

export interface AiDraftHooksResult {
  hooks: string[];
  caption: string;
  hashtags: string;
  modelUsed: string;
  notes: string;
}

export type McpInstallTarget = 'claude-desktop' | 'cursor';

export interface McpInfoResult {
  mcpServerPath: string;
  bundleExists: boolean;
  useNodeBundle: boolean;
  dataDir: string;
  claudeDesktopConfigPath: string;
  cursorConfigPath: string;
  claudeDesktopSnippet: string;
  cursorSnippet: string;
  hermesSnippet: string;
  codexSnippet: string;
  ollmcpCommand: string;
}

export interface McpInstallResult {
  ok: boolean;
  target: McpInstallTarget;
  configPath: string;
  mcpServerPath: string;
  notes: string;
}

export type AssistantSectionTarget = 'campaigns' | 'clip-studio' | 'publish-queue' | 'earnings';

export type AssistantUiTarget =
  | AssistantSectionTarget
  | 'new-campaign'
  | 'local-settings'
  | 'help';

export interface AssistantChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AssistantActionLog {
  tool: string;
  label: string;
  ok: boolean;
}

export interface AssistantChatInput {
  message: string;
  history?: AssistantChatMessage[];
  activeSection?: AssistantSectionTarget;
  selectedCampaignId?: string | null;
}

export interface AssistantChatResult {
  reply: string;
  blocked: boolean;
  usedAi: boolean;
  modelUsed: string;
  mutatedWorkspace: boolean;
  startedJob?: { jobId: string; videoId: string } | null;
  navigateTo: AssistantUiTarget | null;
  actions: AssistantActionLog[];
}

