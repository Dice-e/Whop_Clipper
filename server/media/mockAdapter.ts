import path from 'path';
import type {
  DownloadFootageResult,
  MediaProbeResult,
  TranscriptionPreviewResult,
} from '../../src/types/clipper.ts';
import { assertSafePublicMediaUrl } from '../security.ts';
import { readRawLocalSettings } from '../settings.ts';
import type {
  ExportVerticalClipOptions,
  ExportVerticalClipResult,
  MediaProcessorAdapter,
  ProbeVideoHints,
  TranscribeOptions,
  TranscriberAdapter,
} from './interfaces.ts';

export class MockMediaProcessorAdapter implements MediaProcessorAdapter {
  public readonly mode = 'mock' as const;

  async probeVideo(filePath: string, hints?: ProbeVideoHints): Promise<MediaProbeResult> {
    const fileName = path.basename(filePath || 'imported_video.mp4');
    const duration = hints?.durationSeconds && hints.durationSeconds > 0 ? Math.round(hints.durationSeconds) : 180;
    const width = hints?.width && hints.width > 0 ? hints.width : 1920;
    const height = hints?.height && hints.height > 0 ? hints.height : 1080;
    const fps = hints?.fps && hints.fps > 0 ? hints.fps : 60;

    return {
      adapter: 'mock',
      available: true,
      fileName,
      durationSeconds: duration,
      width,
      height,
      fps,
      notes: 'Preview sandbox active: using browser/mock video metadata without running local FFmpeg.',
    };
  }

  async exportVerticalClip(options: ExportVerticalClipOptions): Promise<ExportVerticalClipResult> {
    const settings = readRawLocalSettings();
    const safeName = options.outputFileName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const outputPath = path.join(settings.outputDir, safeName);
    const duration = Math.max(1, Math.round((options.endSeconds - options.startSeconds) * 100) / 100);
    const cropLabel = options.cropFocus || 'center';
    const layoutLabel = options.layoutMode === 'split-screen' ? 'split-screen 9:16' : `${cropLabel} 9:16 crop`;
    const zoomLabel =
      options.zoomMode === 'slow-push'
        ? ', slow-push zoom'
        : options.zoomMode === 'punch-in'
          ? ', punch-in zoom'
          : '';
    const hookLabel = options.hookText?.trim() ? ', top hook banner' : '';
    const requiredTextLabel = options.requiredOverlayText?.trim() ? ', required campaign text' : '';
    const logoLabel = options.overlayAssetPath?.trim() ? ', logo overlay' : '';
    const silenceNote = options.trimSilence ? ', silence-trimmed' : '';
    const hasKm =
      options.keyMomentStart !== null &&
      options.keyMomentStart !== undefined &&
      options.keyMomentEnd !== null &&
      options.keyMomentEnd !== undefined &&
      options.keyMomentEnd > options.keyMomentStart;
    const kmSlowLabel =
      hasKm && options.keyMomentSlowMo && options.keyMomentSlowMo < 1
        ? `, key-moment ${options.keyMomentSlowMo}x slow-mo`
        : '';
    const kmZoomLabel = hasKm && options.keyMomentZoom ? ', key-moment 1.3x zoom' : '';

    const loudnessEnabled = options.loudnessNormalize !== false;
    const loudnessLabel = loudnessEnabled ? '-14 LUFS audio' : 'raw audio (loudness norm off)';
    const srtPath =
      options.transcriptText?.trim().length > 0
        ? outputPath.replace(/\.mp4$/i, '.srt')
        : undefined;
    const manifestPath = outputPath.replace(/\.mp4$/i, '.export.json');

    return {
      adapter: 'mock',
      outputPath,
      srtPath,
      manifestPath,
      manifest: {
        sourceFileName: path.basename(options.inputPath || 'imported_video.mp4'),
        sourceStartSeconds: options.startSeconds,
        sourceEndSeconds: options.endSeconds,
        exportedDurationSeconds: duration,
        cropFocus: options.cropFocus || 'center',
        layoutMode: options.layoutMode || 'single',
        captionStyle: options.captionStyle,
        captionsEnabled: options.captionsEnabled,
        advancedEdits: {
          trimSilence: Boolean(options.trimSilence),
          zoomMode: options.zoomMode || 'none',
          keyMomentZoom: Boolean(hasKm && options.keyMomentZoom),
          keyMomentSlowMo: hasKm && options.keyMomentSlowMo ? options.keyMomentSlowMo : 1,
          keyMomentStart: hasKm ? options.keyMomentStart ?? null : null,
          keyMomentEnd: hasKm ? options.keyMomentEnd ?? null : null,
          hookText: options.hookText?.trim() || '',
          splitScreen: options.layoutMode === 'split-screen',
          logoOverlay: Boolean(options.overlayAssetPath?.trim()),
          requiredOverlayText: options.requiredOverlayText?.trim() || '',
        },
        loudnessNormalization: {
          enabled: loudnessEnabled,
          applied: loudnessEnabled,
          targetLufs: -14,
          targetTruePeakDbTp: -1.5,
          lra: 11,
        },
        encoder: {
          videoCodec: 'libx264',
          crf: 20,
          preset: 'fast',
          pixFmt: 'yuv420p',
          audioCodec: 'aac',
          audioBitrate: '160k',
          sampleRate: 48000,
          channels: 2,
        },
        resolution: '1080x1920',
        fps: 60,
        finalCheckWarnings: [],
        appVersion: '1.0.0',
        exportedAt: new Date().toISOString(),
        sidecars: {
          mp4Path: outputPath,
          srtPath: srtPath ?? null,
          manifestPath,
        },
      },
      durationSeconds: duration,
      notes: options.captionsEnabled
        ? `Preview export recorded (${options.captionStyle} captions, ${loudnessLabel}, ${layoutLabel}${zoomLabel}${hookLabel}${requiredTextLabel}${logoLabel}${silenceNote}${kmSlowLabel}${kmZoomLabel}). Run locally on Windows for real FFmpeg encoding.`
        : `Preview export recorded (${loudnessLabel}, ${layoutLabel}${zoomLabel}${hookLabel}${requiredTextLabel}${logoLabel}${silenceNote}${kmSlowLabel}${kmZoomLabel}, no captions). Run locally on Windows for real FFmpeg encoding.`,
    };
  }

