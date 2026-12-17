import crypto from 'crypto';
import os from 'os';
import { execFile, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import type {
  CaptionStyle,
  CropFocus,
  DownloadFootageResult,
  ExportManifest,
  FramingPreviewFrame,
  FramingPreviewResult,
  MediaProbeResult,
  SilenceTrimPreviewResult,
  SilenceTrimRemoval,
  TranscriptSegmentSuggestion,
  TranscriptWordTiming,
  TranscriptionPreviewResult,
  VideoTypeOption,
  VideoZoomMode,
} from '../../src/types/clipper.ts';
import { getWhisperCacheDir } from '../paths.ts';
import { assertSafePublicMediaUrl } from '../security.ts';
import { readRawLocalSettings } from '../settings.ts';
import {
  mapTimeThroughKeepRanges,
  parseKeepRanges,
  remapWords,
  remapWordsForKeyMoment,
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

import {
  chunkWords,
  formatSrtTimestamp,
  splitCaptionWordsIntoBalancedLines,
  type CaptionChunk,
} from '../../src/shared/captions.ts';

export {
  chunkWords,
  formatSrtTimestamp,
  splitCaptionWordsIntoBalancedLines,
  type CaptionChunk,
};

const execFileAsync = promisify(execFile);

export function buildSrt(words: TranscriptWordTiming[]): string {
  return chunkWords(words, 6)
    .map((c, i) => {
      const lines = splitCaptionWordsIntoBalancedLines(c.words)
        .map((line) => line.map((w) => w.word.trim()).join(' '))
        .join('\n');
      return `${i + 1}\n${formatSrtTimestamp(c.start)} --> ${formatSrtTimestamp(c.end)}\n${lines}\n`;
    })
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

export function escapeAssText(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '(')
    .replace(/\}/g, ')');
}

export function resolveBundledFontsDir(): { dir: string | null; usingBundledFont: boolean; fontFamily: string } {
  const overrideDir = process.env.WHOP_CLIPPER_FONTS_DIR?.trim();
  const disableBundled = process.env.WHOP_CLIPPER_DISABLE_BUNDLED_FONTS === '1';
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates: string[] = [];

  // Item 18: Only accept an explicit env dir if it actually contains Poppins-ExtraBold.ttf;
  // otherwise fall through to bundled fonts so a stale/empty env var never downgrades to Arial.
  if (overrideDir) {
    candidates.push(overrideDir);
  }
  if (!disableBundled) {
    if (resourcesPath) {
      candidates.push(path.join(resourcesPath, 'fonts'));
    }
    candidates.push(path.resolve(process.cwd(), 'assets', 'fonts'));
  }

  for (const dir of candidates) {
    try {
      const ttf = path.join(dir, 'Poppins-ExtraBold.ttf');
      if (fs.existsSync(ttf) && fs.statSync(ttf).isFile()) {
        return { dir, usingBundledFont: true, fontFamily: 'Poppins ExtraBold' };
      }
    } catch {
      // try next candidate
    }
  }

  return { dir: null, usingBundledFont: false, fontFamily: 'Arial Bold' };
}

export function getAssStyleDefinition(
  style: CaptionStyle,
  fontName = 'Poppins ExtraBold',
  boldFlag = 0
): { name: string; line: string } {
  switch (style) {
    case 'center-highlight':
      return {
        name: 'CenterHighlight',
        // BorderStyle=3 draws a box using OutlineColour (&H90000000 semi-transparent black)
        line: `Style: CenterHighlight,${fontName},120,&H00FFFFFF,&H00FFFFFF,&H90000000,&H90000000,${boldFlag},0,0,0,100,100,0,0,3,8,2,5,60,60,0,1`,
      };
    case 'minimal-clean':
      return {
        name: 'MinimalClean',
        line: `Style: MinimalClean,${fontName},96,&H00FFFFFF,&H00FFFFFF,&H00111111,&H64000000,${boldFlag},0,0,0,100,100,0,0,1,5,1,2,60,60,260,1`,
      };
    case 'word-highlight':
      return {
        name: 'WordHighlight',
        // PrimaryColour is active spoken yellow (&H0000FFFF); SecondaryColour is upcoming white (&H00FFFFFF)
        line: `Style: WordHighlight,${fontName},118,&H0000FFFF,&H00FFFFFF,&H00000000,&H64000000,${boldFlag},0,0,0,100,100,0,0,1,8,2,2,50,50,300,1`,
      };
    case 'bold-bottom':
    default:
      return {
        name: 'BoldBottom',
        line: `Style: BoldBottom,${fontName},132,&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,${boldFlag},0,0,0,100,100,0,0,1,8,2,2,50,50,300,1`,
      };
  }
}

export function buildStyledAss(
  words: TranscriptWordTiming[],
  style: CaptionStyle,
  options?: { fontName?: string; boldFlag?: number }
): string {
  const chunks = chunkWords(words, 6);
  if (chunks.length === 0) return '';

  const fontName = options?.fontName ?? 'Poppins ExtraBold';
  const boldFlag = options?.boldFlag ?? (fontName === 'Poppins ExtraBold' ? 0 : -1);
  const styleDef = getAssStyleDefinition(style, fontName, boldFlag);
  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: 1080',
    'PlayResY: 1920',
    'WrapStyle: 2',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    styleDef.line,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const events = chunks.map((c) => {
    const balancedLines = splitCaptionWordsIntoBalancedLines(c.words);
    if (style === 'word-highlight') {
      let flatIdx = 0;
      const lineStrings = balancedLines.map((lineWords) =>
        lineWords
          .map((w) => {
            const until = c.words[flatIdx + 1]?.start ?? c.end;
            flatIdx += 1;
            return `{\\kf${Math.max(1, Math.round((until - w.start) * 100))}}${escapeAssText(w.word.trim())}`;
          })
          .join(' ')
      );
      return `Dialogue: 0,${formatAssTimestamp(c.start)},${formatAssTimestamp(c.end)},${styleDef.name},,0,0,0,,${lineStrings.join('\\N')}`;
    }

    const text = balancedLines
      .map((lineWords) => lineWords.map((w) => escapeAssText(w.word.trim())).join(' '))
      .join('\\N');
    return `Dialogue: 0,${formatAssTimestamp(c.start)},${formatAssTimestamp(c.end)},${styleDef.name},,0,0,0,,${text}`;
  });

  return [...header, ...events].join('\n');
}

export function resolveCropFocusX(cropFocus?: CropFocus, cropFocusX?: number): number {
  if (cropFocusX !== undefined && cropFocusX !== null && Number.isFinite(Number(cropFocusX))) {
    return Math.round(Math.max(0, Math.min(1, Number(cropFocusX))) * 1000) / 1000;
  }
  switch (cropFocus) {
    case 'left':
      return 0;
    case 'right':
      return 1;
    case 'center':
    default:
      return 0.5;
  }
}

export function getCropFilter(cropFocus?: CropFocus, height = 1920, cropFocusX?: number): string {
  const xNorm = resolveCropFocusX(cropFocus, cropFocusX);
  if (xNorm <= 0.001) return `crop=1080:${height}:0:0`;
  if (xNorm >= 0.999) return `crop=1080:${height}:iw-1080:0`;
  if (Math.abs(xNorm - 0.5) < 0.001) return `crop=1080:${height}:(iw-1080)/2:0`;
  return `crop=1080:${height}:(iw-1080)*${xNorm.toFixed(4)}:0`;
}

function getZoomFilters(
  zoomMode: VideoZoomMode | undefined,
  durationSeconds: number,
  zoomCenterX = 0.5,
  zoomCenterY = 0.5,
  resetPts = false
): string[] {
  if (!zoomMode || zoomMode === 'none') return [];
  const safeDur = Math.max(1, Math.round(durationSeconds * 10) / 10);
  const zx = Math.max(0.05, Math.min(0.95, Number.isFinite(zoomCenterX) ? zoomCenterX : 0.5));
  const zy = Math.max(0.05, Math.min(0.95, Number.isFinite(zoomCenterY) ? zoomCenterY : 0.5));
  const prefix = resetPts ? ['setpts=PTS-STARTPTS'] : [];

  if (zoomMode === 'slow-push') {
    return [
      ...prefix,
      `scale=w='trunc(1080*(1+0.18*min(t/${safeDur},1))/2)*2':h='trunc(1920*(1+0.18*min(t/${safeDur},1))/2)*2':eval=frame`,
      `crop=1080:1920:'(iw-1080)*${zx.toFixed(3)}':'(ih-1920)*${zy.toFixed(3)}'`,
      'setsar=1',
    ];
  }
  if (zoomMode === 'punch-in') {
    return [
      ...prefix,
      `scale=w='trunc(1080*(1+0.15*lt(mod(t,6),3))/2)*2':h='trunc(1920*(1+0.15*lt(mod(t,6),3))/2)*2':eval=frame`,
      `crop=1080:1920:'(iw-1080)*${zx.toFixed(3)}':'(ih-1920)*${zy.toFixed(3)}'`,
      'setsar=1',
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

function wrapRequiredOverlayText(raw: string): string {
  const clean = raw.replace(/[\r\n\t\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
  if (!clean) return '';
  const maxPerLine = 28;
  const words = clean.split(' ');
  const lines: string[] = [];
  let current = '';

  const pushChunkedWord = (word: string) => {
    for (let i = 0; i < word.length; i += maxPerLine) {
      lines.push(word.slice(i, i + maxPerLine));
    }
  };

  for (const word of words) {
    if (!current) {
      if (word.length > maxPerLine) {
        pushChunkedWord(word);
      } else {
        current = word;
      }
    } else if (`${current} ${word}`.length <= maxPerLine) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      if (word.length > maxPerLine) {
        pushChunkedWord(word);
        current = '';
      } else {
        current = word;
      }
    }
  }
  if (current) {
    lines.push(current);
  }
  return lines.join('\n');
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

function resolveDrawtextFont(fontInfo: {
  dir: string | null;
  usingBundledFont: boolean;
  fontFamily: string;
}): { fontFile: string; usingBundledFont: boolean; fontFamily: string } {
  if (fontInfo.usingBundledFont && fontInfo.dir) {
    const bundledPoppins = path.join(fontInfo.dir, 'Poppins-ExtraBold.ttf');
    try {
      if (fs.existsSync(bundledPoppins) && fs.statSync(bundledPoppins).isFile()) {
        return { fontFile: bundledPoppins, usingBundledFont: true, fontFamily: 'Poppins ExtraBold' };
      }
    } catch {
      // fall through to system font
    }
  }
  return {
    fontFile: resolveDrawtextFontFile(),
    usingBundledFont: false,
    fontFamily: 'Arial Bold',
  };
}

function parseFfprobeFps(rawRate?: string): number | null {
  if (!rawRate || typeof rawRate !== 'string') return null;
  const parts = rawRate.trim().split('/');
  if (parts.length === 1) {
    const val = Number(parts[0]);
    return Number.isFinite(val) && val > 0 ? Math.round(val * 100) / 100 : null;
  }
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0) {
      return Math.round((num / den) * 100) / 100;
    }
  }
  return null;
}

export const SILENT_AUDIO_LUFS_THRESHOLD = -60;

export async function probeClipAudioLoudness(
  ffmpegPath: string,
  inputPath: string,
  startSeconds: number,
  endSeconds: number,
  audioStreamSpecifier: string
): Promise<{
  ok: boolean;
  lufs: number | null;
  maxVolume: number | null;
  meanVolume: number | null;
  isSilent: boolean;
}> {
  try {
    const { stderr } = await execFileAsync(
      ffmpegPath,
      [
        '-hide_banner',
        '-nostats',
        '-ss',
        String(startSeconds),
        '-to',
        String(endSeconds),
        '-i',
        path.resolve(inputPath),
        '-map',
        audioStreamSpecifier,
        '-vn',
        '-af',
        'volumedetect,loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json',
        '-f',
        'null',
        '-',
      ],
      { maxBuffer: 8 * 1024 * 1024 }
    );
    const maxMatch = /max_volume:\s*(-?[\d.]+|-inf)\s*dB/i.exec(stderr);
    const meanMatch = /mean_volume:\s*(-?[\d.]+|-inf)\s*dB/i.exec(stderr);
    const rawMax = maxMatch ? Number(maxMatch[1]) : NaN;
    const rawMean = meanMatch ? Number(meanMatch[1]) : NaN;
    const maxVolume = Number.isFinite(rawMax) ? rawMax : null;
    const meanVolume = Number.isFinite(rawMean) ? rawMean : null;

    const jsonMatch = /\{[\s\S]*"input_i"[\s\S]*?\}/.exec(stderr);
    const stats = jsonMatch
      ? (JSON.parse(jsonMatch[0]) as { input_i?: string; input_tp?: string })
      : null;
    const rawLufs = stats ? Number(stats.input_i) : NaN;
    const lufs = Number.isFinite(rawLufs) ? rawLufs : null;

    const isSilent =
      lufs === null ||
      lufs < SILENT_AUDIO_LUFS_THRESHOLD ||
      (maxVolume !== null && maxVolume <= -90);

    return {
      ok: true,
      lufs,
      maxVolume,
      meanVolume,
      isSilent,
    };
  } catch {
    return {
      ok: false,
      lufs: null,
      maxVolume: null,
      meanVolume: null,
      isSilent: true,
    };
  }
}

export async function measureAudioLoudness(
  ffmpegPath: string,
  filePath: string
): Promise<{
  ok: boolean;
  lufs: number | null;
  truePeak: number | null;
  inRange: boolean;
}> {
  try {
    const { stderr } = await execFileAsync(
      ffmpegPath,
      [
        '-hide_banner',
        '-nostats',
        '-i',
        path.resolve(filePath),
        '-vn',
        '-af',
        'loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json',
        '-f',
        'null',
        '-',
      ],
      { maxBuffer: 8 * 1024 * 1024 }
    );
    const jsonMatch = /\{[\s\S]*"input_i"[\s\S]*?\}/.exec(stderr);
    if (!jsonMatch) {
      return { ok: false, lufs: null, truePeak: null, inRange: false };
    }
    const stats = JSON.parse(jsonMatch[0]) as { input_i?: string; input_tp?: string };
    const lufs = Number(stats.input_i);
    const tp = Number(stats.input_tp);
    const lufsFinite = Number.isFinite(lufs);
    const tpFinite = Number.isFinite(tp);
    const inRange = lufsFinite && tpFinite && lufs >= -15.5 && lufs <= -12.5 && tp <= -1.0;
    return {
      ok: lufsFinite && tpFinite,
      lufs: lufsFinite ? lufs : null,
      truePeak: tpFinite ? tp : null,
      inRange,
    };
  } catch {
    return { ok: false, lufs: null, truePeak: null, inRange: false };
  }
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

export interface ExportMediaInspection {
  fps: number | null;
  durationSeconds: number | null;
  exactDurationSeconds: number | null;
  width: number | null;
  height: number | null;
  isHdr: boolean;
  audioStreamSpecifier: string | null;
}

export async function inspectLocalMediaFile(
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
      avg_frame_rate?: string;
      color_transfer?: string;
      width?: number;
      height?: number;
    }>;
  };

  const streams = parsed.streams ?? [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const fps = parseFfprobeFps(videoStream?.r_frame_rate) ?? parseFfprobeFps(videoStream?.avg_frame_rate);
  const rawDuration = Number(parsed.format?.duration ?? NaN);
  const exactDurationSeconds = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null;
  const durationSeconds = exactDurationSeconds !== null ? Math.round(exactDurationSeconds) : null;
  const rawW = Number(videoStream?.width ?? NaN);
  const rawH = Number(videoStream?.height ?? NaN);
  const width = Number.isFinite(rawW) && rawW > 0 ? rawW : null;
  const height = Number.isFinite(rawH) && rawH > 0 ? rawH : null;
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
    exactDurationSeconds,
    width,
    height,
    isHdr,
    audioStreamSpecifier,
  };
}

export interface LoudnessPeakCandidate {
  peakSeconds: number;
  startSeconds: number;
  endSeconds: number;
  peakDb: number;
  surgeDb: number;
  score: number;
}

function medianOf(values: number[]): number {
  if (values.length === 0) return -60;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export async function scanAudioLoudnessPeaks(
  ffmpegPath: string,
  inputPath: string,
  audioStreamSpecifier: string,
  durationSeconds: number,
  maxCandidates = 30,
  signal?: AbortSignal,
  minDurationSeconds = 13,
  maxDurationSeconds = 45
): Promise<LoudnessPeakCandidate[]> {
  if (signal?.aborted) {
    throw new Error('Cancelled');
  }
  const resolved = path.resolve(inputPath);
  const sampleRate = 2000;
  const bucketDb: number[] = [];

  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      ffmpegPath,
      [
        '-hide_banner',
        '-nostats',
        '-i',
        resolved,
        '-map',
        audioStreamSpecifier,
        '-vn',
        '-ac',
        '1',
        '-ar',
        String(sampleRate),
        '-f',
        's16le',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );

    let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let sumSq = 0;
    let count = 0;

    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      reject(new Error('Cancelled'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk: Buffer) => {
      const buf = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      const usableBytes = buf.length - (buf.length % 2);
      carry = buf.subarray(usableBytes);

      for (let offset = 0; offset < usableBytes; offset += 2) {
        const sample = buf.readInt16LE(offset) / 32768;
        sumSq += sample * sample;
        count += 1;
        if (count >= sampleRate) {
          const rms = Math.sqrt(sumSq / count);
          const db = Math.max(-80, Math.min(0, 20 * Math.log10(rms + 1e-6)));
          bucketDb.push(db);
          sumSq = 0;
          count = 0;
        }
      }
    });

    child.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (signal?.aborted) return;
      if (count > 200) {
        const rms = Math.sqrt(sumSq / count);
        bucketDb.push(Math.max(-80, Math.min(0, 20 * Math.log10(rms + 1e-6))));
      }
      if (code !== 0 && bucketDb.length === 0) {
        reject(new Error(`FFmpeg audio loudness scan failed (exit ${code}).`));
        return;
      }
      resolve();
    });
  });

  if (bucketDb.length === 0) return [];
  const totalSec = durationSeconds > 0 ? durationSeconds : bucketDb.length;

  // Compare each 1-second RMS energy against the surrounding 36s level (excluding +/-3s).
  const scoredBuckets: Array<{ sec: number; db: number; surge: number; rank: number }> = [];
  for (let t = 0; t < bucketDb.length; t++) {
    const db = bucketDb[t];
    if (db < -42) continue;
    const neighbors: number[] = [];
    const winStart = Math.max(0, t - 18);
    const winEnd = Math.min(bucketDb.length - 1, t + 18);
    for (let k = winStart; k <= winEnd; k++) {
      if (Math.abs(k - t) > 3) {
        neighbors.push(bucketDb[k]);
      }
    }
    const baseline = neighbors.length > 0 ? medianOf(neighbors) : -45;
    const surge = Math.max(0, db - baseline);
    if (surge < 2.2) continue;
    // Favor sudden jumps above surrounding level while giving mild weight to absolute peak energy.
    const rank = surge * 1.4 + Math.max(0, db + 40) * 0.25;
    scoredBuckets.push({ sec: t, db, surge, rank });
  }

  // If flat audio produced few surges, relax threshold to top loudest moments.
  if (scoredBuckets.length < 4) {
    for (let t = 0; t < bucketDb.length; t++) {
      const db = bucketDb[t];
      if (db < -48) continue;
      scoredBuckets.push({ sec: t, db, surge: 1.5, rank: Math.max(0, db + 50) });
    }
  }

  const chosen: LoudnessPeakCandidate[] = [];
  const minWindow = Math.max(4, minDurationSeconds);
  const maxWindow = Math.max(minWindow, maxDurationSeconds);
  if (totalSec < minWindow) return [];

  const overlapsExisting = (start: number, end: number) =>
    chosen.some((c) => start < c.endSeconds && end > c.startSeconds);

  const tryAdd = (b: { sec: number; db: number; surge: number; rank: number }) => {
    const targetSpan = Math.min(maxWindow, Math.max(13, minWindow));
    const lead = Math.round(targetSpan * 0.55 * 10) / 10;
    let start = Math.max(0, Math.round((b.sec - lead) * 10) / 10);
    let end = Math.min(totalSec, Math.round((start + targetSpan) * 10) / 10);
    if (end - start < targetSpan) {
      start = Math.max(0, Math.round((end - targetSpan) * 10) / 10);
    }
    const actualSpan = Math.round((end - start) * 100) / 100;
    if (actualSpan < minWindow || actualSpan > maxWindow || overlapsExisting(start, end)) return false;
    chosen.push({
      peakSeconds: b.sec,
      startSeconds: start,
      endSeconds: end,
      peakDb: Math.round(b.db * 10) / 10,
      surgeDb: Math.round(b.surge * 10) / 10,
      score: Math.round(Math.min(10, Math.max(1, 4 + b.surge * 0.45)) * 10) / 10,
    });
    return true;
  };

  // Pass 1: Spread coverage across slices of long videos so all 92 mins are represented.
  const sliceCount = Math.min(12, Math.max(1, Math.floor(totalSec / 120)));
  const sliceSpan = totalSec / sliceCount;
  for (let s = 0; s < sliceCount && chosen.length < maxCandidates; s++) {
    const sMin = s * sliceSpan;
    const sMax = (s + 1) * sliceSpan;
    const bestInSlice = scoredBuckets
      .filter((b) => b.sec >= sMin && b.sec < sMax)
      .sort((a, b) => b.rank - a.rank);
    for (const candidate of bestInSlice) {
      if (tryAdd(candidate)) break;
    }
  }

  // Pass 2: Fill remaining slots up to maxCandidates by strongest global peaks.
  const byRank = [...scoredBuckets].sort((a, b) => b.rank - a.rank);
  for (const candidate of byRank) {
    if (chosen.length >= maxCandidates) break;
    tryAdd(candidate);
  }

  return chosen.sort((a, b) => b.score - a.score);
}

