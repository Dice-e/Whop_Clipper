import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  AutoEditResult,
  Campaign,
  Clip,
  CropFocus,
  PostingPackItem,
  PostingPackResult,
  ResolvedVideoType,
  SourceVideo,
  TranscriptCorrectionEntry,
  TranscriptSegmentSuggestion,
} from '../../src/types/clipper.ts';
import {
  createClip,
  getCampaignById,
  getClipById,
  getSourceVideoById,
  updateClip,
} from '../db.ts';
import { extractSampleFrames, inspectLocalMediaFile } from '../media/localCliAdapter.ts';
import { getRequiredLogoOverlayPath } from '../media/naming.ts';
import { getPublicLocalSettings } from '../settings.ts';
import { refineClipBoundaries } from './boundaryService.ts';
import { findLoudestTimestampInRange } from './keyMomentService.ts';
import {
  callOllamaChatJson,
  checkOllamaStatus,
  checkOllamaVisionSupport,
} from './ollamaAi.ts';

import { clampCandidateEditWindow, parseCampaignLengthBounds } from '../../src/shared/clipRules.ts';
export { parseCampaignLengthBounds };

const COMMON_STOPWORDS = new Set([
  'about', 'after', 'again', 'always', 'before', 'brand', 'caption', 'check', 'clip', 'clips',
  'content', 'create', 'credit', 'campaign', 'every', 'first', 'follow', 'footage', 'from',
  'have', 'include', 'into', 'keep', 'link', 'make', 'minimum', 'maximum', 'must', 'never',
  'only', 'other', 'over', 'payout', 'per', 'platform', 'post', 'posts', 'product', 'rules',
  'seconds', 'short', 'shorts', 'should', 'show', 'showing', 'start', 'still', 'tag', 'that',
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had', 'her', 'his', 'our',
  'out', 'off', 'she', 'was', 'has', 'did',
  'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'tiktok',
  'instagram', 'youtube', 'reels', 'under', 'use', 'using', 'video', 'videos', 'views',
  'what', 'when', 'where', 'which', 'while', 'with', 'without', 'your', 'christmas',
]);

