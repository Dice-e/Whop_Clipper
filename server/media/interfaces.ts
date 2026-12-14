import type {
  CaptionStyle,
  CropFocus,
  DownloadFootageResult,
  ExportManifest,
  KeyMomentSlowMo,
  MediaProbeResult,
  TranscriptWordTiming,
  TranscriptionPreviewResult,
  VideoLayoutMode,
  VideoTypeOption,
  VideoZoomMode,
  WhisperDevice,
  WhisperModelSize,
} from '../../src/types/clipper.ts';

export interface ProbeVideoHints {
  durationSeconds?: number;
  width?: number;
  height?: number;
  fps?: number;
}

export interface ExportVerticalClipOptions {
  inputPath: string;
  outputFileName: string;
  startSeconds: number;
  endSeconds: number;
  captionsEnabled: boolean;
  captionStyle: CaptionStyle;
  transcriptText: string;
  /** Whisper word timings of the source video, in source seconds. */
  words?: TranscriptWordTiming[];
  cropFocus?: CropFocus;
  cropFocusX?: number;
  trimSilence?: boolean;
  hookText?: string;
  requiredOverlayText?: string;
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
}

export interface ExportVerticalClipResult {
  adapter: 'mock' | 'local';
  outputPath: string;
  srtPath?: string;
  manifestPath?: string;
  manifest?: ExportManifest;
  durationSeconds: number;
  notes: string;
}

export interface MediaProcessorAdapter {
  readonly mode: 'mock' | 'local';
  probeVideo(filePath: string, hints?: ProbeVideoHints): Promise<MediaProbeResult>;
  exportVerticalClip(options: ExportVerticalClipOptions): Promise<ExportVerticalClipResult>;
  downloadFootage(url: string): Promise<DownloadFootageResult>;
}

export interface TranscribeOptions {
  audioOrVideoPath: string;
  model: WhisperModelSize;
  preferredDevice: WhisperDevice;
  durationHintSeconds?: number;
  terms?: string[];
  termsJargon?: string;
  videoType?: VideoTypeOption;
  cacheDir?: string;
}

export interface TranscriberAdapter {
  readonly mode: 'mock' | 'local';
  transcribeAndSuggestSegments(options: TranscribeOptions): Promise<TranscriptionPreviewResult>;
}