export async function extractSampleFrames(
  ffmpegPath: string,
  inputPath: string,
  timestamps: number[],
  outDir: string,
  isHdr: boolean,
  widthPx = 432,
  signal?: AbortSignal
): Promise<string[]> {
  if (signal?.aborted) {
    throw new Error('Cancelled');
  }
  const resolved = path.resolve(inputPath);
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  const vfChain = isHdr
    ? `${HDR_TO_SDR_TONEMAP_FILTER},scale=${widthPx}:-2`
    : `scale=${widthPx}:-2,format=yuv420p`;

  const savedPaths: string[] = [];
  for (let i = 0; i < timestamps.length; i++) {
    if (signal?.aborted) {
      throw new Error('Cancelled');
    }
    const ts = Math.max(0, Math.round(timestamps[i] * 100) / 100);
    const outFile = path.join(outDir, `frame_${String(i + 1).padStart(2, '0')}.jpg`);
    await execFileAsync(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-ss',
        String(ts),
        '-i',
        resolved,
        '-frames:v',
        '1',
        '-vf',
        vfChain,
        '-q:v',
        '4',
        outFile,
      ],
      { maxBuffer: 10 * 1024 * 1024, signal }
    );
    if (fs.existsSync(outFile)) {
      savedPaths.push(outFile);
    }
  }
  return savedPaths;
}

