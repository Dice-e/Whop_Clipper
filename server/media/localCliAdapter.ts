import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import type {
  CaptionStyle,
  CropFocus,
  DownloadFootageResult,
  MediaProbeResult,
  TranscriptSegmentSuggestion,
  TranscriptWordTiming,
  TranscriptionPreviewResult,
  VideoZoomMode,
} from '../../src/types/clipper.ts';
import { assertSafePublicMediaUrl } from '../security.ts';
import { readRawLocalSettings } from '../settings.ts';
import {
  parseKeepRanges,
  remapWords,
  selectExpression,
  timeTranscriptWords,
  type KeepRange,
} from './timing.ts';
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

function chunkWords(words: TranscriptWordTiming[], size: number) {
  const chunks: TranscriptWordTiming[][] = [];
  let current: TranscriptWordTiming[] = [];
  for (const word of words) {
    const previous = current[current.length - 1];
    // Start a new caption when it is full or the speaker pauses.
    if (current.length === size || (previous && word.start - previous.end > 0.6)) {
      chunks.push(current);
      current = [];
    }
    current.push(word);
  }
  if (current.length) chunks.push(current);

  return chunks.map((chunk, i) => {
    const start = chunk[0].start;
    const nextStart = chunks[i + 1]?.[0].start ?? Infinity;
    const end = Math.max(start + 0.1, Math.min(nextStart, chunk[chunk.length - 1].end + 0.3));
    return { words: chunk, start, end };
  });
}

function buildSrt(words: TranscriptWordTiming[]): string {
  return chunkWords(words, 5)
    .map(
      (c, i) =>
        `${i + 1}\n${formatSrtTimestamp(c.start)} --> ${formatSrtTimestamp(c.end)}\n${c.words.map((w) => w.word).join(' ')}\n`
    )
    .join('\n');
}

function formatAssTimestamp(seconds: number): string {
  const safe = Math.max(0, seconds);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const cs = Math.min(99, Math.round((safe - Math.floor(safe)) * 100));
  return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\{/g, '(').replace(/\}/g, ')');
}

function buildWordHighlightAss(words: TranscriptWordTiming[]): string {
  if (words.length === 0) return '';

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: 1080',
    'PlayResY: 1920',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: WordHighlight,Arial,62,&H0000FFFF,&H00FFFFFF,&H00000000,&H90000000,-1,0,0,0,100,100,0,0,1,4,2,2,48,48,260,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const events = chunkWords(words, 4).map((c) => {
    const karaokeLine = c.words
      .map((w, i) => {
        // Highlight each word until the next one begins.
        const until = c.words[i + 1]?.start ?? c.end;
        return `{\\kf${Math.max(1, Math.round((until - w.start) * 100))}}${escapeAssText(w.word)}`;
      })
      .join(' ');
    return `Dialogue: 0,${formatAssTimestamp(c.start)},${formatAssTimestamp(c.end)},WordHighlight,,0,0,0,,${karaokeLine}`;
  });

  return [...header, ...events].join('\n');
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

function getCropFilter(cropFocus?: CropFocus, height = 1920): string {
  switch (cropFocus) {
    case 'left':
      return `crop=1080:${height}:0:0`;
    case 'right':
      return `crop=1080:${height}:iw-1080:0`;
    case 'center':
    default:
      return `crop=1080:${height}:(iw-1080)/2:0`;
  }
}

function getZoomFilters(zoomMode: VideoZoomMode | undefined, durationSeconds: number): string[] {
  const safeDur = Math.max(1, Math.round(durationSeconds * 10) / 10);
  if (zoomMode === 'slow-push') {
    return [
      `scale=w='trunc(1080*(1+0.12*min(t/${safeDur},1))/2)*2':h='trunc(1920*(1+0.12*min(t/${safeDur},1))/2)*2':eval=frame`,
      'crop=1080:1920:(iw-1080)/2:(ih-1920)/2',
    ];
  }
  if (zoomMode === 'punch-in') {
    return [
      `scale=w='trunc(1080*(1+0.12*lt(mod(t,6),3))/2)*2':h='trunc(1920*(1+0.12*lt(mod(t,6),3))/2)*2':eval=frame`,
      'crop=1080:1920:(iw-1080)/2:(ih-1920)/2',
    ];
  }
  return [];
}

function wrapHookTextForBanner(raw: string): string {
  const clean = raw.replace(/[\r\n\t\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);
  if (!clean) return '';
  const words = clean.split(' ');
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (!current) {
      current = word;
    } else if (`${current} ${word}`.length <= 24) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
    if (lines.length === 2) break;
  }
  if (current && lines.length < 3) {
    lines.push(current);
  }
  return lines.slice(0, 3).join('\n');
}

function escapeFfmpegFilterPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

const HDR_COLOR_TRANSFERS = new Set(['arib-std-b67', 'smpte2084']);
const HDR_TO_SDR_TONEMAP_FILTER =
  'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';

function resolveDrawtextFontFile(): string {
  const candidates =
    process.platform === 'win32'
      ? ['arialbd.ttf', 'arial.ttf', 'segoeui.ttf'].map((fontName) =>
          path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts', fontName)
        )
      : process.platform === 'darwin'
        ? [
            '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
            '/System/Library/Fonts/Supplemental/Arial.ttf',
            '/Library/Fonts/Arial.ttf',
            '/System/Library/Fonts/Helvetica.ttc',
          ]
        : [
            '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
            '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
            '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
            '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
            '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
          ];

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // try next font candidate
    }
  }

  if (process.platform === 'win32') {
    const winFontsDir = path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts');
    throw new Error(
      `Hook banner export requires a system font, but none of arialbd.ttf, arial.ttf, or segoeui.ttf was found in ${winFontsDir}.`
    );
  }

  throw new Error(
    'Hook banner export requires a system font file (.ttf/.ttc), but no default font was found.'
  );
}