export function splitJargonTermsList(raw?: string): string[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(/[,;\n]+/)
    .map((part) => part.replace(/^["'`\s]+|["'`\s]+$/g, '').trim())
    .filter((part) => part.length >= 2 && part.length <= 50)
    .slice(0, 40);
}

export function dedupeTermsCsv(...sources: Array<string | undefined | null>): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const src of sources) {
    if (!src) continue;
    for (const part of splitJargonTermsList(src)) {
      const key = part.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(part);
    }
  }
  return out.join(', ');
}

export function extractCampaignGlossary(
  campaign: {
    name?: string;
    termsJargon?: string;
    rules?: Array<{ ruleText: string }>;
  } | null
): string[] {
  if (!campaign) return [];
  const terms = new Map<string, string>();
  const addTerm = (raw: string, allowLower = false) => {
    const clean = raw.replace(/^["'`.,!?;:()[\]]+|["'`.,!?;:()[\]]+$/g, '').trim();
    if (clean.length < 2 || clean.length > 50) return;
    if (!allowLower && clean.length < 3) return;
    if (/^\d+$/.test(clean)) return;
    const lower = clean.toLowerCase();
    if (COMMON_STOPWORDS.has(lower)) return;
    if (!terms.has(lower)) {
      terms.set(lower, clean);
    }
  };

  // Explicit Names & Jargon entered by the user come first
  for (const jargon of splitJargonTermsList(campaign.termsJargon)) {
    addTerm(jargon, true);
  }

  // Extract explicit @handles and #hashtags
  const fullPool = [campaign.name || '', ...(campaign.rules ?? []).map((r) => r.ruleText)].join(' ');
  for (const m of fullPool.matchAll(/[@#][A-Za-z0-9_]{2,32}/g)) {
    addTerm(m[0]);
  }
  // Extract quoted phrases
  for (const m of fullPool.matchAll(/["']([^"']{3,32})["']/g)) {
    addTerm(m[1]);
  }
  // Extract capitalized / branded tokens from campaign name and rules
  for (const word of fullPool.split(/\s+/)) {
    const cleaned = word.replace(/^[^A-Za-z0-9@#]+|[^A-Za-z0-9_]+$/g, '');
    if (!cleaned) continue;
    if (/[A-Z]/.test(cleaned) || cleaned.startsWith('@') || cleaned.startsWith('#')) {
      addTerm(cleaned);
    }
  }
  // Also include multi-character words in campaign name specifically
  for (const word of (campaign.name || '').split(/[^A-Za-z0-9@#-]+/)) {
    addTerm(word);
  }

  return [...terms.values()].slice(0, 32);
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[n];
}

function normalizeLetters(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Deterministically corrects likely Whisper misspellings of campaign brand/product names
 * while preserving exact surrounding tokens so LCS word timings stay intact.
 */
export function correctTranscriptBrandNames(transcript: string, glossary: string[]): string {
  const trimmed = transcript.trim();
  if (!trimmed || glossary.length === 0) return transcript;

  const singleTerms = glossary
    .map((term) => ({
      canonical: term,
      norm: normalizeLetters(term.replace(/^[@#]/, '')),
    }))
    .filter((t) => t.norm.length >= 4 && !COMMON_STOPWORDS.has(t.norm));

  if (singleTerms.length === 0) return transcript;

  const tokens = trimmed.split(/\s+/);
  const out: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const matchPunct = /^([^A-Za-z0-9@#]*)([A-Za-z0-9@#'.-]+)([^A-Za-z0-9]*)$/.exec(token);
    if (!matchPunct) {
      out.push(token);
      continue;
    }
    const [, prefix, core, suffix] = matchPunct;
    const coreNorm = normalizeLetters(core);

    // Check 2-word split mishearings (e.g. "pop darts" or "pop darks" -> "Popdarts")
    if (i + 1 < tokens.length && coreNorm.length >= 3 && !COMMON_STOPWORDS.has(coreNorm)) {
      const nextToken = tokens[i + 1];
      const nextMatch = /^([^A-Za-z0-9@#]*)([A-Za-z0-9@#'.-]+)([^A-Za-z0-9]*)$/.exec(nextToken);
      if (nextMatch) {
        const nextNorm = normalizeLetters(nextMatch[2]);
        const pairNorm = coreNorm + nextNorm;
        const pairHit =
          nextNorm.length >= 2 && !COMMON_STOPWORDS.has(nextNorm)
            ? singleTerms.find((t) => {
                if (coreNorm[0] !== t.norm[0]) return false;
                if (Math.abs(t.norm.length - pairNorm.length) > 2) return false;
                const dist = levenshtein(pairNorm, t.norm);
                return dist <= (t.norm.length >= 7 ? 2 : 1);
              })
            : undefined;
        if (pairHit) {
          out.push(`${prefix}${pairHit.canonical}${nextMatch[3]}`);
          i += 1;
          continue;
        }
      }
    }

    if (coreNorm.length < 4 || COMMON_STOPWORDS.has(coreNorm)) {
      out.push(token);
      continue;
    }

    let best: { canonical: string; dist: number } | null = null;
    for (const term of singleTerms) {
      if (coreNorm === term.norm) {
        if (core !== term.canonical && !term.canonical.startsWith('@') && !term.canonical.startsWith('#')) {
          best = { canonical: term.canonical, dist: 0 };
        } else {
          best = null;
        }
        break;
      }
      if (Math.abs(coreNorm.length - term.norm.length) > 2) continue;
      if (coreNorm[0] !== term.norm[0]) continue;
      const dist = levenshtein(coreNorm, term.norm);
      const maxDist = term.norm.length >= 7 ? 2 : 1;
      if (dist <= maxDist && (!best || dist < best.dist)) {
        best = { canonical: term.canonical, dist };
      }
    }

    if (best) {
      const cleanCanonical = best.canonical.replace(/^[@#]/, '');
      out.push(`${prefix}${cleanCanonical}${suffix}`);
    } else {
      out.push(token);
    }
  }

  return out.join(' ');
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Applies explicit "heard -> correct" replacements from a campaign's corrections dictionary
 * at word/phrase boundaries without touching surrounding words or timing anchors.
 */
export function applyCorrectionsDictionary(
  transcript: string,
  dictionary: TranscriptCorrectionEntry[] | undefined
): string {
  if (!transcript.trim() || !dictionary || dictionary.length === 0) return transcript;
  let result = transcript;
  const sorted = [...dictionary]
    .filter((entry) => entry.heard.trim() && entry.correct.trim())
    .sort((a, b) => b.heard.trim().length - a.heard.trim().length);

  for (const entry of sorted) {
    const heard = entry.heard.trim();
    const correct = entry.correct.trim();
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(heard)}(?![\\p{L}\\p{N}])`, 'giu');
    result = result.replace(pattern, correct);
  }
  return result;
}

export function applyTranscriptCorrections(
  transcript: string,
  glossary: string[],
  dictionary?: TranscriptCorrectionEntry[]
): string {
  const afterDict = applyCorrectionsDictionary(transcript, dictionary);
  return correctTranscriptBrandNames(afterDict, glossary);
}

function collectTranscriptForWindow(
  segments: TranscriptSegmentSuggestion[],
  startSeconds: number,
  endSeconds: number
): string {
  if (segments.length === 0) return '';
  const allWords = segments.flatMap((s) => s.words ?? []);
  if (allWords.length > 0) {
    const inside = allWords.filter((w) => w.end >= startSeconds && w.start <= endSeconds);
    if (inside.length > 0) {
      return inside.map((w) => w.word.trim()).join(' ').trim();
    }
  }
  return segments
    .filter((s) => s.endSeconds >= startSeconds && s.startSeconds <= endSeconds)
    .map((s) => s.transcript.trim())
    .filter(Boolean)
    .join(' ')
    .trim();
}

function wordsOverlapRatio(originalText: string, editedText: string): number {
  const a = originalText
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean);
  const b = editedText
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean);
  if (a.length === 0 || b.length === 0) return 1;
  const bSet = new Set(b);
  let hits = 0;
  for (const tok of a) {
    if (bSet.has(tok)) hits += 1;
  }
  return hits / Math.max(1, a.length);
}

function clampText(raw: string, maxChars: number): string {
  const clean = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const cut = clean.slice(0, maxChars);
  const sp = cut.lastIndexOf(' ');
  return (sp >= Math.floor(maxChars * 0.6) ? cut.slice(0, sp) : cut).trim();
}

function buildFallbackPostCaption(
  campaign: Campaign | null,
  hookText: string,
  transcriptText: string
): string {
  const base = hookText || transcriptText.split(/[.!?]/)[0]?.trim() || campaign?.name || 'Check this moment out';
  const tags: string[] = [];
  for (const rule of campaign?.rules ?? []) {
    for (const m of rule.ruleText.matchAll(/#[A-Za-z0-9_]+|@[A-Za-z0-9_]+/g)) {
      if (!tags.includes(m[0])) tags.push(m[0]);
    }
  }
  const suffix = tags.length > 0 ? ` ${tags.slice(0, 4).join(' ')}` : '';
  return clampText(`${base}${suffix}`, 320);
}

async function runOllamaAutoEditSuggestion(params: {
  sourcePath: string;
  hasLocalFile: boolean;
  isHdr: boolean;
  audioStreamSpecifier: string | null;
  startSeconds: number;
  endSeconds: number;
  sourceDuration: number;
  minLen: number;
  maxLen: number;
  transcriptWindow: string;
  currentHook: string;
  campaign: Campaign | null;
  glossary: string[];
  videoType?: ResolvedVideoType;
}): Promise<{
  ok: boolean;
  usedAi: boolean;
  usedVision: boolean;
  modelUsed: string;
  errorNote: string;
  startSeconds?: number;
  endSeconds?: number;
  hookText?: string;
  cropFocus?: CropFocus;
  postCaption?: string;
  correctedTranscript?: string;
  title?: string;
}> {
  const ollama = await checkOllamaStatus();
  if (!ollama.online || !ollama.selectedModel) {
    return {
      ok: false,
      usedAi: false,
      usedVision: false,
      modelUsed: '',
      errorNote: ollama.notes || 'Ollama is offline.',
    };
  }

  const model = ollama.selectedModel;
  const hasVision = await checkOllamaVisionSupport(ollama.baseUrl, model);
  let framesB64: string[] = [];
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whop-clipper-ae-'));

  try {
    if (hasVision && params.hasLocalFile) {
      const span = Math.max(1, params.endSeconds - params.startSeconds);
      const timestamps = Array.from({ length: 6 }, (_, idx) =>
        Math.min(
          Math.max(0.2, params.sourceDuration - 0.1),
          params.startSeconds + ((idx + 0.5) / 6) * span
        )
      );
      const files = await extractSampleFrames(
        getPublicLocalSettings().ffmpegPath,
        params.sourcePath,
        timestamps,
        tempDir,
        params.isHdr,
        432
      );
      framesB64 = files.map((f) => fs.readFileSync(f).toString('base64'));
    }

    let loudestSeconds: number | null = null;
    if (params.hasLocalFile && params.audioStreamSpecifier) {
      loudestSeconds = await findLoudestTimestampInRange(
        getPublicLocalSettings().ffmpegPath,
        params.sourcePath,
        params.audioStreamSpecifier,
        params.startSeconds,
        params.endSeconds
      ).catch(() => null);
    }

    const res = await callOllamaChatJson<{
      startSeconds?: unknown;
      endSeconds?: unknown;
      hookText?: unknown;
      cropFocus?: unknown;
      postCaption?: unknown;
      correctedTranscript?: unknown;
      title?: unknown;
    }>({
      baseUrl: ollama.baseUrl,
      model,
      system: [
        'You are a precise short-form video editor.',
        `Tighten the clip to between ${params.minLen} and ${params.maxLen} seconds based on the action/speech.`,
        `startSeconds and endSeconds MUST be absolute source timestamps inside [${params.startSeconds.toFixed(1)}, ${params.endSeconds.toFixed(1)}], NOT counted from 0.`,
        'Leave 0.3 to 0.5 seconds of breathing room before the first word and after the final word or action payoff so the clip never feels chopped.',
        'Follow campaign rules strictly for hook and postCaption.',
        'For correctedTranscript: ONLY fix misheard names/brands from campaignWords; keep every other word intact so word timings match.',
        'NEVER invent scores, results, quotes, or discounts.',
        'Reply strictly in JSON: {"startSeconds":number,"endSeconds":number,"hookText":"<=60 chars","cropFocus":"left"|"center"|"right","postCaption":"social caption following rules","correctedTranscript":"transcript with fixed brand spelling","title":"short title"}.',
      ].join(' '),
      user: JSON.stringify({
        videoType: params.videoType || 'other',
        candidateStartSeconds: params.startSeconds,
        candidateEndSeconds: params.endSeconds,
        loudestMomentSeconds: loudestSeconds,
        sourceDuration: params.sourceDuration,
        requiredLengthSeconds: `${params.minLen}-${params.maxLen}`,
        currentHook: params.currentHook,
        campaignName: params.campaign?.name || '',
        campaignRules: (params.campaign?.rules ?? []).map((r) => r.ruleText),
        campaignWords: params.glossary,
        transcript: params.transcriptWindow.slice(0, 1200),
      }),
      imagesBase64: framesB64.length > 0 ? framesB64 : undefined,
      numCtx: 8192,
      timeoutMs: 45000,
    });

    if (!res.ok) {
      return {
        ok: false,
        usedAi: true,
        usedVision: framesB64.length > 0,
        modelUsed: model,
        errorNote: res.error,
      };
    }

    const data = res.data;
    const rawStart = Number(data.startSeconds);
    const rawEnd = Number(data.endSeconds);
    const hasValidBounds =
      Number.isFinite(rawStart) &&
      Number.isFinite(rawEnd) &&
      rawEnd > rawStart + 2 &&
      rawStart >= 0 &&
      (params.sourceDuration <= 0 || rawEnd <= params.sourceDuration + 1);

    let nextStart = params.startSeconds;
    let nextEnd = params.endSeconds;
    if (hasValidBounds) {
      const origDur = Math.max(1, params.endSeconds - params.startSeconds);
      const requiredOverlap = Math.min(origDur, params.maxLen) * 0.55;
      const rawOverlap = Math.max(
        0,
        Math.min(params.endSeconds, rawEnd) - Math.max(params.startSeconds, rawStart)
      );

      const peakBuffer = 0.5;
      const peakFloor =
        loudestSeconds !== null ? Math.max(params.startSeconds, loudestSeconds - peakBuffer) : null;
      const peakCeil =
        loudestSeconds !== null ? Math.min(params.endSeconds, loudestSeconds + peakBuffer) : null;
      const rawCoversPeak =
        peakFloor === null || peakCeil === null || (rawStart <= peakFloor && rawEnd >= peakCeil);

      // Ignore AI times (e.g. relative 0-based times or off-target windows) if they miss most of the candidate or its loudest moment.
      if (rawOverlap >= requiredOverlap && rawCoversPeak) {
        const windowFloor = Math.max(0, params.startSeconds - 6);
        const windowCeil =
          params.sourceDuration > 0
            ? Math.min(params.sourceDuration, params.endSeconds + 6)
            : params.endSeconds + 6;
        let candidateStart = Math.max(windowFloor, Math.min(rawStart, windowCeil - 4));
        let candidateEnd = Math.min(windowCeil, Math.max(candidateStart + params.minLen, rawEnd));
        if (candidateEnd - candidateStart > params.maxLen) {
          candidateEnd = candidateStart + params.maxLen;
        }
        if (
          candidateEnd - candidateStart < params.minLen &&
          (params.sourceDuration <= 0 || params.sourceDuration >= candidateStart + params.minLen)
        ) {
          candidateEnd = Math.min(
            params.sourceDuration > 0 ? params.sourceDuration : candidateStart + params.minLen,
            candidateStart + params.minLen
          );
        }

        const clampedOverlap = Math.max(
          0,
          Math.min(params.endSeconds, candidateEnd) - Math.max(params.startSeconds, candidateStart)
        );
        const clampedCoversPeak =
          peakFloor === null ||
          peakCeil === null ||
          (candidateStart <= peakFloor && candidateEnd >= peakCeil);

        if (clampedOverlap >= requiredOverlap && clampedCoversPeak) {
          nextStart = candidateStart;
          nextEnd = candidateEnd;
        }
      }
    }

    const rawCrop = typeof data.cropFocus === 'string' ? data.cropFocus.trim().toLowerCase() : '';
    const cropFocus: CropFocus =
      rawCrop === 'left' || rawCrop === 'right' || rawCrop === 'center' ? rawCrop : 'center';

    const hookText =
      typeof data.hookText === 'string' && data.hookText.trim()
        ? clampText(data.hookText, 70)
        : undefined;
    const postCaption =
      typeof data.postCaption === 'string' && data.postCaption.trim()
        ? clampText(data.postCaption, 500)
        : undefined;
    const title =
      typeof data.title === 'string' && data.title.trim() ? clampText(data.title, 100) : undefined;
    const correctedTranscript =
      typeof data.correctedTranscript === 'string' &&
      data.correctedTranscript.trim() &&
      (!params.transcriptWindow.trim() || wordsOverlapRatio(params.transcriptWindow, data.correctedTranscript) >= 0.45)
        ? data.correctedTranscript.trim()
        : undefined;

    return {
      ok: true,
      usedAi: true,
      usedVision: framesB64.length > 0,
      modelUsed: model,
      errorNote: '',
      startSeconds: Math.round(nextStart * 10) / 10,
      endSeconds: Math.round(nextEnd * 10) / 10,
      hookText,
      cropFocus,
      postCaption,
      correctedTranscript,
      title,
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
    } catch {
      // ignore temp cleanup errors
    }
  }
}

export async function autoEditFromCandidate(input: {
  videoId: string;
  campaignId: string;
  startSeconds: number;
  endSeconds: number;
  hook?: string;
  transcriptText?: string;
  title?: string;
  videoType?: ResolvedVideoType;
}): Promise<AutoEditResult> {
  const video: SourceVideo | null = getSourceVideoById(input.videoId);
  if (!video) {
    throw new Error('Source video not found.');
  }
  if (video.transcriptIsMock || video.transcribedDevice.toLowerCase() === 'mock') {
    throw new Error(
      'Cannot auto-edit or create real clips from a mock transcript (preview only).'
    );
  }
  const campaign = getCampaignById(input.campaignId);
  if (!campaign) {
    throw new Error('Target campaign not found.');
  }

  const settings = getPublicLocalSettings();
  const resolvedInput = video.filePath ? path.resolve(video.filePath) : '';
  const hasLocalFile = Boolean(settings.mediaMode === 'local' && resolvedInput && fs.existsSync(resolvedInput));
  const mediaInfo = hasLocalFile
    ? await inspectLocalMediaFile(settings.ffmpegPath, resolvedInput).catch(() => ({
        isHdr: false,
        durationSeconds: video.durationSeconds,
        audioStreamSpecifier: null as string | null,
      }))
    : { isHdr: false, durationSeconds: video.durationSeconds, audioStreamSpecifier: null as string | null };

  const knownSourceDuration =
    mediaInfo.durationSeconds && mediaInfo.durationSeconds > 0
      ? mediaInfo.durationSeconds
      : video.durationSeconds && video.durationSeconds > 0
        ? video.durationSeconds
        : null;
  const { minSeconds, maxSeconds } = parseCampaignLengthBounds(campaign.rules.map((r) => r.ruleText));
  const preClamped = clampCandidateEditWindow({
    currentStart: Number(input.startSeconds) || 0,
    currentEnd: Number(input.endSeconds) || (Number(input.startSeconds) || 0) + 15,
    patchStart: Number(input.startSeconds) || 0,
    patchEnd: Number(input.endSeconds) || (Number(input.startSeconds) || 0) + 15,
    sourceDuration: knownSourceDuration,
    campaignMaxSeconds: maxSeconds,
  });
  const sourceDuration = Math.max(10, knownSourceDuration ?? preClamped.endSeconds);
  const glossary = extractCampaignGlossary(campaign);

  const baseStart = preClamped.startSeconds;
  let baseEnd = preClamped.endSeconds;
  if (baseEnd - baseStart < minSeconds) {
    baseEnd = Math.min(sourceDuration, baseStart + minSeconds);
  }
  if (baseEnd - baseStart > maxSeconds) {
    baseEnd = baseStart + maxSeconds;
  }

  const expandedWindowTranscript =
    collectTranscriptForWindow(video.segments, Math.max(0, baseStart - 4), Math.min(sourceDuration, baseEnd + 4)) ||
    input.transcriptText ||
    '';

  const ai = await runOllamaAutoEditSuggestion({
    sourcePath: resolvedInput,
    hasLocalFile,
    isHdr: Boolean(mediaInfo.isHdr),
    audioStreamSpecifier: mediaInfo.audioStreamSpecifier,
    startSeconds: baseStart,
    endSeconds: baseEnd,
    sourceDuration,
    minLen: minSeconds,
    maxLen: maxSeconds,
    transcriptWindow: expandedWindowTranscript,
    currentHook: input.hook || '',
    campaign,
    glossary,
    videoType: input.videoType,
  });

  const rawStart = ai.ok && ai.startSeconds !== undefined ? ai.startSeconds : Math.round(baseStart * 10) / 10;
  const rawEnd = ai.ok && ai.endSeconds !== undefined ? ai.endSeconds : Math.round(baseEnd * 10) / 10;
  const snapped = await refineClipBoundaries({
    startSeconds: rawStart,
    endSeconds: rawEnd,
    sourceDuration,
    segments: video.segments,
    ffmpegPath: hasLocalFile ? settings.ffmpegPath : undefined,
    inputPath: hasLocalFile ? resolvedInput : undefined,
    minDurationSeconds: Math.min(minSeconds, Math.max(2, Math.floor(sourceDuration))),
    maxDurationSeconds: maxSeconds,
  });
  const finalStart = snapped.startSeconds;
  const finalEnd = snapped.endSeconds;

  const finalTranscriptRaw =
    ai.ok && ai.correctedTranscript
      ? ai.correctedTranscript
      : collectTranscriptForWindow(video.segments, finalStart, finalEnd) || input.transcriptText || '';
  const finalTranscript = applyTranscriptCorrections(
    finalTranscriptRaw,
    glossary,
    campaign.correctionsDictionary
  );
  const finalHook = clampText((ai.ok && ai.hookText) || input.hook || '', 70);
  const finalPostCaption =
    (ai.ok && ai.postCaption) || buildFallbackPostCaption(campaign, finalHook, finalTranscript);
  const finalTitle = clampText(
    (ai.ok && ai.title) || input.title || finalHook || `${video.fileName.replace(/\.[^.]+$/, '')} — Draft`,
    120
  );
  const finalCrop: CropFocus = ai.ok && ai.cropFocus ? ai.cropFocus : 'center';
  const suggestedHookNote = finalHook ? ` Suggested hook banner (optional in Advanced edits): "${finalHook}".` : '';

  const clip = createClip({
    campaignId: campaign.id,
    sourceVideoId: video.id,
    title: finalTitle,
    sourceFileName: video.fileName,
    sourceFilePath: video.filePath,
    sourceDuration: knownSourceDuration,
    startSeconds: finalStart,
    endSeconds: finalEnd,
    transcriptText: finalTranscript,
    captionStyle: 'bold-bottom',
    captionsEnabled: true,
    cropFocus: finalCrop,
    trimSilence: false,
    hookText: '',
    postCaption: finalPostCaption,
    zoomMode: 'none',
    layoutMode: 'single',
    overlayAssetPath: getRequiredLogoOverlayPath(campaign),
    loudnessNormalize: true,
  });

  return {
    clip,
    usedAi: ai.usedAi && ai.ok,
    usedVision: ai.usedVision && ai.ok,
    modelUsed: ai.modelUsed,
    keptExisting: !ai.ok,
    notes: ai.ok
      ? `Auto-Edited Clean Edit draft created with ${ai.modelUsed} (${finalStart.toFixed(1)}s–${finalEnd.toFixed(1)}s, crop: ${finalCrop}, bold-bottom captions, -14 LUFS loudness normalization, zoom: none, silence trimming: off).${suggestedHookNote}`
      : `Created Clean Edit draft using candidate timing & campaign rules (${ai.errorNote}).${suggestedHookNote}`,
  };
}

export async function autoEditExistingClip(
  clipId: string,
  options?: { keepAdvancedEdits?: boolean }
): Promise<AutoEditResult> {
  const existing: Clip | null = getClipById(clipId);
  if (!existing) {
    throw new Error('Clip not found.');
  }
  if (existing.transcriptIsMock) {
    throw new Error(
      'Cannot auto-edit a clip from a mock transcript (preview only).'
    );
  }
  const campaign = getCampaignById(existing.campaignId);
  const video = existing.sourceVideoId ? getSourceVideoById(existing.sourceVideoId) : null;
  if (video && (video.transcriptIsMock || video.transcribedDevice.toLowerCase() === 'mock')) {
    throw new Error(
      'Cannot auto-edit a clip from a mock transcript (preview only).'
    );
  }

  const settings = getPublicLocalSettings();
  const resolvedInput = existing.sourceFilePath ? path.resolve(existing.sourceFilePath) : '';
  const hasLocalFile = Boolean(settings.mediaMode === 'local' && resolvedInput && fs.existsSync(resolvedInput));
  const mediaInfo = hasLocalFile
    ? await inspectLocalMediaFile(settings.ffmpegPath, resolvedInput).catch(() => ({
        isHdr: false,
        durationSeconds: existing.sourceDuration,
        audioStreamSpecifier: null as string | null,
      }))
    : { isHdr: false, durationSeconds: existing.sourceDuration, audioStreamSpecifier: null as string | null };

  const sourceDuration = Math.max(10, mediaInfo.durationSeconds || existing.sourceDuration || existing.endSeconds);
  const { minSeconds, maxSeconds } = parseCampaignLengthBounds(
    campaign?.rules.map((r) => r.ruleText) ?? []
  );
  const glossary = extractCampaignGlossary(campaign);

  const ai = await runOllamaAutoEditSuggestion({
    sourcePath: resolvedInput,
    hasLocalFile,
    isHdr: Boolean(mediaInfo.isHdr),
    audioStreamSpecifier: mediaInfo.audioStreamSpecifier,
    startSeconds: existing.startSeconds,
    endSeconds: existing.endSeconds,
    sourceDuration,
    minLen: minSeconds,
    maxLen: maxSeconds,
    transcriptWindow: existing.transcriptText || (video ? collectTranscriptForWindow(video.segments, existing.startSeconds, existing.endSeconds) : ''),
    currentHook: existing.hookText,
    campaign,
    glossary,
  });

  if (!ai.ok) {
    return {
      clip: existing,
      usedAi: ai.usedAi,
      usedVision: false,
      modelUsed: ai.modelUsed,
      keptExisting: true,
      notes: `Kept current clip settings untouched: ${ai.errorNote}`,
    };
  }

  const rawNextStart = ai.startSeconds ?? existing.startSeconds;
  const rawNextEnd = ai.endSeconds ?? existing.endSeconds;
  const snapped = await refineClipBoundaries({
    startSeconds: rawNextStart,
    endSeconds: rawNextEnd,
    sourceDuration,
    segments: video?.segments,
    ffmpegPath: hasLocalFile ? settings.ffmpegPath : undefined,
    inputPath: hasLocalFile ? resolvedInput : undefined,
    minDurationSeconds: Math.min(minSeconds, Math.max(2, Math.floor(sourceDuration))),
    maxDurationSeconds: maxSeconds,
  });
  const nextStart = snapped.startSeconds;
  const nextEnd = snapped.endSeconds;

  const baseTranscript =
    ai.correctedTranscript ||
    (video ? collectTranscriptForWindow(video.segments, nextStart, nextEnd) : '') ||
    existing.transcriptText;
  const nextTranscript = applyTranscriptCorrections(
    baseTranscript,
    glossary,
    campaign?.correctionsDictionary
  );

  const keepAdv = Boolean(options?.keepAdvancedEdits);
  const suggestedHookNote =
    ai.hookText && ai.hookText !== existing.hookText
      ? ` Suggested hook banner (optional in Advanced edits): "${ai.hookText}".`
      : '';

  const updated = updateClip(existing.id, {
    title: ai.title || existing.title,
    startSeconds: nextStart,
    endSeconds: nextEnd,
    transcriptText: nextTranscript,
    captionStyle: keepAdv ? existing.captionStyle : 'bold-bottom',
    captionsEnabled: keepAdv ? existing.captionsEnabled : true,
    cropFocus: ai.cropFocus || existing.cropFocus,
    hookText: keepAdv ? existing.hookText : '',
    postCaption: ai.postCaption || existing.postCaption,
    zoomMode: keepAdv ? existing.zoomMode : 'none',
    trimSilence: keepAdv ? existing.trimSilence : false,
    layoutMode: keepAdv ? existing.layoutMode : 'single',
    loudnessNormalize: keepAdv ? existing.loudnessNormalize : true,
    overlayAssetPath: keepAdv ? existing.overlayAssetPath : getRequiredLogoOverlayPath(campaign),
    keyMomentStart: keepAdv ? existing.keyMomentStart : null,
    keyMomentEnd: keepAdv ? existing.keyMomentEnd : null,
    keyMomentSlowMo: keepAdv ? existing.keyMomentSlowMo : 1,
    keyMomentZoom: keepAdv ? existing.keyMomentZoom : false,
    zoomCenterX: keepAdv ? existing.zoomCenterX : 0.5,
    zoomCenterY: keepAdv ? existing.zoomCenterY : 0.5,
  });

  if (!updated) {
    throw new Error('Failed to save Auto-Edit changes.');
  }

  return {
    clip: updated,
    usedAi: true,
    usedVision: ai.usedVision,
    modelUsed: ai.modelUsed,
    keptExisting: false,
    notes: `Auto-Edited Clean Edit with ${ai.modelUsed} (${updated.startSeconds.toFixed(1)}s–${updated.endSeconds.toFixed(1)}s, crop: ${updated.cropFocus}, bold-bottom captions, -14 LUFS loudness normalization, zoom: none, silence trimming: off).${suggestedHookNote}`,
  };
}

function scoreClipHookForOrder(clip: Clip): number {
  const hook = (clip.hookText || clip.title || '').trim();
  let score = hook.length >= 12 ? 3 : 1;
  if (/[?!]/.test(hook)) score += 1.5;
  if (/\b(why|how|watch|never|secret|insane|wait|stop|crazy|first|best)\b/i.test(hook)) score += 1.5;
  if (clip.keyMomentZoom || clip.keyMomentSlowMo < 1) score += 1.2;
  if (clip.status === 'ready') score += 0.8;
  const dur = Math.max(1, clip.endSeconds - clip.startSeconds);
  if (dur >= 18 && dur <= 45) score += 0.8;
  return score;
}

export function buildPostingPackForClips(
  clips: Clip[],
  campaign: Campaign | null
): PostingPackResult {
  if (clips.some((c) => Boolean(c.transcriptIsMock))) {
    throw new Error(
      'Mock transcripts are preview-only and cannot be included in a Posting Pack. Switch to Local faster-whisper and transcribe real audio first.'
    );
  }
  const requiredTags: string[] = [];
  for (const rule of campaign?.rules ?? []) {
    for (const m of rule.ruleText.matchAll(/#[A-Za-z0-9_]+|@[A-Za-z0-9_]+/g)) {
      if (!requiredTags.includes(m[0])) requiredTags.push(m[0]);
    }
  }
  const campaignSlug = (campaign?.name || '')
    .replace(/[^A-Za-z0-9]+/g, '')
    .slice(0, 24);
  if (campaignSlug && !requiredTags.some((t) => t.toLowerCase() === `#${campaignSlug.toLowerCase()}`)) {
    requiredTags.push(`#${campaignSlug}`);
  }
  const defaultTags = ['#clips', '#fyp', '#viral'];
  for (const dt of defaultTags) {
    if (requiredTags.length >= 7) break;
    if (!requiredTags.includes(dt)) requiredTags.push(dt);
  }
  const hashtagsLine = requiredTags.slice(0, 7).join(' ');

  const ordered = [...clips].sort((a, b) => scoreClipHookForOrder(b) - scoreClipHookForOrder(a));
  const items: PostingPackItem[] = ordered.map((clip, idx) => {
    const captionBase =
      clip.postCaption.trim() ||
      buildFallbackPostCaption(campaign, clip.hookText, clip.transcriptText);
    const captionWithTags = captionBase;
    return {
      clipId: clip.id,
      orderIndex: idx + 1,
      title: clip.title,
      hookText: clip.hookText || clip.title,
      caption: captionWithTags,
      hashtags: hashtagsLine,
      durationSeconds: Math.round(Math.max(1, clip.endSeconds - clip.startSeconds) * 10) / 10,
      outputFilePath: clip.outputFilePath || '',
    };
  });

  const campaignTitle = campaign?.name || clips[0]?.campaignName || 'Campaign';
  const orderList = items.map((it) => `#${it.orderIndex} ${it.title}`).join(' -> ');
  const formattedBlocks = items.map((it) =>
    [
      `Clip ${it.orderIndex}: ${it.title} (${it.durationSeconds}s)`,
      `Hook: ${it.hookText}`,
      `Caption: ${it.caption}`,
      `Hashtags: ${it.hashtags}`,
      it.outputFilePath ? `File: ${it.outputFilePath}` : 'File: (not exported yet)',
    ].join('\n')
  );

  return {
    campaignName: campaignTitle,
    suggestedOrderNote:
      items.length > 1
        ? `Suggested posting order (strongest hook first, space posts out): ${orderList}`
        : 'Ready-to-post copy for your selected clip.',
    items,
    formattedText: [
      `${campaignTitle} — Posting Pack (${items.length} clips)`,
      items.length > 1 ? `Suggested Order: ${orderList}` : '',
      '',
      ...formattedBlocks.flatMap((b) => [b, '']),
    ]
      .filter((line, i, arr) => !(line === '' && i > 0 && arr[i - 1] === ''))
      .join('\n')
      .trim(),
  };
}