export async function renderCroppedFramingPreview(params: {
  ffmpegPath: string;
  inputPath: string;
  hasLocalFile: boolean;
  startSeconds: number;
  endSeconds: number;
  cropFocus: CropFocus;
  cropFocusX?: number;
  isHdr: boolean;
  durationSeconds: number;
  captionStyle: CaptionStyle;
  captionsEnabled: boolean;
  transcriptText: string;
  layoutMode?: 'single' | 'split-screen';
}): Promise<FramingPreviewResult> {
  const xNorm = resolveCropFocusX(params.cropFocus, params.cropFocusX);
  const start = Math.max(0, params.startSeconds);
  const end = Math.max(start + 1, params.endSeconds);
  const span = Math.max(1, end - start);
  const samplePoints: Array<{ label: string; ratio: number }> = [
    { label: 'Start (15%)', ratio: 0.15 },
    { label: 'Middle (50%)', ratio: 0.5 },
    { label: 'End (85%)', ratio: 0.85 },
  ];
  const timestamps = samplePoints.map((pt) =>
    Math.round(
      Math.max(0.05, Math.min(Math.max(0.1, params.durationSeconds - 0.1), start + span * pt.ratio)) *
        10
    ) / 10
  );

  const sampleWords = params.transcriptText
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const sampleCaption =
    params.captionsEnabled && sampleWords.length > 0
      ? sampleWords.slice(0, 6).join(' ')
      : '';

  const warnings: string[] = [];
  if (
    (xNorm <= 0.05 || xNorm >= 0.95) &&
    (params.layoutMode === 'split-screen' ||
      (params.captionsEnabled && params.captionStyle === 'center-highlight' && sampleWords.length > 0))
  ) {
    warnings.push(
      `Extreme crop position (${xNorm.toFixed(2)}) combined with split-screen/center overlay may clip subjects.`
    );
  }
  if (params.captionsEnabled && params.captionStyle !== 'center-highlight' && sampleWords.length > 0) {
    warnings.push(
      'Captions render in the bottom 15–20% safe zone (1080x1920). Ensure key visuals sit above the subtitle band.'
    );
  }
  if (params.layoutMode === 'split-screen') {
    warnings.push(
      'Split-screen stacks 960px top crop over center 960px bottom crop — toggle off unless using facecam + gameplay.'
    );
  }

  if (!params.hasLocalFile) {
    const frames: FramingPreviewFrame[] = samplePoints.map((pt, idx) => ({
      label: pt.label,
      timestampSeconds: timestamps[idx],
      imageDataUrl: null,
      sampleCaption,
    }));
    return {
      cropFocusX: xNorm,
      cropFocus: params.cropFocus,
      frames,
      warnings,
      notes: 'Preview sandbox active: crop focus and safe-zone overlay simulated without local FFmpeg frames.',
    };
  }

  const resolved = path.resolve(params.inputPath);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whop-clipper-frameprev-'));
  try {
    const hdrPrefix = params.isHdr ? `${HDR_TO_SDR_TONEMAP_FILTER},` : '';
    const cropChain =
      params.layoutMode === 'split-screen'
        ? `split=2[vtop][vbot];[vtop]scale=1080:960:force_original_aspect_ratio=increase,${getCropFilter(params.cropFocus, 960, xNorm)}[top];[vbot]scale=1080:960:force_original_aspect_ratio=increase,crop=1080:960:(iw-1080)/2:(ih-960)/2[bot];[top][bot]vstack=inputs=2,scale=270:480,format=yuv420p`
        : `scale=1080:1920:force_original_aspect_ratio=increase,${getCropFilter(params.cropFocus, 1920, xNorm)},scale=270:480,format=yuv420p`;

    const frames: FramingPreviewFrame[] = [];
    for (let i = 0; i < timestamps.length; i++) {
      const ts = timestamps[i];
      const outFile = path.join(tempDir, `preview_${i}.jpg`);
      const filterExpr =
        params.layoutMode === 'split-screen'
          ? `${hdrPrefix}${cropChain}`
          : `${hdrPrefix}${cropChain}`;
      const args = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-ss',
        String(ts),
        '-i',
        resolved,
        '-frames:v',
        '1',
        ...(params.layoutMode === 'split-screen'
          ? ['-filter_complex', `[0:v]${filterExpr}[vout]`, '-map', '[vout]']
          : ['-vf', filterExpr]),
        '-q:v',
        '4',
        outFile,
      ];
      await execFileAsync(params.ffmpegPath, args, { maxBuffer: 10 * 1024 * 1024 });
      const b64 = fs.existsSync(outFile) ? fs.readFileSync(outFile).toString('base64') : '';
      frames.push({
        label: samplePoints[i].label,
        timestampSeconds: ts,
        imageDataUrl: b64 ? `data:image/jpeg;base64,${b64}` : null,
        sampleCaption,
      });
    }

    return {
      cropFocusX: xNorm,
      cropFocus: params.cropFocus,
      frames,
      warnings,
      notes: `Rendered 3 cropped 9:16 preview frames at crop X=${xNorm.toFixed(2)}.`,
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
    } catch {
      // ignore cleanup error
    }
  }
}

