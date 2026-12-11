import type {
  CaptionStyle,
  MediaProbeResult,
  TranscriptionPreviewResult,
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
}

export interface ExportVerticalClipResult {
  adapter: 'mock' | 'local';
  outputPath: string;
  durationSeconds: number;
  notes: string;
}

export interface MediaProcessorAdapter {
  readonly mode: 'mock' | 'local';
  probeVideo(filePath: string, hints?: ProbeVideoHints): Promise<MediaProbeResult>;
  exportVerticalClip(options: ExportVerticalClipOptions): Promise<ExportVerticalClipResult>;
}

export interface TranscribeOptions {
  audioOrVideoPath: string;
  model: WhisperModelSize;
  preferredDevice: WhisperDevice;
  durationHintSeconds?: number;
}

export interface TranscriberAdapter {
  readonly mode: 'mock' | 'local';
  transcribeAndSuggestSegments(options: TranscribeOptions): Promise<TranscriptionPreviewResult>;
}
