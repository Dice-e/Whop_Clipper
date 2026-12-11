import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import type {
  CaptionStyle,
  MediaProbeResult,
  TranscriptSegmentSuggestion,
  TranscriptionPreviewResult,
} from '../../src/types/clipper.ts';
import { readRawLocalSettings } from '../settings.ts';
import type {
  ExportVerticalClipOptions,
  ExportVerticalClipResult,
  MediaProcessorAdapter,
  ProbeVideoHints,
  TranscribeOptions,
  TranscriberAdapter,
} from './interfaces.ts';

const execFileAsync = promisify(execFile);

function formatSrtTimestamp(seconds: number): string {
  const safe = Math.max(0, seconds);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const ms = Math.round((safe - Math.floor(safe)) * 1000);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function buildSrtFromTranscript(transcript: string, durationSeconds: number): string {
  const words = transcript.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';

  const chunkSize = 5;
  const chunks: string[] = [];
  for (let i = 0; i < words.length; i += chunkSize) {
    chunks.push(words.slice(i, i + chunkSize).join(' '));
  }

  const slotDuration = Math.max(0.8, durationSeconds / chunks.length);
  return chunks
    .map((line, index) => {
      const start = index * slotDuration;
      const end = Math.min(durationSeconds, (index + 1) * slotDuration);
      return `${index + 1}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}\n${line}\n`;
    })
    .join('\n');
}

function getAssForceStyle(style: CaptionStyle): string {
  switch (style) {
    case 'center-highlight':
      return 'FontName=Arial,FontSize=22,Bold=1,PrimaryColour=&H0000FFFF,OutlineColour=&H00000000,BackColour=&H80000000,Outline=2,Shadow=1,Alignment=5';
    case 'minimal-clean':
      return 'FontName=Arial,FontSize=17,Bold=0,PrimaryColour=&H00FFFFFF,OutlineColour=&H00111111,Outline=1,Shadow=0,Alignment=2,MarginV=55';
    case 'bold-bottom':
    default:
      return 'FontName=Arial,FontSize=21,Bold=1,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,Outline=2,Shadow=1,Alignment=2,MarginV=70';
  }
}

function resolveInsideDir(baseDir: string, fileName: string): string {
  const normalizedBase = path.resolve(baseDir);
  if (!fs.existsSync(normalizedBase)) {
    fs.mkdirSync(normalizedBase, { recursive: true });
  }
  const safeName = path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_');
  const resolved = path.resolve(normalizedBase, safeName);
  if (!resolved.startsWith(normalizedBase + path.sep)) {
    throw new Error('Resolved output path escaped configured output directory.');
  }
  return resolved;
}

/**
 * Local Windows / Desktop implementation backed by FFmpeg CLI.
 * Invokes binaries directly via execFile (never shell: true).
 */
export class LocalCliMediaProcessorAdapter implements MediaProcessorAdapter {
  public readonly mode = 'local' as const;

  async probeVideo(filePath: string, _hints?: ProbeVideoHints): Promise<MediaProbeResult> {
    const settings = readRawLocalSettings();
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
      return {
        adapter: 'local',
        available: false,
        fileName: path.basename(resolved),
        durationSeconds: 0,
        width: 0,
        height: 0,
        fps: 0,
        notes: `Video file not found at ${resolved}`,
      };
    }

    const ffprobeBinary = settings.ffmpegPath.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
    const { stdout } = await execFileAsync(ffprobeBinary, [
      '-v',
      'quiet',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      resolved,
    ]);

    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string; width?: number; height?: number; r_frame_rate?: string }>;
    };
    const videoStream = parsed.streams?.find((s) => s.codec_type === 'video');
    const [fpsNum, fpsDen] = (videoStream?.r_frame_rate ?? '30/1').split('/').map(Number);

    return {
      adapter: 'local',
      available: true,
      fileName: path.basename(resolved),
      durationSeconds: Math.round(Number(parsed.format?.duration ?? 0)),
      width: Number(videoStream?.width ?? 0),
      height: Number(videoStream?.height ?? 0),
      fps: fpsDen ? Math.round((fpsNum / fpsDen) * 100) / 100 : 30,
      notes: 'Probed locally using ffprobe.',
    };
  }

  async exportVerticalClip(options: ExportVerticalClipOptions): Promise<ExportVerticalClipResult> {
    const settings = readRawLocalSettings();
    const resolvedInput = path.resolve(options.inputPath);
    if (!fs.existsSync(resolvedInput)) {
      throw new Error(`Source video not found at ${resolvedInput}`);
    }

    const outputPath = resolveInsideDir(settings.outputDir, options.outputFileName);
    const duration = Math.max(1, options.endSeconds - options.startSeconds);

    // Center 9:16 crop preserving full height when landscape, or fit/pad cleanly to 1080x1920
    const filterParts = [
      'scale=1080:1920:force_original_aspect_ratio=increase',
      'crop=1080:1920',
    ];

    let tempSrtPath: string | null = null;
    if (options.captionsEnabled && options.transcriptText.trim().length > 0) {
      const srtContent = buildSrtFromTranscript(options.transcriptText, duration);
      if (srtContent) {
        tempSrtPath = resolveInsideDir(
          settings.outputDir,
          `${path.parse(options.outputFileName).name}.srt`
        );
        fs.writeFileSync(tempSrtPath, srtContent, 'utf8');
        const escapedSrt = tempSrtPath.replace(/\\/g, '/').replace(/:/g, '\\:');
        const forceStyle = getAssForceStyle(options.captionStyle);
        filterParts.push(`subtitles='${escapedSrt}':force_style='${forceStyle}'`);
      }
    }

    await execFileAsync(settings.ffmpegPath, [
      '-y',
      '-ss',
      String(options.startSeconds),
      '-to',
      String(options.endSeconds),
      '-i',
      resolvedInput,
      '-vf',
      filterParts.join(','),
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '20',
      '-c:a',
      'aac',
      '-b:a',
      '160k',
      '-movflags',
      '+faststart',
      outputPath,
    ]);

    return {
      adapter: 'local',
      outputPath,
      durationSeconds: Math.round(duration * 100) / 100,
      notes: tempSrtPath
        ? 'Exported locally to 1080x1920 MP4 with burned-in captions via FFmpeg.'
        : 'Exported locally to 1080x1920 MP4 via FFmpeg.',
    };
  }
}