const audioDecoderCache = new Map<string, Set<string>>();

async function getSupportedAudioDecoders(ffmpegPath: string): Promise<Set<string> | null> {
  const cached = audioDecoderCache.get(ffmpegPath);
  if (cached) return cached;

  try {
    const { stdout } = await execFileAsync(ffmpegPath, ['-hide_banner', '-decoders'], {
      maxBuffer: 4 * 1024 * 1024,
    });
    const decoders = new Set<string>();
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^\s*A[A-Z.]*\s+([^\s]+)(?:.*\(codec\s+([^\s)]+)\))?/i.exec(line);
      if (!match) continue;
      if (match[1]) decoders.add(match[1].trim().toLowerCase());
      if (match[2]) decoders.add(match[2].trim().toLowerCase());
    }
    if (decoders.size > 0) {
      audioDecoderCache.set(ffmpegPath, decoders);
      return decoders;
    }
  } catch {
    // fall back to explicit exclusion if -decoders cannot be read
  }
  return null;
}

interface ExportMediaInspection {
  fps: number;
  durationSeconds: number;
  isHdr: boolean;
  audioStreamSpecifier: string | null;
}

const ALLOWED_OVERLAY_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

function resolveValidOverlayImage(rawPath?: string): string | null {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed) return null;
  const resolved = path.resolve(trimmed);
  const ext = path.extname(resolved).toLowerCase();
  if (!ALLOWED_OVERLAY_IMAGE_EXTS.has(ext)) return null;
  try {
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return null;
    }
    return resolved;
  } catch {
    return null;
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
    const baseName = path.parse(options.outputFileName).name;
    let duration = Math.max(1, options.endSeconds - options.startSeconds);

    const mediaInfo = await this.inspectMediaForExport(settings.ffmpegPath, resolvedInput);

    let words = timeTranscriptWords(
      options.transcriptText,
      options.words ?? [],
      options.startSeconds,
      options.endSeconds
    );

    // Silence trimming cuts video and audio together, then moves captions to match.
    const trim = options.trimSilence
      ? await this.findKeepRanges(
          settings.ffmpegPath,
          resolvedInput,
          options.startSeconds,
          options.endSeconds,
          mediaInfo
        )
      : null;
    if (trim) {
      words = remapWords(words, trim.keeps);
      duration = trim.keeps.reduce((total, k) => total + k.end - k.start, 0);
    }

    const tempFilesToCleanup: string[] = [];
    const postFilters: string[] = [];

    // 1. Optional Dynamic Zoom
    postFilters.push(...getZoomFilters(options.zoomMode, duration));

    // 2. Optional On-Screen Hook Banner (first 4.5s, rendered safely via UTF-8 textfile + explicit fontfile)
    const wrappedHook = wrapHookTextForBanner(options.hookText || '');
    if (wrappedHook) {
      const fontFile = resolveDrawtextFontFile();
      const escapedFontPath = escapeFfmpegFilterPath(fontFile);
      const hookTextPath = resolveInsideDir(settings.outputDir, `${baseName}.hook.txt`);
      fs.writeFileSync(hookTextPath, wrappedHook, 'utf8');
      tempFilesToCleanup.push(hookTextPath);
      const escapedHookPath = escapeFfmpegFilterPath(hookTextPath);
      postFilters.push(
        `drawtext=fontfile='${escapedFontPath}':textfile='${escapedHookPath}':expansion=none:fontcolor=white:fontsize=54:line_spacing=10:box=1:boxcolor=black@0.82:boxborderw=24:x=(w-text_w)/2:y=165:enable='between(t,0,4.5)'`
      );
    }

    // 3. Optional Burned-In Captions
    let hasSubtitles = false;
    if (options.captionsEnabled && options.transcriptText.trim().length > 0) {
      if (options.captionStyle === 'word-highlight') {
        const assContent = buildWordHighlightAss(words);
        if (assContent) {
          const tempAssPath = resolveInsideDir(settings.outputDir, `${baseName}.ass`);
          fs.writeFileSync(tempAssPath, assContent, 'utf8');
          tempFilesToCleanup.push(tempAssPath);
          postFilters.push(`ass='${escapeFfmpegFilterPath(tempAssPath)}'`);
          hasSubtitles = true;
        }
      } else {
        const srtContent = buildSrt(words);
        if (srtContent) {
          const tempSrtPath = resolveInsideDir(settings.outputDir, `${baseName}.srt`);
          fs.writeFileSync(tempSrtPath, srtContent, 'utf8');
          tempFilesToCleanup.push(tempSrtPath);
          const forceStyle = getAssForceStyle(options.captionStyle);
          postFilters.push(`subtitles='${escapeFfmpegFilterPath(tempSrtPath)}':force_style='${forceStyle}'`);
          hasSubtitles = true;
        }
      }
    }

    // 4. Optional Campaign Logo / Watermark Image Overlay
    const validOverlay = resolveValidOverlayImage(options.overlayAssetPath);

    const args: string[] = [
      '-y',
      '-ss',
      String(options.startSeconds),
      '-to',
      String(options.endSeconds),
      '-i',
      resolvedInput,
    ];

    if (validOverlay) {
      args.push('-i', validOverlay);
    }

    const isSplitScreen = options.layoutMode === 'split-screen';
    const postChain = postFilters.length > 0 ? `,${postFilters.join(',')}` : '';
    const hdrPrefix = mediaInfo.isHdr ? `${HDR_TO_SDR_TONEMAP_FILTER},` : '';
    const graphParts: string[] = [];
    let videoIn = '[0:v]';

    if (trim && mediaInfo.audioStreamSpecifier) {
      const keep = selectExpression(trim.keeps, trim.fps);
      graphParts.push(
        `[0:v]fps=${trim.fps},select='${keep}',setpts=N/${trim.fps}/TB[vtrim]`,
        // One audio block per video frame, so both streams drop exactly the same spans.
        `[${mediaInfo.audioStreamSpecifier}]aresample=48000,asetnsamples=n=${48000 / trim.fps}:p=0,aselect='${keep}',asetpts=N/SR/TB[aout]`
      );
      videoIn = '[vtrim]';
    }

    if (isSplitScreen) {
      graphParts.push(
        `${videoIn}${hdrPrefix}split=2[vtop][vbot]`,
        `[vtop]scale=1080:960:force_original_aspect_ratio=increase,${getCropFilter(options.cropFocus, 960)}[top]`,
        `[vbot]scale=1080:960:force_original_aspect_ratio=increase,crop=1080:960:(iw-1080)/2:(ih-960)/2[bot]`,
        `[top][bot]vstack=inputs=2${postChain}[vbase]`
      );
    } else {
      graphParts.push(
        `${videoIn}${hdrPrefix}scale=1080:1920:force_original_aspect_ratio=increase,${getCropFilter(options.cropFocus, 1920)}${postChain}[vbase]`
      );
    }

    if (validOverlay) {
      graphParts.push(`[1:v]scale=160:-1[logo]`, `[vbase][logo]overlay=x=W-w-44:y=60[vout]`);
    }

    args.push('-filter_complex', graphParts.join(';'), '-map', validOverlay ? '[vout]' : '[vbase]');

    if (trim && mediaInfo.audioStreamSpecifier) {
      args.push('-map', '[aout]');
    } else if (mediaInfo.audioStreamSpecifier) {
      args.push('-map', mediaInfo.audioStreamSpecifier);
    }

    args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'fast', '-crf', '20');
    if (trim || mediaInfo.audioStreamSpecifier) {
      args.push('-c:a', 'aac', '-b:a', '160k');
    }
    args.push('-movflags', '+faststart', outputPath);

    try {
      await execFileAsync(settings.ffmpegPath, args, { maxBuffer: 20 * 1024 * 1024 });
    } finally {
      for (const tempFile of tempFilesToCleanup) {
        try {
          if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
        } catch {
          // ignore cleanup failure
        }
      }
    }

    const activeEffects = [
      isSplitScreen ? 'split-screen' : `${options.cropFocus || 'center'} crop`,
      mediaInfo.isHdr ? 'HDR->SDR tonemapped' : '',
      options.zoomMode && options.zoomMode !== 'none' ? options.zoomMode : '',
      wrappedHook ? 'hook banner' : '',
      hasSubtitles ? `${options.captionStyle} captions` : '',
      validOverlay ? 'logo overlay' : '',
      trim ? 'silence-trimmed' : '',
    ].filter(Boolean);

    return {
      adapter: 'local',
      outputPath,
      durationSeconds: Math.round(duration * 100) / 100,
      notes: `Exported locally to 1080x1920 MP4 (${activeEffects.join(', ')}) via FFmpeg.`,
    };
  }

  private async inspectMediaForExport(
    ffmpegPath: string,
    input: string
  ): Promise<ExportMediaInspection> {
    const ffprobeBinary = ffmpegPath.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
    const [{ stdout }, supportedDecoders] = await Promise.all([
      execFileAsync(ffprobeBinary, [
        '-v',
        'quiet',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        input,
      ]),
      getSupportedAudioDecoders(ffmpegPath),
    ]);

    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        codec_tag_string?: string;
        r_frame_rate?: string;
        color_transfer?: string;
      }>;
    };

    const streams = parsed.streams ?? [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    const [fpsNum, fpsDen] = (videoStream?.r_frame_rate ?? '30/1').split('/').map(Number);
    const fps = fpsDen ? Math.round((fpsNum / fpsDen) * 100) / 100 : 30;
    const durationSeconds = Math.round(Number(parsed.format?.duration ?? 0));
    const colorTransfer = String(videoStream?.color_transfer || '').trim().toLowerCase();
    const isHdr = HDR_COLOR_TRANSFERS.has(colorTransfer);

    const audioStreams = streams.filter((s) => s.codec_type === 'audio');
    let audioStreamSpecifier: string | null = null;
    for (let idx = 0; idx < audioStreams.length; idx++) {
      const stream = audioStreams[idx];
      const codecName = String(stream.codec_name || '').trim().toLowerCase();
      const codecTag = String(stream.codec_tag_string || '').trim().toLowerCase();
      if (!codecName || codecName === 'unknown' || codecName === 'none') continue;
      if (codecName.includes('apac') || codecTag.includes('apac')) continue;
      if (supportedDecoders && !supportedDecoders.has(codecName)) continue;
      audioStreamSpecifier = `0:a:${idx}`;
      break;
    }

    return {
      fps,
      durationSeconds,
      isHdr,
      audioStreamSpecifier,
    };
  }

  /** Returns null when there is nothing to trim (no decodable audio, no pauses, or all silent). */
  private async findKeepRanges(
    ffmpegPath: string,
    input: string,
    startSeconds: number,
    endSeconds: number,
    mediaInfo: ExportMediaInspection
  ): Promise<{ keeps: KeepRange[]; fps: number } | null> {
    if (!mediaInfo.audioStreamSpecifier) return null;

    // Frame rates that divide 48 kHz audio into whole samples.
    const fps = [24, 25, 30, 50, 60].reduce((best, rate) =>
      Math.abs(rate - mediaInfo.fps) < Math.abs(best - mediaInfo.fps) ? rate : best
    );
    const { stderr } = await execFileAsync(
      ffmpegPath,
      [
        '-hide_banner', '-nostats',
        '-ss', String(startSeconds), '-to', String(endSeconds), '-i', input,
        '-map', mediaInfo.audioStreamSpecifier,
        '-vn', '-af', 'silencedetect=noise=-38dB:d=0.45', '-f', 'null', '-',
      ],
      { maxBuffer: 20 * 1024 * 1024 }
    );

    const clipEnd = Math.min(endSeconds, mediaInfo.durationSeconds || endSeconds);
    const duration = Math.max(1, clipEnd - startSeconds);
    const keeps = parseKeepRanges(stderr, duration, fps);
    const kept = keeps.reduce((total, k) => total + k.end - k.start, 0);
    return kept >= 1 && kept < duration - 0.1 ? { keeps, fps } : null;
  }

  async downloadFootage(url: string): Promise<DownloadFootageResult> {
    const parsed = await assertSafePublicMediaUrl(url, true);

    const settings = readRawLocalSettings();
    const sourcesDir = path.resolve(settings.outputDir, 'sources');
    if (!fs.existsSync(sourcesDir)) {
      fs.mkdirSync(sourcesDir, { recursive: true });
    }

    const template = path.join(sourcesDir, '%(title).80s [%(id)s].%(ext)s');
    const { stdout } = await execFileAsync(
      settings.ytdlpPath,
      [
        '-f',
        'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b',
        '--merge-output-format',
        'mp4',
        '--no-playlist',
        '--print',
        'after_move:filepath',
        '-o',
        template,
        '--',
        parsed.toString(),
      ],
      { maxBuffer: 10 * 1024 * 1024 }
    );

    const downloadedRaw = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .pop();

    if (!downloadedRaw) {
      throw new Error('yt-dlp did not return an output file path.');
    }

    const resolvedOutput = path.resolve(downloadedRaw);
    if (!resolvedOutput.startsWith(sourcesDir + path.sep) || !fs.existsSync(resolvedOutput)) {
      throw new Error('Downloaded file could not be verified inside configured sources directory.');
    }

    return {
      adapter: 'local',
      fileName: path.basename(resolvedOutput),
      filePath: resolvedOutput,
      notes: 'Downloaded locally via yt-dlp.',
    };
  }
}

