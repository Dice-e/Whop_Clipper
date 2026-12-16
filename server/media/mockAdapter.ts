import path from 'path';
import type {
  DownloadFootageResult,
  MediaProbeResult,
  TranscriptWordTiming,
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
    const durationSeconds =
      hints?.durationSeconds && hints.durationSeconds > 0 ? Math.round(hints.durationSeconds) : null;
    const width = hints?.width && hints.width > 0 ? hints.width : null;
    const height = hints?.height && hints.height > 0 ? hints.height : null;
    const fps = hints?.fps && hints.fps > 0 ? hints.fps : null;

    return {
      adapter: 'mock',
      available: true,
      fileName,
      durationSeconds,
      width,
      height,
      fps,
      isEstimated: true,
      notes:
        durationSeconds || width || height || fps
          ? 'Preview sandbox active (estimated): using browser-supplied video hints without running local FFprobe.'
          : 'Preview sandbox active (estimated): FFprobe is not running, so resolution, fps, and duration are unknown.',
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

    return {
      adapter: 'mock',
      outputPath,
      srtPath: undefined,
      manifestPath: undefined,
      manifest: undefined,
      durationSeconds: duration,
      notes: options.captionsEnabled
        ? `Preview mode: simulated export metadata (${options.captionStyle} captions, ${loudnessLabel}, ${layoutLabel}${zoomLabel}${hookLabel}${requiredTextLabel}${logoLabel}${silenceNote}${kmSlowLabel}${kmZoomLabel}). No MP4, .srt, or .export.json files were written to disk.`
        : `Preview mode: simulated export metadata (${loudnessLabel}, ${layoutLabel}${zoomLabel}${hookLabel}${requiredTextLabel}${logoLabel}${silenceNote}${kmSlowLabel}${kmZoomLabel}, no captions). No MP4, .srt, or .export.json files were written to disk.`,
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

function buildMockWords(
  text: string,
  startSeconds: number,
  endSeconds: number,
  lowWordIndex = -1
): { words: TranscriptWordTiming[]; meanProbability: number | null } {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { words: [], meanProbability: null };
  const span = Math.max(1, endSeconds - startSeconds);
  const slot = span / tokens.length;
  const words: TranscriptWordTiming[] = tokens.map((word, idx) => ({
    word,
    start: Math.round((startSeconds + idx * slot) * 100) / 100,
    end: Math.round((startSeconds + (idx + 1) * slot - 0.03) * 100) / 100,
    probability: idx === lowWordIndex ? 0.48 : 0.91 - (idx % 4) * 0.03,
  }));
  const sum = words.reduce((acc, w) => acc + (w.probability ?? 0), 0);
  return {
    words,
    meanProbability: Math.round((sum / words.length) * 1000) / 1000,
  };
}

export class MockTranscriberAdapter implements TranscriberAdapter {
  public readonly mode = 'mock' as const;

  async transcribeAndSuggestSegments(options: TranscribeOptions): Promise<TranscriptionPreviewResult> {
    if (!options.durationHintSeconds || options.durationHintSeconds <= 10) {
      return {
        adapter: 'mock',
        deviceUsed: 'mock',
        model: options.model,
        language: 'en',
        isMock: true,
        segments: [],
        notes:
          'Mock mode (preview only): source duration is unknown, so no synthetic transcript timeline was invented. Connect faster-whisper locally for real speech segments.',
      };
    }

    const maxDur = options.durationHintSeconds;

    const seg1Start = Math.min(Math.round(maxDur * 0.08 * 10) / 10, Math.max(0, maxDur - 28));
    const seg1End = Math.min(maxDur, Math.round((seg1Start + Math.min(32, maxDur * 0.35)) * 10) / 10);

    const seg2Start = Math.min(Math.round(maxDur * 0.45 * 10) / 10, Math.max(0, maxDur - 28));
    const seg2End = Math.min(maxDur, Math.round((seg2Start + Math.min(34, maxDur * 0.35)) * 10) / 10);

    const seg3Start = Math.min(Math.round(maxDur * 0.78 * 10) / 10, Math.max(0, maxDur - 14));
    const seg3End = Math.min(maxDur, Math.round((seg3Start + Math.min(26, maxDur * 0.22)) * 10) / 10);

    const jargonSample = (options.termsJargon || '')
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)[0];

    const t1 = jargonSample
      ? `Most people miss ${jargonSample} in the first three seconds of retention. Open directly on the surprising result.`
      : 'Most people miss the first three seconds of retention. Open directly on the surprising result and cut every filler pause.';
    const w1 = buildMockWords(t1, seg1Start, Math.max(seg1Start + 2, seg1End), 3);

    const t2 = 'Here is the exact three-step process we used to double viewer watch time without changing the camera setup.';
    const w2 = buildMockWords(t2, seg2Start, Math.max(seg2Start + 2, seg2End));

    const segments: TranscriptionPreviewResult['segments'] = [
      {
        id: 'seg_mock_1',
        startSeconds: seg1Start,
        endSeconds: Math.max(seg1Start + 2, seg1End),
        title: 'Opening Hook & Key Claim (Mock Preview)',
        transcript: t1,
        confidence: w1.meanProbability,
        words: w1.words,
        isMock: true,
      },
      {
        id: 'seg_mock_2',
        startSeconds: seg2Start,
        endSeconds: Math.max(seg2Start + 2, seg2End),
        title: 'Tactical Step-by-Step Breakdown (Mock Preview)',
        transcript: t2,
        confidence: w2.meanProbability,
        words: w2.words,
        isMock: true,
      },
    ];

    if (seg3End - seg3Start >= 6 && seg3Start > seg2Start + 4) {
      const t3 = 'Save this workflow before your next upload and check the pinned rule checklist so every clip qualifies.';
      const w3 = buildMockWords(t3, seg3Start, seg3End);
      segments.push({
        id: 'seg_mock_3',
        startSeconds: seg3Start,
        endSeconds: seg3End,
        title: 'Closing Takeaway & Callout (Mock Preview)',
        transcript: t3,
        confidence: w3.meanProbability,
        words: w3.words,
        isMock: true,
      });
    }

    return {
      adapter: 'mock',
      deviceUsed: 'mock',
      model: options.model,
      language: 'en',
      isMock: true,
      segments,
      notes: 'Mock transcript (preview only): simulated faster-whisper segment suggestions. Not usable for real plans, auto-edit, or export.',
    };
  }
}