/**
 * Local Windows / Desktop implementation backed by faster-whisper.
 * Attempts CUDA GPU acceleration first (RTX 4050) and falls back cleanly to CPU int8.
 * Groups raw speech segments into 20-55 second short-form clip suggestions.
 */
export class LocalCliTranscriberAdapter implements TranscriberAdapter {
  public readonly mode = 'local' as const;

  private buildInlineScript(): string {
    return [
      'import json, sys',
      'from faster_whisper import WhisperModel',
      'video_path, model_size, device = sys.argv[1], sys.argv[2], sys.argv[3]',
      'def run_model(dev):',
      '  compute = "float16" if dev == "cuda" else "int8"',
      '  m = WhisperModel(model_size, device=dev, compute_type=compute)',
      '  segs, info = m.transcribe(video_path, vad_filter=True)',
      '  raw = [{"start": float(s.start), "end": float(s.end), "text": s.text.strip()} for s in segs if s.text.strip()]',
      '  return {"deviceUsed": dev, "language": info.language, "raw": raw}',
      'try:',
      '  res = run_model("cuda" if device in ("auto", "cuda") else "cpu")',
      'except Exception:',
      '  if device == "cpu": raise',
      '  res = run_model("cpu")',
      'print(json.dumps(res))',
    ].join('\n');
  }

  private groupIntoClipSuggestions(
    raw: Array<{ start: number; end: number; text: string }>
  ): TranscriptSegmentSuggestion[] {
    if (raw.length === 0) return [];
    const grouped: TranscriptSegmentSuggestion[] = [];
    let currentStart = raw[0].start;
    let currentEnd = raw[0].end;
    let buffer: string[] = [];

    for (const seg of raw) {
      if (buffer.length === 0) {
        currentStart = seg.start;
      }
      buffer.push(seg.text);
      currentEnd = seg.end;

      const span = currentEnd - currentStart;
      if (span >= 24) {
        const joined = buffer.join(' ');
        grouped.push({
          id: `seg_${grouped.length + 1}`,
          startSeconds: Math.round(currentStart * 10) / 10,
          endSeconds: Math.round(Math.min(currentEnd, currentStart + 55) * 10) / 10,
          title: joined.slice(0, 56) + (joined.length > 56 ? '...' : ''),
          transcript: joined,
          confidence: 0.92,
        });
        buffer = [];
      }
    }

    if (buffer.length > 0) {
      const joined = buffer.join(' ');
      grouped.push({
        id: `seg_${grouped.length + 1}`,
        startSeconds: Math.round(currentStart * 10) / 10,
        endSeconds: Math.round(currentEnd * 10) / 10,
        title: joined.slice(0, 56) + (joined.length > 56 ? '...' : ''),
        transcript: joined,
        confidence: 0.9,
      });
    }

    return grouped;
  }

  async transcribeAndSuggestSegments(options: TranscribeOptions): Promise<TranscriptionPreviewResult> {
    const settings = readRawLocalSettings();
    const pythonExe = settings.whisperCommand.split(/\s+/)[0] || 'python';
    const resolved = path.resolve(options.audioOrVideoPath);

    if (!fs.existsSync(resolved)) {
      throw new Error(`Video file not found at ${resolved}`);
    }

    const { stdout } = await execFileAsync(
      pythonExe,
      ['-c', this.buildInlineScript(), resolved, options.model, options.preferredDevice],
      { maxBuffer: 20 * 1024 * 1024 }
    );

    const parsed = JSON.parse(stdout) as {
      deviceUsed: 'cuda' | 'cpu';
      language: string;
      raw: Array<{ start: number; end: number; text: string }>;
    };

    return {
      adapter: 'local',
      deviceUsed: parsed.deviceUsed,
      model: options.model,
      language: parsed.language,
      segments: this.groupIntoClipSuggestions(parsed.raw),
      notes: `Transcribed locally via faster-whisper on ${parsed.deviceUsed.toUpperCase()}.`,
    };
  }
}