export async function previewSilenceTrim(params: {
  ffmpegPath: string;
  inputPath: string;
  hasLocalFile: boolean;
  startSeconds: number;
  endSeconds: number;
  transcriptText: string;
  mediaInfo?: ExportMediaInspection;
}): Promise<SilenceTrimPreviewResult> {
  const duration = Math.max(1, params.endSeconds - params.startSeconds);
  const wordCount = params.transcriptText.trim().split(/\s+/).filter(Boolean).length;

  if (!params.hasLocalFile || !params.mediaInfo?.audioStreamSpecifier) {
    const wpm = duration > 0 ? Math.round((wordCount / duration) * 60) : 0;
    return {
      removals: [],
      totalRemovedSeconds: 0,
      originalDurationSeconds: Math.round(duration * 10) / 10,
      trimmedDurationSeconds: Math.round(duration * 10) / 10,
      percentRemoved: 0,
      estimatedWpmAfter: wpm,
      shouldWarn: !params.mediaInfo?.audioStreamSpecifier && params.hasLocalFile,
      warningReasons:
        !params.mediaInfo?.audioStreamSpecifier && params.hasLocalFile
          ? ['No decodable audio stream found; silence trimming cannot detect pauses.']
          : [],
      notes: params.hasLocalFile
        ? 'No decodable audio track found.'
        : 'Preview sandbox active: silence-trim removal preview runs on local video files.',
    };
  }

  const { stderr } = await execFileAsync(
    params.ffmpegPath,
    [
      '-hide_banner',
      '-nostats',
      '-ss',
      String(params.startSeconds),
      '-to',
      String(params.endSeconds),
      '-i',
      path.resolve(params.inputPath),
      '-map',
      params.mediaInfo.audioStreamSpecifier,
      '-vn',
      '-af',
      'silencedetect=noise=-38dB:d=0.7',
      '-f',
      'null',
      '-',
    ],
    { maxBuffer: 20 * 1024 * 1024 }
  );

  const fps = [24, 25, 30, 50, 60].reduce((best, rate) =>
    Math.abs(rate - (params.mediaInfo?.fps || 30)) < Math.abs(best - (params.mediaInfo?.fps || 30)) ? rate : best
  );
  const keeps = parseKeepRanges(stderr, duration, fps, 0.15, 0.4);
  const removals: SilenceTrimRemoval[] = [];
  for (let i = 1; i < keeps.length; i++) {
    const cutStart = keeps[i - 1].end;
    const cutEnd = keeps[i].start;
    const saved = Math.round((cutEnd - cutStart) * 100) / 100;
    if (saved >= 0.4) {
      removals.push({
        startSeconds: Math.round((params.startSeconds + cutStart) * 100) / 100,
        endSeconds: Math.round((params.startSeconds + cutEnd) * 100) / 100,
        savedSeconds: saved,
      });
    }
  }
  if (keeps.length > 0 && keeps[0].start >= 0.4) {
    removals.unshift({
      startSeconds: Math.round(params.startSeconds * 100) / 100,
      endSeconds: Math.round((params.startSeconds + keeps[0].start) * 100) / 100,
      savedSeconds: Math.round(keeps[0].start * 100) / 100,
    });
  }
  if (keeps.length > 0 && duration - keeps[keeps.length - 1].end >= 0.4) {
    const tailStart = keeps[keeps.length - 1].end;
    removals.push({
      startSeconds: Math.round((params.startSeconds + tailStart) * 100) / 100,
      endSeconds: Math.round(params.endSeconds * 100) / 100,
      savedSeconds: Math.round((duration - tailStart) * 100) / 100,
    });
  }

  const trimmedDuration = Math.max(
    1,
    Math.round(keeps.reduce((acc, k) => acc + (k.end - k.start), 0) * 100) / 100
  );
  const totalRemoved = Math.max(0, Math.round((duration - trimmedDuration) * 100) / 100);
  const percentRemoved = Math.round((totalRemoved / duration) * 1000) / 10;
  const estimatedWpmAfter = wordCount > 0 ? Math.round((wordCount / trimmedDuration) * 60) : 0;

  const warningReasons: string[] = [];
  if (percentRemoved > 25) {
    warningReasons.push(
      `Removes ${percentRemoved}% of clip runtime (>25%) — may erase dramatic pacing or comedic beats.`
    );
  }
  if (estimatedWpmAfter > 190) {
    warningReasons.push(
      `Resulting pace is ${estimatedWpmAfter} WPM (>190 WPM) — viewers may struggle to keep up.`
    );
  }

  return {
    removals,
    totalRemovedSeconds: totalRemoved,
    originalDurationSeconds: Math.round(duration * 10) / 10,
    trimmedDurationSeconds: trimmedDuration,
    percentRemoved,
    estimatedWpmAfter,
    shouldWarn: warningReasons.length > 0,
    warningReasons,
    notes:
      removals.length > 0
        ? `Found ${removals.length} pause${removals.length === 1 ? '' : 's'} >0.7s (total ${totalRemoved}s saved, ~0.3s beat preserved).`
        : 'No pauses longer than 0.7s saving >= 0.4s were detected.',
  };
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

function getAppVersion(): string {
  const candidates = [
    path.resolve(process.cwd(), 'package.json'),
  ];
  for (const pkgPath of candidates) {
    try {
      if (fs.existsSync(pkgPath)) {
        const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
        if (typeof parsed.version === 'string' && parsed.version.trim()) {
          return parsed.version.trim();
        }
      }
    } catch {
      // ignore
    }
  }
  return '1.0.0';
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
        durationSeconds: null,
        width: null,
        height: null,
        fps: null,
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
      streams?: Array<{
        codec_type?: string;
        width?: number;
        height?: number;
        r_frame_rate?: string;
        avg_frame_rate?: string;
      }>;
    };
    const videoStream = parsed.streams?.find((s) => s.codec_type === 'video');
    const rawDuration = Number(parsed.format?.duration ?? NaN);
    const rawWidth = Number(videoStream?.width ?? NaN);
    const rawHeight = Number(videoStream?.height ?? NaN);

    return {
      adapter: 'local',
      available: true,
      fileName: path.basename(resolved),
      durationSeconds: Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration) : null,
      width: Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : null,
      height: Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : null,
      fps: parseFfprobeFps(videoStream?.r_frame_rate) ?? parseFfprobeFps(videoStream?.avg_frame_rate),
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
    const tempSuffix = `${process.pid}_${crypto.randomUUID().slice(0, 8)}`;
    const tempOutputPath = resolveInsideDir(settings.outputDir, `${baseName}.tmp_${tempSuffix}.mp4`);
    const defaultSrtPath = resolveInsideDir(settings.outputDir, `${baseName}.srt`);
    const manifestPath = resolveInsideDir(settings.outputDir, `${baseName}.export.json`);
    const tempManifestPath = resolveInsideDir(
      settings.outputDir,
      `${baseName}.export.${tempSuffix}.json.tmp`
    );

    const tempFilesToCleanup: string[] = [tempOutputPath, tempManifestPath];

    try {
      let duration = Math.max(1, options.endSeconds - options.startSeconds);
      const adapterWarnings: string[] = [];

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
      } else if (options.trimSilence) {
        adapterWarnings.push(
          mediaInfo.audioStreamSpecifier
            ? 'Silence trimming requested, but no removable pauses >= 0.4s were applied.'
            : 'Silence trimming requested, but no decodable audio stream was found.'
        );
      }

      const preKmDuration = duration;
      const slowMoRate: 1 | 0.75 | 0.5 =
        options.keyMomentSlowMo === 0.75 || options.keyMomentSlowMo === 0.5
          ? options.keyMomentSlowMo
          : 1;

      let activeKmStart = 0;
      let activeKmEnd = 0;
      if (
        options.keyMomentStart !== null &&
        options.keyMomentStart !== undefined &&
        options.keyMomentEnd !== null &&
        options.keyMomentEnd !== undefined &&
        Number.isFinite(options.keyMomentStart) &&
        Number.isFinite(options.keyMomentEnd)
      ) {
        const rawStart = Math.max(
          options.startSeconds,
          Math.min(options.endSeconds, options.keyMomentStart)
        );
        const rawEnd = Math.max(
          rawStart,
          Math.min(options.endSeconds, rawStart + 3.0, options.keyMomentEnd)
        );
        const relStart = rawStart - options.startSeconds;
        const relEnd = rawEnd - options.startSeconds;
        if (trim) {
          activeKmStart = mapTimeThroughKeepRanges(relStart, trim.keeps);
          activeKmEnd = Math.min(
            activeKmStart + 3.0,
            preKmDuration,
            mapTimeThroughKeepRanges(relEnd, trim.keeps)
          );
        } else {
          activeKmStart = Math.max(0, Math.min(preKmDuration, relStart));
          activeKmEnd = Math.max(
            activeKmStart,
            Math.min(preKmDuration, activeKmStart + 3.0, relEnd)
          );
        }
      }

      const kmSpan = activeKmEnd - activeKmStart;
      const kmZoomActive = Boolean(options.keyMomentZoom) && kmSpan >= 0.25;
      const kmSlowActive = slowMoRate < 1 && kmSpan >= 0.25;
      const kmActive = kmZoomActive || kmSlowActive;

      if (kmSlowActive) {
        words = remapWordsForKeyMoment(words, activeKmStart, activeKmEnd, slowMoRate);
        duration = preKmDuration + kmSpan * (1 / slowMoRate - 1);
      }
      const plannedDurationSeconds = Math.round(duration * 100) / 100;

      const postFilters: string[] = [];

      // 1. Optional Dynamic Zoom (respects zoomCenterX/Y and guarantees t starts at 0)
      postFilters.push(
        ...getZoomFilters(
          options.zoomMode,
          duration,
          options.zoomCenterX,
          options.zoomCenterY,
          !trim && !kmActive
        )
      );

      // 2. Optional On-Screen Hook Banner (first 4.5s) & Required Campaign Text (whole clip)
      const fontInfo = resolveBundledFontsDir();
      const wrappedHook = wrapHookTextForBanner(options.hookText || '');
      const wrappedRequiredText = wrapRequiredOverlayText(options.requiredOverlayText || '');
      const hasDrawtextOverlay = Boolean(wrappedHook || wrappedRequiredText);
      const drawtextFont = hasDrawtextOverlay ? resolveDrawtextFont(fontInfo) : null;
      const escapedFontPath = drawtextFont ? escapeFfmpegFilterPath(drawtextFont.fontFile) : '';

      const requiredTextLineCount = wrappedRequiredText ? wrappedRequiredText.split('\n').length : 0;
      const hookBannerY = requiredTextLineCount > 0 ? 170 + requiredTextLineCount * 54 + 48 : 165;

      if (wrappedRequiredText) {
        const reqTextPath = resolveInsideDir(
          settings.outputDir,
          `${baseName}.${tempSuffix}.reqtext.txt`
        );
        tempFilesToCleanup.push(reqTextPath);
        fs.writeFileSync(reqTextPath, wrappedRequiredText, 'utf8');
        const escapedReqPath = escapeFfmpegFilterPath(reqTextPath);
        postFilters.push(
          `drawtext=fontfile='${escapedFontPath}':textfile='${escapedReqPath}':expansion=none:fontcolor=white@0.96:fontsize=44:line_spacing=8:box=1:boxcolor=black@0.72:boxborderw=14:x=(w-text_w)/2:y=170`
        );
      }

      if (wrappedHook) {
        const hookTextPath = resolveInsideDir(
          settings.outputDir,
          `${baseName}.${tempSuffix}.hook.txt`
        );
        tempFilesToCleanup.push(hookTextPath);
        fs.writeFileSync(hookTextPath, wrappedHook, 'utf8');
        const escapedHookPath = escapeFfmpegFilterPath(hookTextPath);
        postFilters.push(
          `drawtext=fontfile='${escapedFontPath}':textfile='${escapedHookPath}':expansion=none:fontcolor=white:fontsize=54:line_spacing=10:box=1:boxcolor=black@0.82:boxborderw=24:x=(w-text_w)/2:y=${hookBannerY}:enable='between(t,0,4.5)'`
        );
      }

      if (options._testHooks?.failBeforeFfmpeg === 'after_hook') {
        throw new Error('Injected pre-FFmpeg failure after hook text file.');
      }

      // 3. Optional Burned-In Captions (1080x1920 ASS across all styles) + atomic .srt sidecar
      let hasSubtitles = false;
      let tempSrtPath: string | undefined;
      let finalSrtPath: string | undefined;
      let savedSrtPath: string | undefined;
      let usedFallbackFont = Boolean(hasDrawtextOverlay && drawtextFont && !drawtextFont.usingBundledFont);

      if (words.length > 0) {
        const srtSidecarContent = buildSrt(words);
        if (srtSidecarContent) {
          tempSrtPath = resolveInsideDir(settings.outputDir, `${baseName}.${tempSuffix}.srt.tmp`);
          finalSrtPath = defaultSrtPath;
          tempFilesToCleanup.push(tempSrtPath);
          fs.writeFileSync(tempSrtPath, srtSidecarContent, 'utf8');
        }
      }

      if (options._testHooks?.failBeforeFfmpeg === 'after_srt') {
        throw new Error('Injected pre-FFmpeg failure after SRT write.');
      }

      if (options.captionsEnabled && options.transcriptText.trim().length > 0) {
        const assContent = buildStyledAss(words, options.captionStyle, {
          fontName: fontInfo.fontFamily,
          boldFlag: fontInfo.usingBundledFont ? 0 : -1,
        });
        if (assContent) {
          const tempAssPath = resolveInsideDir(settings.outputDir, `${baseName}.${tempSuffix}.ass`);
          tempFilesToCleanup.push(tempAssPath);
          fs.writeFileSync(tempAssPath, assContent, 'utf8');
          const assFilter = fontInfo.dir
            ? `ass='${escapeFfmpegFilterPath(tempAssPath)}':fontsdir='${escapeFfmpegFilterPath(fontInfo.dir)}'`
            : `ass='${escapeFfmpegFilterPath(tempAssPath)}'`;
          postFilters.push(assFilter);
          hasSubtitles = true;
          if (!fontInfo.usingBundledFont) {
            usedFallbackFont = true;
          }
        }
      }

      if (options._testHooks?.failBeforeFfmpeg === 'after_ass') {
        throw new Error('Injected pre-FFmpeg failure after ASS subtitle write.');
      }

      const hasBurnedText = hasSubtitles || hasDrawtextOverlay;
      if (usedFallbackFont && hasBurnedText) {
        adapterWarnings.push(
          'Bundled Poppins ExtraBold font unavailable; rendered burned text/captions with Arial Bold fallback.'
        );
      }

      // 4. Optional Campaign Logo / Watermark Image Overlay
      const validOverlay = resolveValidOverlayImage(options.overlayAssetPath);
      if (Boolean(options.overlayAssetPath?.trim()) && !validOverlay) {
        adapterWarnings.push(
          'Configured logo/watermark overlay asset was missing or unsupported and was skipped.'
        );
      }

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
      const resolvedCropX = resolveCropFocusX(options.cropFocus, options.cropFocusX);
      const resolvedCropLabel: CropFocus =
        resolvedCropX < 0.33 ? 'left' : resolvedCropX > 0.67 ? 'right' : 'center';

      if (trim && mediaInfo.audioStreamSpecifier) {
        const keep = selectExpression(trim.keeps, trim.fps);
        graphParts.push(
          `[0:v]fps=${trim.fps},select='${keep}',setpts=N/${trim.fps}/TB[vtrim]`,
          // One audio block per video frame, so both streams drop exactly the same spans.
          `[${mediaInfo.audioStreamSpecifier}]aresample=48000,asetnsamples=n=${48000 / trim.fps}:p=0,aselect='${keep}',asetpts=N/SR/TB[aout]`
        );
        videoIn = '[vtrim]';
      }

      let mappedAudioSpec: string | null =
        trim && mediaInfo.audioStreamSpecifier ? '[aout]' : mediaInfo.audioStreamSpecifier;
      let kmOutFps: number | null = null;

      if (!kmActive) {
        if (isSplitScreen) {
          graphParts.push(
            `${videoIn}${hdrPrefix}split=2[vtop][vbot]`,
            `[vtop]scale=1080:960:force_original_aspect_ratio=increase,${getCropFilter(resolvedCropLabel, 960, resolvedCropX)}[top]`,
            `[vbot]scale=1080:960:force_original_aspect_ratio=increase,crop=1080:960:(iw-1080)/2:(ih-960)/2[bot]`,
            `[top][bot]vstack=inputs=2${postChain}[vbase]`
          );
        } else {
          graphParts.push(
            `${videoIn}${hdrPrefix}scale=1080:1920:force_original_aspect_ratio=increase,${getCropFilter(resolvedCropLabel, 1920, resolvedCropX)}${postChain}[vbase]`
          );
        }
      } else {
        const ptsReset = trim ? '' : ',setpts=PTS-STARTPTS';
        if (isSplitScreen) {
          graphParts.push(
            `${videoIn}${hdrPrefix}split=2[vtop][vbot]`,
            `[vtop]scale=1080:960:force_original_aspect_ratio=increase,${getCropFilter(resolvedCropLabel, 960, resolvedCropX)}[top]`,
            `[vbot]scale=1080:960:force_original_aspect_ratio=increase,crop=1080:960:(iw-1080)/2:(ih-960)/2[bot]`,
            `[top][bot]vstack=inputs=2,setsar=1${ptsReset}[vprekm]`
          );
        } else {
          graphParts.push(
            `${videoIn}${hdrPrefix}scale=1080:1920:force_original_aspect_ratio=increase,${getCropFilter(resolvedCropLabel, 1920, resolvedCropX)},setsar=1${ptsReset}[vprekm]`
          );
        }

        const hasPre = activeKmStart >= 0.08;
        const hasPost = preKmDuration - activeKmEnd >= 0.08;
        const zx = Math.max(
          0.05,
          Math.min(0.95, Number.isFinite(options.zoomCenterX) ? Number(options.zoomCenterX) : 0.5)
        );
        const zy = Math.max(
          0.05,
          Math.min(0.95, Number.isFinite(options.zoomCenterY) ? Number(options.zoomCenterY) : 0.5)
        );

        const vSplitInputs: string[] = [];
        const vConcatInputs: string[] = [];
        if (hasPre) {
          vSplitInputs.push('[vkm_s0]');
          vConcatInputs.push('[vkm_p0]');
        }
        vSplitInputs.push('[vkm_s1]');
        vConcatInputs.push('[vkm_p1]');
        if (hasPost) {
          vSplitInputs.push('[vkm_s2]');
          vConcatInputs.push('[vkm_p2]');
        }

        if (vSplitInputs.length > 1) {
          graphParts.push(`[vprekm]split=${vSplitInputs.length}${vSplitInputs.join('')}`);
        } else {
          graphParts.push(`[vprekm]null[vkm_s1]`);
        }

        if (hasPre) {
          graphParts.push(
            `[vkm_s0]trim=start=0:end=${activeKmStart.toFixed(3)},setpts=PTS-STARTPTS[vkm_p0]`
          );
        }

        const midMods: string[] = [
          `trim=start=${activeKmStart.toFixed(3)}:end=${activeKmEnd.toFixed(3)}`,
          'setpts=PTS-STARTPTS',
        ];
        if (kmZoomActive) {
          midMods.push(
            `scale=w='trunc(1080*(1+0.30*0.5*(1-cos(2*PI*min(1,t/${kmSpan.toFixed(3)}))))/2)*2':h='trunc(1920*(1+0.30*0.5*(1-cos(2*PI*min(1,t/${kmSpan.toFixed(3)}))))/2)*2':eval=frame`,
            `crop=1080:1920:'(iw-1080)*${zx.toFixed(3)}':'(ih-1920)*${zy.toFixed(3)}'`,
            'setsar=1'
          );
        }
        if (kmSlowActive) {
          midMods.push(`setpts=PTS/${slowMoRate}`);
        }
        graphParts.push(`[vkm_s1]${midMods.join(',')}[vkm_p1]`);

        if (hasPost) {
          graphParts.push(`[vkm_s2]trim=start=${activeKmEnd.toFixed(3)},setpts=PTS-STARTPTS[vkm_p2]`);
        }

        if (mediaInfo.fps && Number.isFinite(mediaInfo.fps) && mediaInfo.fps > 0) {
          kmOutFps = Math.max(24, Math.min(60, Math.round(mediaInfo.fps)));
        }
        if (vConcatInputs.length > 1) {
          graphParts.push(
            `${vConcatInputs.join('')}concat=n=${vConcatInputs.length}:v=1:a=0${postChain}[vbase]`
          );
        } else {
          graphParts.push(`[vkm_p1]null${postChain}[vbase]`);
        }

        if (kmSlowActive && mediaInfo.audioStreamSpecifier) {
          const audioOrigin = trim ? '[aout]' : `[${mediaInfo.audioStreamSpecifier}]`;
          const audioPreReset = trim ? '' : 'asetpts=PTS-STARTPTS,';
          const aSplitInputs: string[] = [];
          const aConcatInputs: string[] = [];
          if (hasPre) {
            aSplitInputs.push('[akm_s0]');
            aConcatInputs.push('[akm_p0]');
          }
          aSplitInputs.push('[akm_s1]');
          aConcatInputs.push('[akm_p1]');
          if (hasPost) {
            aSplitInputs.push('[akm_s2]');
            aConcatInputs.push('[akm_p2]');
          }

          if (aSplitInputs.length > 1) {
            graphParts.push(
              `${audioOrigin}${audioPreReset}asplit=${aSplitInputs.length}${aSplitInputs.join('')}`
            );
          } else {
            graphParts.push(`${audioOrigin}${audioPreReset}anull[akm_s1]`);
          }

          if (hasPre) {
            graphParts.push(
              `[akm_s0]atrim=start=0:end=${activeKmStart.toFixed(3)},asetpts=PTS-STARTPTS[akm_p0]`
            );
          }
          graphParts.push(
            `[akm_s1]atrim=start=${activeKmStart.toFixed(3)}:end=${activeKmEnd.toFixed(3)},asetpts=PTS-STARTPTS,atempo=${slowMoRate}[akm_p1]`
          );
          if (hasPost) {
            graphParts.push(
              `[akm_s2]atrim=start=${activeKmEnd.toFixed(3)},asetpts=PTS-STARTPTS[akm_p2]`
            );
          }

          if (aConcatInputs.length > 1) {
            graphParts.push(`${aConcatInputs.join('')}concat=n=${aConcatInputs.length}:v=0:a=1[akmout]`);
            mappedAudioSpec = '[akmout]';
          } else {
            mappedAudioSpec = '[akm_p1]';
          }
        }
      }

      if (validOverlay) {
        graphParts.push(`[1:v]scale=160:-1[logo]`, `[vbase][logo]overlay=x=W-w-44:y=60[vout]`);
      }

      // Detect silent/near-silent audio (< -60 LUFS or -inf) before applying loudnorm, because loudnorm on
      // digital silence can emit NaN/+-Inf samples into AAC in newer FFmpeg builds. Also route through signed
      // 32-bit integer PCM before float/AAC as defense-in-depth so non-finite samples can never reach the encoder.
      const loudnessEnabled = options.loudnessNormalize !== false;
      let skipLoudnormDueToSilence = false;
      if (mappedAudioSpec && loudnessEnabled && mediaInfo.audioStreamSpecifier) {
        const audioProbe = await probeClipAudioLoudness(
          settings.ffmpegPath,
          resolvedInput,
          options.startSeconds,
          options.endSeconds,
          mediaInfo.audioStreamSpecifier
        );
        if (audioProbe.isSilent) {
          skipLoudnormDueToSilence = true;
          adapterWarnings.push('Audio is silent or near-silent; loudness normalization skipped.');
        }
      }

      if (mappedAudioSpec) {
        const audioPadIn = mappedAudioSpec.startsWith('[') ? mappedAudioSpec : `[${mappedAudioSpec}]`;
        if (loudnessEnabled && !skipLoudnormDueToSilence) {
          graphParts.push(
            `${audioPadIn}aresample=48000:async=1,asetnsamples=n=1024:p=0,asetpts=N/SR/TB,loudnorm=I=-14:TP=-1.5:LRA=11,aformat=sample_fmts=s32:sample_rates=48000:channel_layouts=stereo,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[anorm]`
          );
        } else {
          graphParts.push(
            `${audioPadIn}aformat=sample_fmts=s32:sample_rates=48000:channel_layouts=stereo,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[anorm]`
          );
        }
        mappedAudioSpec = '[anorm]';
      }

      args.push('-filter_complex', graphParts.join(';'), '-map', validOverlay ? '[vout]' : '[vbase]');

      if (mappedAudioSpec) {
        args.push('-map', mappedAudioSpec);
      }

      if (kmOutFps !== null) {
        args.push('-r', String(kmOutFps));
      }
      args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'fast', '-crf', '20');
      if (mappedAudioSpec) {
        args.push('-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2');
      }
      args.push('-movflags', '+faststart', tempOutputPath);

      await execFileAsync(settings.ffmpegPath, args, { maxBuffer: 20 * 1024 * 1024 });

      // Item 8: Probe staged MP4 BEFORE committing; never copy plannedDurationSeconds if probe fails
      const probedOutput = options._testHooks?.forceOutputProbeFailure
        ? null
        : await this.inspectMediaForExport(settings.ffmpegPath, tempOutputPath).catch(() => null);

      const exportedDurationSeconds =
        probedOutput?.exactDurationSeconds && probedOutput.exactDurationSeconds > 0
          ? Math.round(probedOutput.exactDurationSeconds * 100) / 100
          : null;
      if (exportedDurationSeconds === null) {
        adapterWarnings.push(
          'Could not probe exported MP4 duration with ffprobe; exportedDurationSeconds recorded as null.'
        );
      }

      // Item 10: Keep fps nullable if neither output nor input probe yielded a valid frame rate
      const rawOutputFps =
        probedOutput?.fps && Number.isFinite(probedOutput.fps) && probedOutput.fps > 0
          ? probedOutput.fps
          : mediaInfo.fps && Number.isFinite(mediaInfo.fps) && mediaInfo.fps > 0
            ? mediaInfo.fps
            : null;
      const outputFps = rawOutputFps !== null ? Math.round(rawOutputFps * 100) / 100 : null;

      // Item 9: Verify loudness on the staged MP4 before marking applied=true
      let loudnessApplied = false;
      if (!mappedAudioSpec) {
        adapterWarnings.push(
          'No decodable audio stream found; exported video-only clip without audio or loudness normalization.'
        );
      } else if (!loudnessEnabled) {
        adapterWarnings.push(
          'Loudness normalization not applied (disabled for this clip; exported audio at source gain).'
        );
      } else if (skipLoudnormDueToSilence) {
        loudnessApplied = false;
      } else {
        const measured = await measureAudioLoudness(settings.ffmpegPath, tempOutputPath);
        loudnessApplied = measured.inRange;
        if (!loudnessApplied) {
          adapterWarnings.push('Loudness normalization could not be applied to audio stream.');
        }
      }

      // Item 17: Only warn on genuine framing risk (extreme crop + conflicting overlay/layout), never on normal left/right Clean Edit
      if (
        (resolvedCropX <= 0.05 || resolvedCropX >= 0.95) &&
        (Boolean(validOverlay) || Boolean(wrappedRequiredText) || Boolean(wrappedHook) || isSplitScreen)
      ) {
        adapterWarnings.push(
          `Extreme crop (${resolvedCropX.toFixed(2)}) with active overlays/split-screen may push framing close to the edge.`
        );
      }

      const exportWarnings = Array.from(
        new Set(adapterWarnings.map((w) => w.trim()).filter(Boolean))
      );

      const firstSpeechOffsetSeconds =
        words.length > 0 ? Math.round(Math.max(0, words[0].start) * 100) / 100 : null;

      const manifest: ExportManifest = {
        sourceFileName: path.basename(resolvedInput),
        sourceStartSeconds: options.startSeconds,
        sourceEndSeconds: options.endSeconds,
        plannedDurationSeconds,
        exportedDurationSeconds,
        cropFocus: resolvedCropLabel,
        cropFocusX: resolvedCropX,
        layoutMode: options.layoutMode || 'single',
        captionStyle: options.captionStyle,
        captionsEnabled: Boolean(options.captionsEnabled),
        captionFont: hasBurnedText ? (usedFallbackFont ? 'Arial Bold' : fontInfo.fontFamily) : undefined,
        usedFallbackFont: hasBurnedText ? usedFallbackFont : false,
        firstSpeechOffsetSeconds,
        advancedEdits: {
          trimSilence: Boolean(trim),
          zoomMode: options.zoomMode || 'none',
          keyMomentZoom: kmZoomActive,
          keyMomentSlowMo: kmSlowActive ? slowMoRate : 1,
          keyMomentStart: kmActive ? Math.round(activeKmStart * 100) / 100 : null,
          keyMomentEnd: kmActive ? Math.round(activeKmEnd * 100) / 100 : null,
          hookText: wrappedHook,
          splitScreen: isSplitScreen,
          logoOverlay: Boolean(validOverlay),
          requiredOverlayText: wrappedRequiredText,
        },
        loudnessNormalization: {
          enabled: loudnessEnabled,
          applied: loudnessApplied,
          targetLufs: -14,
          targetTruePeakDbTp: -1.5,
          lra: 11,
        },
        encoder: {
          videoCodec: 'libx264',
          crf: 20,
          preset: 'fast',
          pixFmt: 'yuv420p',
          audioCodec: mappedAudioSpec ? 'aac' : null,
          audioBitrate: mappedAudioSpec ? '160k' : null,
          sampleRate: mappedAudioSpec ? 48000 : null,
          channels: mappedAudioSpec ? 2 : null,
        },
        resolution: '1080x1920',
        fps: outputFps,
        exportWarnings,
        finalCheckWarnings: [],
        appVersion: getAppVersion(),
        exportedAt: new Date().toISOString(),
        sidecars: {
          mp4Path: outputPath,
          srtPath: tempSrtPath && finalSrtPath ? finalSrtPath : null,
          manifestPath,
        },
      };

      fs.writeFileSync(tempManifestPath, JSON.stringify(manifest, null, 2), 'utf8');

      // Item 3 & Item 16: Commit MP4 + optional .srt (or backup/remove stale .srt) + .export.json as an atomic set
      const destTargets: Array<{ stage: 'mp4' | 'srt' | 'manifest'; temp: string | null; dest: string }> = [
        { stage: 'mp4', temp: tempOutputPath, dest: outputPath },
      ];
      if (tempSrtPath && finalSrtPath && fs.existsSync(tempSrtPath)) {
        destTargets.push({ stage: 'srt', temp: tempSrtPath, dest: finalSrtPath });
      } else if (fs.existsSync(defaultSrtPath)) {
        // Stale SRT from a prior export must not remain beside a new export that has no SRT
        destTargets.push({ stage: 'srt', temp: null, dest: defaultSrtPath });
      }
      destTargets.push({ stage: 'manifest', temp: tempManifestPath, dest: manifestPath });

      // Pre-flight check: ensure no destination path is a directory before mutating any existing artifact
      for (const op of destTargets) {
        if (fs.existsSync(op.dest) && fs.statSync(op.dest).isDirectory()) {
          throw new Error(`Destination path is a directory: ${op.dest}`);
        }
      }

      const backups: Array<{ stage: 'mp4' | 'srt' | 'manifest'; origDest: string; backupPath: string }> = [];
      const newlyCommittedDests: string[] = [];

      const formatRenameError = (err: unknown): Error => {
        const code =
          err && typeof err === 'object' && 'code' in err ? String((err as { code?: string }).code || '') : '';
        if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
          return new Error(`Close the preview/player using this file and export again (${code}).`);
        }
        return err instanceof Error ? err : new Error('Atomic export commit failed.');
      };

      try {
        // Phase A: Move existing destination files to .bak_<suffix> backups
        for (const op of destTargets) {
          if (fs.existsSync(op.dest)) {
            const backupPath = `${op.dest}.bak_${tempSuffix}`;
            if (options._testHooks?.failRenameStage === op.stage && !op.temp) {
              const fakeErr = Object.assign(new Error(`Simulated ${op.stage} lock`), {
                code: options._testHooks.renameErrorCode || 'EXDEV',
              });
              throw fakeErr;
            }
            fs.renameSync(op.dest, backupPath);
            backups.push({ stage: op.stage, origDest: op.dest, backupPath });
          }
        }

        // Phase B: Move staged temp files into final destinations
        for (const op of destTargets) {
          if (!op.temp) continue;
          if (options._testHooks?.failRenameStage === op.stage) {
            const fakeErr = Object.assign(new Error(`Simulated ${op.stage} rename failure`), {
              code: options._testHooks.renameErrorCode || 'EXDEV',
            });
            throw fakeErr;
          }
          fs.renameSync(op.temp, op.dest);
          newlyCommittedDests.push(op.dest);
        }

        if (tempSrtPath && finalSrtPath && fs.existsSync(finalSrtPath)) {
          savedSrtPath = finalSrtPath;
        }

        // Only delete .bak_* backups AFTER every Phase B file committed cleanly.
        for (const bak of backups) {
          try {
            if (fs.existsSync(bak.backupPath)) {
              fs.unlinkSync(bak.backupPath);
            }
          } catch {
            // ignore post-commit backup cleanup failure
          }
        }
      } catch (commitErr) {
        // Rollback Phase B: remove partial newly renamed destinations
        for (const dest of [...newlyCommittedDests].reverse()) {
          try {
            if (fs.existsSync(dest)) fs.unlinkSync(dest);
          } catch {
            // ignore rollback unlink error
          }
        }
        // Rollback Phase A: restore prior export files from backups.
        // CRITICAL: Never delete any .bak_* file unless it has been restored to origDest.
        const preservedBackups: string[] = [];
        for (const bak of [...backups].reverse()) {
          try {
            if (options._testHooks?.failRollbackRestoreStage === bak.stage) {
              throw new Error(`Simulated rollback restore failure at ${bak.stage}`);
            }
            if (fs.existsSync(bak.backupPath) && !fs.existsSync(bak.origDest)) {
              fs.renameSync(bak.backupPath, bak.origDest);
            } else if (fs.existsSync(bak.backupPath)) {
              preservedBackups.push(bak.backupPath);
            }
          } catch {
            if (fs.existsSync(bak.backupPath)) {
              preservedBackups.push(bak.backupPath);
            }
          }
        }
        const formatted = formatRenameError(commitErr);
        if (preservedBackups.length > 0) {
          throw new Error(
            `${formatted.message} Previous export backup preserved at: ${preservedBackups.join(', ')}`
          );
        }
        throw formatted;
      }

      const activeEffects = [
        isSplitScreen
          ? 'split-screen'
          : Math.abs(resolvedCropX - 0.5) < 0.001 || resolvedCropX <= 0.001 || resolvedCropX >= 0.999
            ? `${resolvedCropLabel} crop`
            : `crop X=${resolvedCropX.toFixed(2)}`,
        mediaInfo.isHdr ? 'HDR->SDR tonemapped' : '',
        options.zoomMode && options.zoomMode !== 'none' ? options.zoomMode : '',
        kmSlowActive ? `key-moment ${slowMoRate}x slow-mo` : '',
        kmZoomActive ? 'key-moment 1.3x zoom' : '',
        wrappedHook ? 'hook banner' : '',
        wrappedRequiredText ? 'required campaign text' : '',
        hasSubtitles
          ? `${options.captionStyle} captions (${usedFallbackFont ? 'Arial Bold' : fontInfo.fontFamily})`
          : '',
        usedFallbackFont ? 'Fallback font: Arial Bold (bundled Poppins ExtraBold missing)' : '',
        savedSrtPath ? '.srt sidecar' : '',
        '.export.json manifest',
        !mappedAudioSpec
          ? 'no audio stream (video-only)'
          : loudnessApplied
            ? '-14 LUFS audio (48kHz stereo)'
            : loudnessEnabled
              ? skipLoudnormDueToSilence
                ? 'loudness norm skipped (silent/near-silent audio)'
                : 'loudness norm unapplied'
              : 'raw audio (48kHz stereo, loudness norm off)',
        validOverlay ? 'logo overlay' : '',
        trim ? 'silence-trimmed' : '',
      ].filter(Boolean);

      return {
        adapter: 'local',
        outputPath,
        srtPath: savedSrtPath,
        manifestPath,
        manifest,
        durationSeconds: exportedDurationSeconds,
        notes:
          `Exported locally to 1080x1920 MP4 (${activeEffects.join(', ')}) via FFmpeg.` +
          (exportWarnings.length > 0 ? ` Warnings: ${exportWarnings.join(' ')}` : ''),
      };
    } finally {
      for (const tempFile of tempFilesToCleanup) {
        try {
          if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }

  private async inspectMediaForExport(
    ffmpegPath: string,
    input: string
  ): Promise<ExportMediaInspection> {
    return inspectLocalMediaFile(ffmpegPath, input);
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
    const knownFps = mediaInfo.fps && mediaInfo.fps > 0 ? mediaInfo.fps : 30;
    const fps = [24, 25, 30, 50, 60].reduce((best, rate) =>
      Math.abs(rate - knownFps) < Math.abs(best - knownFps) ? rate : best
    );
    const { stderr } = await execFileAsync(
      ffmpegPath,
      [
        '-hide_banner', '-nostats',
        '-ss', String(startSeconds), '-to', String(endSeconds), '-i', input,
        '-map', mediaInfo.audioStreamSpecifier,
        '-vn', '-af', 'silencedetect=noise=-38dB:d=0.7', '-f', 'null', '-',
      ],
      { maxBuffer: 20 * 1024 * 1024 }
    );

    const clipEnd =
      mediaInfo.durationSeconds && mediaInfo.durationSeconds > 0
        ? Math.min(endSeconds, mediaInfo.durationSeconds)
        : endSeconds;
    const duration = Math.max(1, clipEnd - startSeconds);
    const keeps = parseKeepRanges(stderr, duration, fps, 0.15, 0.4);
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

export function buildWhisperInitialPrompt(params: {
  terms?: string[];
  termsJargon?: string;
  videoType?: VideoTypeOption;
}): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  const addToken = (raw: string) => {
    const clean = raw.replace(/[\r\n\t]+/g, ' ').trim();
    if (clean.length < 2) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    parts.push(clean);
  };

  for (const t of (params.termsJargon || '').split(/[,;\n]+/)) {
    addToken(t);
  }
  for (const t of params.terms || []) {
    addToken(t);
  }

  let base = parts.slice(0, 32).join(', ');
  if (params.videoType === 'talking') {
    const fillerPrompt = 'Um, uh, like, you know, so basically,';
    base = base ? `${base}. ${fillerPrompt}` : fillerPrompt;
  }
  return base.slice(0, 260);
}

export function formatWhisperExecutionError(rawMessage: string, model: string, cacheDir: string): string {
  const lower = rawMessage.toLowerCase();
  if (lower.includes('no module named') && lower.includes('faster_whisper')) {
    return 'faster-whisper is not installed in this Python environment. Install faster-whisper in Local Settings or switch Whisper command.';
  }
  if (lower.includes('enoent') || lower.includes('not recognized') || lower.includes('no such file')) {
    return 'Python / Whisper command could not be launched. Check the Whisper Command path in Local Settings.';
  }
  if (
    lower.includes('huggingface') ||
    lower.includes('connectionerror') ||
    lower.includes('timed out') ||
    lower.includes('readtimeout') ||
    lower.includes('could not reach') ||
    lower.includes('offline')
  ) {
    return `Could not download Whisper model "${model}" into ${cacheDir}. Check your internet connection or try a smaller model (small/base).`;
  }
  if (lower.includes('cudnn') || lower.includes('cublas') || lower.includes('cuda out of memory') || lower.includes('out of memory')) {
    return `GPU/CUDA error while running Whisper "${model}" — switch to "small" or set Whisper Device to "cpu" in Local Settings.`;
  }
  const cleanLine = rawMessage
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('File "') && !l.startsWith('Traceback'))
    .pop();
  return cleanLine ? `Whisper transcription failed: ${cleanLine.slice(0, 180)}` : 'Whisper transcription failed.';
}

export function computeMeanWordProbability(words?: TranscriptWordTiming[]): number | null {
  if (!Array.isArray(words) || words.length === 0) return null;
  const probs = words
    .map((w) => w.probability)
    .filter((p): p is number => typeof p === 'number' && Number.isFinite(p) && p >= 0 && p <= 1);
  if (probs.length === 0) return null;
  const mean = probs.reduce((acc, p) => acc + p, 0) / probs.length;
  return Math.round(mean * 1000) / 1000;
}

/**
 * Local Windows / Desktop implementation backed by faster-whisper.
 * Attempts CUDA GPU acceleration first (RTX 4050) and falls back cleanly to CPU int8.
 * Groups raw speech segments into natural 25-45 second clip suggestions with word timings & probabilities.
 */
export class LocalCliTranscriberAdapter implements TranscriberAdapter {
  public readonly mode = 'local' as const;

  public buildInlineScript(): string {
    return [
      'import json, os, sys',
      'from faster_whisper import WhisperModel',
      'video_path, model_size, device, terms_prompt, cache_dir = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4].strip(), sys.argv[5].strip()',
      'if cache_dir: os.makedirs(cache_dir, exist_ok=True)',
      'def run_model(dev):',
      '  compute = "float16" if dev == "cuda" else "int8"',
      '  kwargs_init = {"device": dev, "compute_type": compute}',
      '  if cache_dir: kwargs_init["download_root"] = cache_dir',
      '  m = WhisperModel(model_size, **kwargs_init)',
      '  kwargs = {',
      '    "vad_filter": True,',
      '    "vad_parameters": {"min_silence_duration_ms": 500, "speech_pad_ms": 200},',
      '    "condition_on_previous_text": False,',
      '    "word_timestamps": True,',
      '  }',
      '  if terms_prompt: kwargs["initial_prompt"] = terms_prompt',
      '  segs, info = m.transcribe(video_path, **kwargs)',
      '  raw = []',
      '  for s in segs:',
      '    if not s.text.strip(): continue',
      '    wlist = [{"word": w.word.strip(), "start": float(w.start), "end": float(w.end), "probability": round(float(getattr(w, "probability", 1.0) or 0.0), 4)} for w in (s.words or []) if w.word.strip()]',
      '    raw.append({"start": float(s.start), "end": float(s.end), "text": s.text.strip(), "words": wlist})',
      '  return {"deviceUsed": dev, "language": info.language, "raw": raw}',
      'try:',
      '  res = run_model("cuda" if device in ("auto", "cuda") else "cpu")',
      'except Exception as cuda_err:',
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
      const endsSentence = /[.!?]["')\]]*$/.test(seg.text.trim());
      if ((span >= 25 && endsSentence) || span >= 45) {
        const joined = buffer.join(' ');
        grouped.push({
          id: `seg_${grouped.length + 1}`,
          startSeconds: Math.round(currentStart * 10) / 10,
          endSeconds: Math.round(Math.min(currentEnd, currentStart + 55) * 10) / 10,
          title: joined.slice(0, 56) + (joined.length > 56 ? '...' : ''),
          transcript: joined,
          confidence: computeMeanWordProbability(wordBuffer),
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
        confidence: computeMeanWordProbability(wordBuffer),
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

    const mediaInfo = await inspectLocalMediaFile(settings.ffmpegPath, resolved);
    if (!mediaInfo.audioStreamSpecifier) {
      return {
        adapter: 'local',
        deviceUsed: 'cpu',
        model: options.model,
        language: 'unknown',
        segments: [],
        notes: 'No decodable audio track found in this video; skipped speech transcription.',
      };
    }

    const cacheDir = options.cacheDir || getWhisperCacheDir();
    const termsPrompt = buildWhisperInitialPrompt({
      terms: options.terms,
      termsJargon: options.termsJargon,
      videoType: options.videoType,
    });

    let stdout = '';
    try {
      const res = await execFileAsync(
        pythonExe,
        ['-c', this.buildInlineScript(), resolved, options.model, options.preferredDevice, termsPrompt, cacheDir],
        { maxBuffer: 20 * 1024 * 1024 }
      );
      stdout = res.stdout;
    } catch (err) {
      const rawMsg =
        err && typeof err === 'object' && 'stderr' in err && typeof err.stderr === 'string' && err.stderr.trim()
          ? err.stderr
          : err instanceof Error
            ? err.message
            : 'Whisper failed.';
      throw new Error(formatWhisperExecutionError(rawMsg, options.model, cacheDir));
    }

    const parsed = JSON.parse(stdout) as {
      deviceUsed: 'cuda' | 'cpu';
      language: string;
      raw: Array<{ start: number; end: number; text: string; words?: TranscriptWordTiming[] }>;
    };

    const segments = this.groupIntoClipSuggestions(parsed.raw);
    return {
      adapter: 'local',
      deviceUsed: parsed.deviceUsed,
      model: options.model,
      language: parsed.language,
      segments,
      notes:
        segments.length > 0
          ? `Transcribed locally via faster-whisper (${options.model} on ${parsed.deviceUsed.toUpperCase()}).`
          : `No spoken dialogue detected by faster-whisper (${options.model} on ${parsed.deviceUsed.toUpperCase()}).`,
    };
  }
}