  async downloadFootage(url: string): Promise<DownloadFootageResult> {
    const parsed = await assertSafePublicMediaUrl(url, false);

    const settings = readRawLocalSettings();
    const rawSlug = `${parsed.hostname}_${parsed.pathname}`.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
    const fileName = `${(rawSlug || 'source_footage').slice(0, 48)}.mp4`;
    const filePath = path.join(settings.outputDir, 'sources', fileName);

    return {
      adapter: 'mock',
      fileName,
      filePath,
      notes: 'Preview sandbox active: simulated yt-dlp download. On Windows with yt-dlp installed, this downloads the real MP4 locally.',
    };
  }
}

export class MockTranscriberAdapter implements TranscriberAdapter {
  public readonly mode = 'mock' as const;

  async transcribeAndSuggestSegments(options: TranscribeOptions): Promise<TranscriptionPreviewResult> {
    const maxDur = options.durationHintSeconds && options.durationHintSeconds > 10
      ? options.durationHintSeconds
      : 180;

    const seg1Start = Math.min(Math.round(maxDur * 0.08 * 10) / 10, Math.max(0, maxDur - 20));
    const seg1End = Math.min(maxDur, Math.round((seg1Start + Math.min(34, maxDur * 0.35)) * 10) / 10);

    const seg2Start = Math.min(Math.round(maxDur * 0.48 * 10) / 10, Math.max(0, maxDur - 18));
    const seg2End = Math.min(maxDur, Math.round((seg2Start + Math.min(38, maxDur * 0.35)) * 10) / 10);

    const seg3Start = Math.min(Math.round(maxDur * 0.78 * 10) / 10, Math.max(0, maxDur - 12));
    const seg3End = Math.min(maxDur, Math.round((seg3Start + Math.min(26, maxDur * 0.22)) * 10) / 10);

    const segments = [
      {
        id: 'seg_mock_1',
        startSeconds: seg1Start,
        endSeconds: Math.max(seg1Start + 2, seg1End),
        title: 'Opening Hook & Key Claim',
        transcript: 'Most people miss the first three seconds of retention. Open directly on the surprising result and cut every filler pause.',
        confidence: 0.96,
      },
      {
        id: 'seg_mock_2',
        startSeconds: seg2Start,
        endSeconds: Math.max(seg2Start + 2, seg2End),
        title: 'Tactical Step-by-Step Breakdown',
        transcript: 'Here is the exact three-step process we used to double viewer watch time without changing the camera setup.',
        confidence: 0.93,
      },
    ];

    if (seg3End - seg3Start >= 6 && seg3Start > seg2Start + 4) {
      segments.push({
        id: 'seg_mock_3',
        startSeconds: seg3Start,
        endSeconds: seg3End,
        title: 'Closing Takeaway & Callout',
        transcript: 'Save this workflow before your next upload and check the pinned rule checklist so every clip qualifies.',
        confidence: 0.91,
      });
    }

    return {
      adapter: 'mock',
      deviceUsed: 'mock',
      model: options.model,
      language: 'en',
      segments,
      notes: 'Preview sandbox active: simulated faster-whisper segment suggestions scaled to video duration.',
    };
  }
}
