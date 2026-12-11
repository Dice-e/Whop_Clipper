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

export interface Campaign {
  id: string;
  name: string;
  link: string;
  payPer1kViews: number;
  budget: number;
  allowedPlatforms: Platform[];
  deadline: string;
  sourceFootageLink: string;
  status: CampaignStatus;
  rules: CampaignRule[];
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
  status: CampaignStatus;
  rules: CampaignRuleInput[];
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
  whisperCommand: string;
  whisperModel: WhisperModelSize;
  whisperDevice: WhisperDevice;
  outputDir: string;
  hasWhopApiKey: boolean;
  whopApiKeyPreview: string;
}

export interface LocalSettingsUpdate {
  ffmpegPath?: string;
  whisperCommand?: string;
  whisperModel?: WhisperModelSize;
  whisperDevice?: WhisperDevice;
  outputDir?: string;
  whopApiKey?: string | null;
}

export interface MediaProbeResult {
  adapter: 'mock' | 'local';
  available: boolean;
  fileName: string;
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
  notes: string;
}

export interface TranscriptSegmentSuggestion {
  id: string;
  startSeconds: number;
  endSeconds: number;
  title: string;
  transcript: string;
  confidence: number;
}

export interface TranscriptionPreviewResult {
  adapter: 'mock' | 'local';
  deviceUsed: 'cuda' | 'cpu' | 'mock';
  model: WhisperModelSize;
  language: string;
  segments: TranscriptSegmentSuggestion[];
  notes: string;
}

// Stage 2: Clip Production types

export type ClipStatus = 'in_progress' | 'ready' | 'posted';
export type CaptionStyle = 'bold-bottom' | 'center-highlight' | 'minimal-clean';

export interface SourceVideo {
  id: string;
  campaignId: string | null;
  fileName: string;
  filePath: string;
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
  segments: TranscriptSegmentSuggestion[];
  transcribedDevice: string;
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
  sourceDuration: number;
  startSeconds: number;
  endSeconds: number;
  transcriptText: string;
  captionStyle: CaptionStyle;
  captionsEnabled: boolean;
  outputFilePath: string;
  adapterMode: 'mock' | 'local';
  exportNotes: string;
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
  sourceDuration: number;
  startSeconds: number;
  endSeconds: number;
  transcriptText: string;
  captionStyle?: CaptionStyle;
  captionsEnabled?: boolean;
}

export interface ClipUpdateInput {
  title?: string;
  startSeconds?: number;
  endSeconds?: number;
  transcriptText?: string;
  captionStyle?: CaptionStyle;
  captionsEnabled?: boolean;
  status?: ClipStatus;
}