/**
 * Local Windows / Desktop implementation backed by faster-whisper.
 * Attempts CUDA GPU acceleration first (RTX 4050) and falls back cleanly to CPU int8.
 * Groups raw speech segments into 20-55 second short-form clip suggestions with word timings.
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
      '  segs, info = m.transcribe(video_path, vad_filter=True, word_timestamps=True)',
      '  raw = []',
      '  for s in segs:',
      '    if not s.text.strip(): continue',
      '    wlist = [{"word": w.word.strip(), "start": float(w.start), "end": float(w.end)} for w in (s.words or []) if w.word.strip()]',
      '    raw.append({"start": float(s.start), "end": float(s.end), "text": s.text.strip(), "words": wlist})',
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
    raw: Array<{ start: number; end: number; text: string; words?: TranscriptWordTiming[] }>
  ): TranscriptSegmentSuggestion[] {
    if (raw.length === 0) return [];
    const grouped: TranscriptSegmentSuggestion[] = [];
    let currentStart = raw[0].start;
    let currentEnd = raw[0].end;
    let buffer: string[] = [];
    let wordBuffer: TranscriptWordTiming[] = [];

    for (const seg of raw) {
      if (buffer.length === 0) {
        currentStart = seg.start;
      }
      buffer.push(seg.text);
      if (Array.isArray(seg.words)) {
        wordBuffer.push(...seg.words);
      }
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
          words: wordBuffer,
        });
        buffer = [];
        wordBuffer = [];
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
        words: wordBuffer,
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
