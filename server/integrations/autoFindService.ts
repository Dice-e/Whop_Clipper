import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  AutoFindCandidate,
  AutoFindJobStatus,
  Campaign,
  ResolvedVideoType,
  SourceVideo,
  TranscriptSegmentSuggestion,
  TranscriptWordTiming,
  VideoTypeOption,
} from '../../src/types/clipper.ts';
import { getCampaignById, getSourceVideoById, saveSourceVideoTranscript } from '../db.ts';
import { getMediaServices } from '../media/index.ts';
import {
  extractSampleFrames,
  inspectLocalMediaFile,
  scanAudioLoudnessPeaks,
} from '../media/localCliAdapter.ts';
import { getPublicLocalSettings } from '../settings.ts';
import {
  applyTranscriptCorrections,
  dedupeTermsCsv,
  extractCampaignGlossary,
  parseCampaignLengthBounds,
} from './autoEditService.ts';
import { refineClipBoundaries } from './boundaryService.ts';
import {
  callOllamaChatJson,
  checkOllamaStatus,
  checkOllamaVisionSupport,
} from './ollamaAi.ts';

interface InternalAutoFindJob {
  snapshot: AutoFindJobStatus;
  controller: AbortController;
  startedMs: number;
  finishedMs: number | null;
}

const jobs = new Map<string, InternalAutoFindJob>();

function pruneOldJobs(): void {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [id, job] of jobs.entries()) {
    if (job.finishedMs && job.finishedMs < cutoff) {
      jobs.delete(id);
    }
  }
}

export function getAutoFindJob(jobId: string): AutoFindJobStatus | null {
  const entry = jobs.get(jobId);
  return entry ? { ...entry.snapshot, candidates: [...entry.snapshot.candidates] } : null;
}

export function listAutoFindJobs(): AutoFindJobStatus[] {
  pruneOldJobs();
  return [...jobs.values()]
    .sort((a, b) => b.startedMs - a.startedMs)
    .map((entry) => ({
      ...entry.snapshot,
      candidates: [...entry.snapshot.candidates],
    }));
}

export function cancelAutoFindJob(jobId: string): AutoFindJobStatus | null {
  const entry = jobs.get(jobId);
  if (!entry) return null;
  if (entry.snapshot.status === 'running') {
    entry.controller.abort(new Error('Cancelled by user'));
    entry.snapshot.status = 'cancelled';
    entry.snapshot.phase = 'Cancelled';
    entry.snapshot.etaSeconds = 0;
    entry.snapshot.notes = 'Auto-Find Clips cancelled. Temporary frames cleaned up.';
    entry.finishedMs = Date.now();
  }
  return getAutoFindJob(jobId);
}

function clampWords(raw: string, maxWords: number, maxChars: number): string {
  const clean = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const words = clean.split(' ').slice(0, maxWords);
  let out = words.join(' ');
  if (out.length > maxChars) {
    out = out.slice(0, maxChars).trim();
  }
  return out;
}

function clampHook(raw: string): string {
  const clean = raw.replace(/[\r\n\t"']+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= 40) return clean;
  const sliced = clean.slice(0, 40);
  const lastSpace = sliced.lastIndexOf(' ');
  return (lastSpace >= 18 ? sliced.slice(0, lastSpace) : sliced).trim();
}

export interface SentenceUnit {
  text: string;
  startSeconds: number;
  endSeconds: number;
}

/**
 * Breaks the ENTIRE transcript into sentence units with start/end timestamps,
 * using Whisper word timings when available and proportional character offsets otherwise.
 */
export function buildSentenceUnits(segments: TranscriptSegmentSuggestion[]): SentenceUnit[] {
  const units: SentenceUnit[] = [];

  for (const seg of segments) {
    const words = Array.isArray(seg.words) ? seg.words.filter((w) => w.word && w.word.trim()) : [];
    if (words.length > 0) {
      let buf: TranscriptWordTiming[] = [];
      const flushBuf = () => {
        if (buf.length === 0) return;
        const text = buf.map((w) => w.word.trim()).join(' ').trim();
        if (text) {
          units.push({
            text,
            startSeconds: Math.round(buf[0].start * 10) / 10,
            endSeconds: Math.round(buf[buf.length - 1].end * 10) / 10,
          });
        }
        buf = [];
      };

      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const prev = buf[buf.length - 1];
        if (prev && w.start - prev.end > 1.35 && buf.length >= 4) {
          flushBuf();
        }
        buf.push(w);
        const endsSentence = /[.!?]["')\]]*$/.test(w.word.trim());
        if (endsSentence && buf.length >= 3) {
          flushBuf();
        } else if (buf.length >= 28) {
          flushBuf();
        }
      }
      flushBuf();
      continue;
    }

    const rawText = (seg.transcript || '').replace(/\s+/g, ' ').trim();
    if (!rawText) continue;
    const parts = rawText
      .split(/(?<=[.!?])\s+/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length <= 1) {
      units.push({
        text: rawText,
        startSeconds: Math.round(seg.startSeconds * 10) / 10,
        endSeconds: Math.round(seg.endSeconds * 10) / 10,
      });
      continue;
    }

    const totalChars = Math.max(1, parts.reduce((acc, p) => acc + p.length, 0));
    const span = Math.max(0.5, seg.endSeconds - seg.startSeconds);
    let cursorChars = 0;
    for (const part of parts) {
      const start = seg.startSeconds + (cursorChars / totalChars) * span;
      cursorChars += part.length;
      const end = seg.startSeconds + (cursorChars / totalChars) * span;
      units.push({
        text: part,
        startSeconds: Math.round(start * 10) / 10,
        endSeconds: Math.round(Math.max(start + 0.4, end) * 10) / 10,
      });
    }
  }

  return units;
}

function collectTranscriptInRange(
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
  const overlapping = segments.filter((s) => s.endSeconds >= startSeconds && s.startSeconds <= endSeconds);
  return overlapping.map((s) => s.transcript.trim()).filter(Boolean).join(' ').trim();
}

export interface EditorialScoreBreakdown {
  score: number;
  reason: string;
  notes: string[];
}

/**
 * Evaluates a transcript candidate against editorial short-form rules (Phase 3.1):
 * standalone sense, hook in first 3s, one idea coherence, natural sentence endings,
 * campaign length bounds, and avoiding long dead-space gaps without payoff.
 */
export function evaluateEditorialCandidate(params: {
  text: string;
  startSeconds: number;
  endSeconds: number;
  minSeconds: number;
  maxSeconds: number;
  campaignKeywords: string[];
  longestSilenceGapSeconds?: number;
  hasLoudnessPeakInWindow?: boolean;
}): EditorialScoreBreakdown {
  const trimmed = params.text.trim();
  const words = trimmed.split(/\s+/).filter(Boolean);
  const duration = Math.max(1, params.endSeconds - params.startSeconds);
  const notes: string[] = [];

  if (words.length < 6) {
    return { score: 2.0, reason: 'Very little spoken dialogue', notes: ['short_speech'] };
  }

  let score = 4.5;

  // 1. Standalone opening check (penalize orphan pronouns / conjunction starts)
  const lowerStart = trimmed.toLowerCase();
  const badOpenerMatch =
    /^(and|but|so|or|because|however|then|also|meanwhile|anyway|furthermore|therefore|which|these|those|they|them|he|she|it|this|that)\b/i.exec(
      lowerStart
    );
  const selfResolvedPronoun = /^(this is|that is|it is|they are|this was)\s+(why|how|what|when|the)/i.test(
    lowerStart
  );
  if (badOpenerMatch && !selfResolvedPronoun) {
    score -= 1.6;
    notes.push(`contextless opener ("${badOpenerMatch[1]}")`);
  }

  // 2. Hook in first 3 seconds (~first 10 words)
  const openingSnippet = words.slice(0, 10).join(' ');
  const hookSignals =
    openingSnippet.match(
      /\b(why|how|what|never|always|secret|mistake|wait|stop|crazy|first|only|nobody|truth|problem|listen|watch|imagine|\d+)\b|\?/gi
    ) ?? [];
  if (hookSignals.length >= 1) {
    score += 1.2;
    notes.push('strong opening hook');
  } else {
    score -= 0.4;
  }

  // 3 & 4. Natural complete-sentence ending (penalize mid-thought / dangling endings)
  const endsCleanly = /[.!?]["')\]]*$/.test(trimmed);
  const danglingEnding = /\b(and|or|but|so|because|if|when|with|to|the|a|an|for|of|in|on|that|who|which)$/i.test(
    trimmed.replace(/[.!?]+$/, '')
  );
  if (endsCleanly && !danglingEnding) {
    score += 0.9;
  } else {
    score -= 1.5;
    notes.push('incomplete trailing thought');
  }

  // 5. Length within campaign bounds
  if (duration >= params.minSeconds && duration <= params.maxSeconds) {
    score += 1.1;
  } else if (duration >= params.minSeconds * 0.7 && duration <= params.maxSeconds * 1.2) {
    score += 0.3;
  } else {
    score -= 1.1;
    notes.push(`length ${Math.round(duration)}s outside ${params.minSeconds}-${params.maxSeconds}s`);
  }

  // 6. Speech-free dead-space penalty unless backed by an audio peak
  if ((params.longestSilenceGapSeconds ?? 0) > 6 && !params.hasLoudnessPeakInWindow) {
    score -= 1.2;
    notes.push('long speech gap without payoff');
  }

  // Substantive editorial cues (story, opinion, surprise, actionable tip, campaign relevance)
  const opinionHits = (
    trimmed.match(
      /\b(unpopular|honestly|truth|wrong|mistake|disagree|believe|problem|nobody|everyone|secret|actually|biggest|worst|best)\b/gi
    ) ?? []
  ).length;
  const storyHits = (
    trimmed.match(/\b(when i|one day|remember|happened|story|suddenly|turned out|realized|asked me|told me)\b/gi) ??
    []
  ).length;
  const tipHits = (
    trimmed.match(/\b(how to|step|tip|trick|rule|instead|avoid|make sure|here is|first|second|why you)\b/gi) ?? []
  ).length;
  const surpriseHits = (
    trimmed.match(/\b(wait|what|crazy|insane|shocking|weird|turns out|surprised|no way|\?)\b/gi) ?? []
  ).length;
  const keywordHits = params.campaignKeywords.reduce(
    (acc, kw) => (kw.length >= 3 && trimmed.toLowerCase().includes(kw) ? acc + 1 : acc),
    0
  );

  score += Math.min(2.6, opinionHits * 0.6 + storyHits * 0.8 + tipHits * 0.6 + surpriseHits * 0.55 + keywordHits * 0.45);
  if (params.hasLoudnessPeakInWindow) {
    score += 0.5;
  }

  const clamped = Math.round(Math.min(9.8, Math.max(1.0, score)) * 10) / 10;
  let reason = 'Self-contained moment with clear hook and natural end';
  if (storyHits > 0) reason = 'Self-contained story beat ending on complete thought';
  else if (opinionHits > 0) reason = 'Strong opinion opening cleanly within campaign length';
  else if (tipHits > 0) reason = 'Actionable tip starting cleanly and wrapping one idea';
  else if (surpriseHits > 0) reason = 'High-interest reaction or surprise beat';
  if (badOpenerMatch && !selfResolvedPronoun) {
    reason = 'Solid insight (check opening phrase for standalone context)';
  }

  return { score: clamped, reason, notes };
}

function buildCandidateTitle(text: string, fallback: string): string {
  const clean = text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  const firstSentence = clean.split(/[.!?]/)[0]?.trim() || clean;
  if (firstSentence.length <= 54) return firstSentence;
  const cut = firstSentence.slice(0, 54);
  const sp = cut.lastIndexOf(' ');
  return `${(sp >= 24 ? cut.slice(0, sp) : cut).trim()}...`;
}

export function buildTranscriptWindows(
  units: SentenceUnit[],
  durationSeconds: number,
  campaignKeywords: string[],
  minSeconds = 25,
  maxSeconds = 45
): Array<{
  startSeconds: number;
  endSeconds: number;
  text: string;
  baseScore: number;
  reason: string;
  selectionNotes: string[];
}> {
  const windows: Array<{
    startSeconds: number;
    endSeconds: number;
    text: string;
    baseScore: number;
    reason: string;
    selectionNotes: string[];
  }> = [];

  // Campaign minSeconds is a hard lower bound regardless of source video duration.
  const roundedMinSeconds = Math.round(minSeconds * 100) / 100;
  const roundedMaxSeconds = Math.round(maxSeconds * 100) / 100;

  for (let i = 0; i < units.length; i++) {
    const start = units[i].startSeconds;
    let end = units[i].endSeconds;
    const parts: string[] = [units[i].text];
    let longestGap = 0;
    let j = i + 1;

    while (j < units.length && end - start < minSeconds) {
      if (units[j].endSeconds - start > maxSeconds && parts.length >= 1) break;
      const gap = Math.max(0, units[j].startSeconds - end);
      if (gap > 4.5) break; // avoid chaining unrelated separated scenes
      longestGap = Math.max(longestGap, gap);
      parts.push(units[j].text);
      end = units[j].endSeconds;
      j += 1;
    }

    const idealMid = Math.min(maxSeconds, Math.round((minSeconds + maxSeconds) / 2));
    while (j < units.length && end - start < idealMid && parts.length < 7) {
      if (units[j].endSeconds - start > maxSeconds) break;
      const gap = Math.max(0, units[j].startSeconds - end);
      if (gap > 3.0) break;
      longestGap = Math.max(longestGap, gap);
      parts.push(units[j].text);
      end = units[j].endSeconds;
      j += 1;
    }

    const paddedStart = Math.max(0, start - 0.4);
    const paddedEnd = durationSeconds > 0 ? Math.min(durationSeconds, end + 0.35) : end + 0.35;
    const snappedStart = Math.round(paddedStart * 10) / 10;
    const snappedEnd = Math.round(paddedEnd * 10) / 10;
    const spanSeconds = Math.round((snappedEnd - snappedStart) * 100) / 100;
    if (spanSeconds < roundedMinSeconds || spanSeconds > roundedMaxSeconds) continue;
    const text = parts.join(' ').replace(/\s+/g, ' ').trim();
    const evaluation = evaluateEditorialCandidate({
      text,
      startSeconds: snappedStart,
      endSeconds: snappedEnd,
      minSeconds,
      maxSeconds,
      campaignKeywords,
      longestSilenceGapSeconds: longestGap,
    });
    windows.push({
      startSeconds: snappedStart,
      endSeconds: snappedEnd,
      text,
      baseScore: evaluation.score,
      reason: evaluation.reason,
      selectionNotes: evaluation.notes,
    });

    // Advance by at least 1-2 units so we inspect varied openings without stalling
    i += Math.max(1, Math.floor((j - i) / 2) - 1);
  }

  return windows;
}

export function selectNonOverlapping<T extends { startSeconds: number; endSeconds: number; score: number }>(
  items: T[],
  maxCount: number,
  durationSeconds: number
): T[] {
  const chosen: T[] = [];
  const overlaps = (item: T) =>
    chosen.some((c) => item.startSeconds < c.endSeconds && item.endSeconds > c.startSeconds);

  // Spread across time slices first for long videos, then fill remaining up to maxCount.
  const sliceCount = durationSeconds > 300 ? Math.min(10, Math.max(2, Math.floor(durationSeconds / 180))) : 1;
  const sliceSpan = Math.max(1, durationSeconds) / sliceCount;

  for (let s = 0; s < sliceCount && chosen.length < maxCount; s++) {
    const sMin = s * sliceSpan;
    const sMax = (s + 1) * sliceSpan;
    const bestInSlice = items
      .filter((it) => it.startSeconds >= sMin && it.startSeconds < sMax)
      .sort((a, b) => b.score - a.score);
    for (const candidate of bestInSlice) {
      if (!overlaps(candidate)) {
        chosen.push(candidate);
        break;
      }
    }
  }

  const sorted = [...items].sort((a, b) => b.score - a.score);
  for (const candidate of sorted) {
    if (chosen.length >= maxCount) break;
    if (!overlaps(candidate)) {
      chosen.push(candidate);
    }
  }

  return chosen;
}

function inferVideoTypeHeuristic(
  campaign: Campaign | null,
  segments: TranscriptSegmentSuggestion[],
  hasAudio: boolean
): ResolvedVideoType {
  const textPool = [
    campaign?.name || '',
    ...(campaign?.rules.map((r) => r.ruleText) || []),
    ...segments.slice(0, 12).map((s) => s.transcript),
  ]
    .join(' ')
    .toLowerCase();

  const sportsMatches = (
    textPool.match(
      /\b(sport|sports|game|match|tournament|goal|score|points|rally|serve|win|player|athlete|team|championship|pickleball|popdarts|tennis|basketball|football|soccer|baseball|golf|hockey|highlights|play)\b/g
    ) ?? []
  ).length;
  const gamingMatches = (
    textPool.match(
      /\b(gaming|stream|streamer|twitch|gameplay|boss|clutch|lobby|ranked|fps|kill|respawn|minecraft|fortnite|valorant|cod|warzone|roblox|esports)\b/g
    ) ?? []
  ).length;
  const talkingMatches = (
    textPool.match(
      /\b(podcast|interview|guest|host|episode|talk|conversation|debate|advice|story|creator|founder|question)\b/g
    ) ?? []
  ).length;

  const totalSpeechWords = segments.reduce(
    (sum, s) => sum + s.transcript.trim().split(/\s+/).filter(Boolean).length,
    0
  );

  if (gamingMatches >= 2 && gamingMatches >= sportsMatches) return 'gaming';
  if (sportsMatches >= 2) return 'sports';
  if (talkingMatches >= 2 || totalSpeechWords > 140) return 'talking';
  if (!hasAudio || totalSpeechWords < 25) return 'sports';
  return 'other';
}

function buildFallbackHookFromText(text: string, label: string): string {
  if (text.trim()) {
    const firstSentence = text.split(/[.!?]/)[0]?.trim() || text.trim();
    return clampHook(firstSentence) || label;
  }
  return clampHook(label);
}

function formatVisionRubric(videoType: ResolvedVideoType): string {
  switch (videoType) {
    case 'sports':
      return 'Score high (7-10) for decisive action, points, catches, misses, reactions, momentum swings, or clear highlights.';
    case 'gaming':
      return 'Score high (7-10) for clutch plays, intense action, fails, funny surprises, or strong streamer reactions.';
    case 'talking':
      return 'Score high (7-10) for strong opinions, compelling stories, surprises, useful tips, or expressive delivery.';
    case 'other':
    default:
      return 'Score high (7-10) for visually clear, surprising, funny, or useful moments.';
  }
}

export async function snapAndFilterAutoFindCandidates(params: {
  baseCandidates: AutoFindCandidate[];
  totalDuration: number;
  segments: TranscriptSegmentSuggestion[];
  minDurationSeconds: number;
  maxDurationSeconds: number;
  ffmpegPath?: string;
  inputPath?: string;
  signal?: AbortSignal;
}): Promise<AutoFindCandidate[]> {
  const sortedPool = [...params.baseCandidates].sort(
    (a, b) => b.score - a.score || a.startSeconds - b.startSeconds
  );
  const unitsForSnap = buildSentenceUnits(params.segments);
  const validCandidates: AutoFindCandidate[] = [];
  const batchSize = 12;

  for (let offset = 0; offset < sortedPool.length; offset += batchSize) {
    if (params.signal?.aborted) throw new Error('Cancelled');
    const batch = sortedPool.slice(offset, offset + batchSize);
    const snappedBatch = await Promise.all(
      batch.map(async (cand) => {
        const snapped = await refineClipBoundaries({
          startSeconds: cand.startSeconds,
          endSeconds: cand.endSeconds,
          sourceDuration: params.totalDuration,
          segments: params.segments,
          sentenceUnits: unitsForSnap,
          ffmpegPath: params.ffmpegPath,
          inputPath: params.inputPath,
          minDurationSeconds: params.minDurationSeconds,
          maxDurationSeconds: params.maxDurationSeconds,
        });
        return {
          ...cand,
          startSeconds: snapped.startSeconds,
          endSeconds: snapped.endSeconds,
          scoreIsEstimated: true,
        };
      })
    );

    for (const c of snappedBatch) {
      const span = Math.round((c.endSeconds - c.startSeconds) * 100) / 100;
      if (span >= params.minDurationSeconds && span <= params.maxDurationSeconds) {
        validCandidates.push(c);
      }
    }

    const nonOverlappingSoFar = selectNonOverlapping(
      validCandidates,
      10,
      Math.max(1, params.totalDuration)
    );
    if (nonOverlappingSoFar.length >= 10) {
      break;
    }
  }

  if (validCandidates.length === 0) return [];
  return selectNonOverlapping(validCandidates, 10, Math.max(1, params.totalDuration))
    .sort((a, b) => b.score - a.score || a.startSeconds - b.startSeconds)
    .slice(0, 10);
}

async function runAutoFindPipeline(
  job: InternalAutoFindJob,
  video: SourceVideo,
  campaign: Campaign | null,
  videoTypeRequested: VideoTypeOption
): Promise<void> {
  const { snapshot, controller } = job;
  const signal = controller.signal;
  const settings = getPublicLocalSettings();
  const isLocalMedia = settings.mediaMode === 'local';
  const resolvedInput = video.filePath ? path.resolve(video.filePath) : '';
  const hasLocalFile = Boolean(isLocalMedia && resolvedInput && fs.existsSync(resolvedInput));

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `whop-clipper-af-${snapshot.jobId}-`));

  try {
    if (signal.aborted) throw new Error('Cancelled');

    snapshot.phase = 'Checking local AI & media streams...';
    const lastSegEnd = video.segments.reduce((m, s) => Math.max(m, Number(s.endSeconds) || 0), 0);
    const mediaInfo = hasLocalFile
      ? await inspectLocalMediaFile(settings.ffmpegPath, resolvedInput)
      : {
          fps: video.fps,
          durationSeconds: video.durationSeconds,
          width: video.width,
          height: video.height,
          isHdr: false,
          audioStreamSpecifier: hasLocalFile ? null : 'mock:0',
        };

    const totalDuration = Math.max(0, mediaInfo.durationSeconds ?? video.durationSeconds ?? lastSegEnd);

    const ollamaStatus = await checkOllamaStatus();
    const modelUsed = ollamaStatus.online ? ollamaStatus.selectedModel : '';
    const hasVision =
      Boolean(ollamaStatus.online && modelUsed) &&
      (await checkOllamaVisionSupport(ollamaStatus.baseUrl, modelUsed));

    snapshot.modelUsed = modelUsed;
    snapshot.usedAi = Boolean(ollamaStatus.online && modelUsed);
    snapshot.usedVision = Boolean(hasVision && hasLocalFile);
    let aiScoringRan = false;

    // Ensure we have whatever transcript exists or transcribe if needed for Auto/Talking/Other
    let currentVideo = video;
    const mightNeedSpeech = videoTypeRequested === 'auto' || videoTypeRequested === 'talking' || videoTypeRequested === 'other';

    if (
      currentVideo.segments.length === 0 &&
      mightNeedSpeech &&
      mediaInfo.audioStreamSpecifier
    ) {
      if (signal.aborted) throw new Error('Cancelled');
      snapshot.phase = 'Transcribing spoken audio with faster-whisper...';
      try {
        const { transcriber } = getMediaServices();
        const termsJargon = dedupeTermsCsv(campaign?.termsJargon, currentVideo.termsJargon);
        const glossaryTerms = extractCampaignGlossary(
          campaign
            ? {
                name: campaign.name,
                termsJargon,
                rules: campaign.rules,
              }
            : termsJargon
              ? { termsJargon }
              : null
        );
        const tr = await transcriber.transcribeAndSuggestSegments({
          audioOrVideoPath: resolvedInput || currentVideo.fileName,
          model: settings.whisperModel,
          preferredDevice: settings.whisperDevice,
          durationHintSeconds: totalDuration > 0 ? totalDuration : undefined,
          terms: glossaryTerms,
          termsJargon,
          videoType: videoTypeRequested,
          cacheDir: settings.whisperCacheDir,
        });
        const cleanedSegments = tr.segments.map((seg) => ({
          ...seg,
          transcript: applyTranscriptCorrections(
            seg.transcript,
            glossaryTerms,
            campaign?.correctionsDictionary
          ),
        }));
        const saved = saveSourceVideoTranscript(
          currentVideo.id,
          cleanedSegments,
          tr.deviceUsed,
          tr.adapter,
          undefined,
          tr.isMock
        );
        if (saved) currentVideo = saved;
      } catch {
        // Silent/non-speech videos or missing whisper should not block Auto-Find Clips
      }
    }

    // Item 5: Refuse to generate real candidates from a mock transcript (preview only)
    const hasMockTranscript =
      Boolean(currentVideo.transcriptIsMock) ||
      currentVideo.transcribedDevice.toLowerCase() === 'mock' ||
      currentVideo.segments.some((s) => Boolean(s.isMock));
    if (hasMockTranscript) {
      snapshot.candidates = [];
      snapshot.isPreviewOnly = true;
      snapshot.usedAi = false;
      snapshot.usedVision = false;
      snapshot.status = 'completed';
      snapshot.phase = 'Done';
      snapshot.etaSeconds = 0;
      snapshot.notes =
        'Mock transcript (preview only): Auto-Find refuses to generate real clip candidates from simulated mock segments. Transcribe locally with faster-whisper first.';
      return;
    }

    if (signal.aborted) throw new Error('Cancelled');

    // Step 1: Resolve videoType
    let resolvedType: ResolvedVideoType =
      videoTypeRequested === 'auto'
        ? inferVideoTypeHeuristic(campaign, currentVideo.segments, Boolean(mediaInfo.audioStreamSpecifier))
        : videoTypeRequested;

    if (videoTypeRequested === 'auto' && ollamaStatus.online && modelUsed) {
      snapshot.phase = 'Detecting video type from brief, transcript & frames...';
      let sampleFramesB64: string[] = [];
      if (hasVision && hasLocalFile) {
        const detectTimestamps = [0.15, 0.45, 0.75].map((r) => Math.max(0.5, totalDuration * r));
        const detectDir = path.join(tempRoot, 'detect');
        const files = await extractSampleFrames(
          settings.ffmpegPath,
          resolvedInput,
          detectTimestamps,
          detectDir,
          mediaInfo.isHdr,
          432,
          signal
        );
        sampleFramesB64 = files.map((f) => fs.readFileSync(f).toString('base64'));
      }

      const transcriptSample = currentVideo.segments
        .filter((_, idx) => idx % Math.max(1, Math.floor(currentVideo.segments.length / 8)) === 0)
        .slice(0, 8)
        .map((s) => s.transcript.slice(0, 140))
        .join(' | ');

      const typeRes = await callOllamaChatJson<{ videoType?: string }>({
        baseUrl: ollamaStatus.baseUrl,
        model: modelUsed,
        system:
          'Classify the video type into one of: "sports", "talking", "gaming", "other". Reply strictly in JSON: {"videoType":"sports|talking|gaming|other"}.',
        user: JSON.stringify({
          campaignName: campaign?.name || '',
          campaignRules: (campaign?.rules ?? []).slice(0, 6).map((r) => r.ruleText),
          transcriptOverview: transcriptSample.slice(0, 1000),
          hasAudio: Boolean(mediaInfo.audioStreamSpecifier),
        }),
        imagesBase64: sampleFramesB64.length > 0 ? sampleFramesB64 : undefined,
        numCtx: 8192,
        timeoutMs: 25000,
        signal,
      });

      if (typeRes.ok) {
        const picked = String(typeRes.data.videoType || '').trim().toLowerCase();
        if (picked === 'sports' || picked === 'talking' || picked === 'gaming' || picked === 'other') {
          resolvedType = picked;
        }
      }
    }

    snapshot.resolvedVideoType = resolvedType;
    if (signal.aborted) throw new Error('Cancelled');

    // Step 2: Gather up to 30 non-overlapping candidates across the whole video
    const campaignKeywords = [
      ...(campaign?.name.toLowerCase().split(/\W+/) ?? []),
      ...(campaign?.termsJargon?.toLowerCase().split(/\W+/) ?? []),
      ...(campaign?.rules.flatMap((r) => r.ruleText.toLowerCase().split(/\W+/)) ?? []),
    ].filter((w) => w.length >= 4);
    const { minSeconds: targetMinSeconds, maxSeconds: targetMaxSeconds } = parseCampaignLengthBounds(
      campaign?.rules.map((r) => r.ruleText) ?? []
    );

    let baseCandidates: AutoFindCandidate[] = [];

    if (resolvedType === 'sports' || resolvedType === 'gaming') {
      if (hasLocalFile && mediaInfo.audioStreamSpecifier) {
        snapshot.phase = `Scanning loudness peaks across ${Math.round(totalDuration)}s audio...`;
        const peaks = await scanAudioLoudnessPeaks(
          settings.ffmpegPath,
          resolvedInput,
          mediaInfo.audioStreamSpecifier,
          totalDuration,
          30,
          signal,
          targetMinSeconds,
          targetMaxSeconds
        );
        baseCandidates = peaks.map((p, idx) => {
          const text = collectTranscriptInRange(currentVideo.segments, p.startSeconds, p.endSeconds);
          const hook = buildFallbackHookFromText(text, resolvedType === 'sports' ? 'Watch this play' : 'Watch this moment');
          return {
            id: `cand_${idx + 1}`,
            title: buildCandidateTitle(text, hook),
            startSeconds: p.startSeconds,
            endSeconds: p.endSeconds,
            score: p.score,
            scoreIsEstimated: true,
            reason: `Audio surge +${p.surgeDb.toFixed(1)}dB above surrounding baseline`,
            hook,
            transcriptText: text,
            loudnessDb: p.peakDb,
            source: 'loudness',
          };
        });
      }

      // Video without decodable audio or mock mode -> sample evenly across the whole video
      if (baseCandidates.length === 0) {
        const units = buildSentenceUnits(currentVideo.segments);
        const windows = buildTranscriptWindows(
          units,
          totalDuration,
          campaignKeywords,
          targetMinSeconds,
          targetMaxSeconds
        );
        if (windows.length > 0) {
          const picked = selectNonOverlapping(
            windows.map((w) => ({ ...w, score: w.baseScore })),
            30,
            totalDuration
          );
          baseCandidates = picked.map((w, idx) => ({
            id: `cand_${idx + 1}`,
            title: buildCandidateTitle(w.text, 'Key moment'),
            startSeconds: w.startSeconds,
            endSeconds: w.endSeconds,
            score: w.score,
            scoreIsEstimated: true,
            reason: w.reason,
            hook: buildFallbackHookFromText(w.text, 'Key moment'),
            transcriptText: w.text,
            loudnessDb: null,
            source: 'transcript',
            selectionNotes: w.selectionNotes,
          }));
        } else if (totalDuration >= targetMinSeconds) {
          const targetWinDur = Math.max(targetMinSeconds, Math.min(targetMaxSeconds, Math.round((targetMinSeconds + targetMaxSeconds) / 2)));
          const maxStart = Math.max(0, totalDuration - targetWinDur);
          const count = Math.min(30, Math.max(1, Math.floor(totalDuration / targetWinDur)));
          const step = count > 1 ? maxStart / (count - 1) : 0;
          baseCandidates = Array.from({ length: count }, (_, idx) => {
            const start = Math.round(Math.min(maxStart, idx * step) * 10) / 10;
            const end = Math.round(Math.min(totalDuration, start + targetWinDur) * 10) / 10;
            return {
              id: `cand_${idx + 1}`,
              title: `Visual window ${idx + 1}`,
              startSeconds: start,
              endSeconds: end,
              score: 5,
              scoreIsEstimated: true,
              reason: mediaInfo.audioStreamSpecifier
                ? 'Sampled window across timeline'
                : 'No audio track — visual window sample',
              hook: 'Key visual moment',
              transcriptText: '',
              loudnessDb: null,
              source: 'sampled' as const,
            };
          }).filter((c) => Math.round((c.endSeconds - c.startSeconds) * 100) / 100 >= targetMinSeconds);
        } else {
          baseCandidates = [];
        }
      }
    } else {
      // Talking & Other: evaluate ALL transcript segments in chunks against editorial tests, complete sentences only.
      const units = buildSentenceUnits(currentVideo.segments);
      const allWindows = buildTranscriptWindows(
        units,
        totalDuration,
        campaignKeywords,
        targetMinSeconds,
        targetMaxSeconds
      );

      if (allWindows.length > 0) {
        snapshot.phase = `Scanning ${allWindows.length} sentence windows across full transcript...`;
        const aiScores = new Map<number, { score: number; reason?: string; hook?: string }>();
        let transcriptJsonError = false;

        if (ollamaStatus.online && modelUsed) {
          aiScoringRan = true;
          const chunkSize = 10;
          for (let offset = 0; offset < allWindows.length; offset += chunkSize) {
            if (signal.aborted) throw new Error('Cancelled');
            const chunk = allWindows.slice(offset, offset + chunkSize);
            const res = await callOllamaChatJson<{
              picks?: Array<{ id?: number; score?: number; reason?: string; hook?: string }>;
            }>({
              baseUrl: ollamaStatus.baseUrl,
              model: modelUsed,
              system:
                `Evaluate each window against editorial short-form rules: standalone sense (no contextless openers), strong hook in first 3s, one clear idea, complete ending, target ${targetMinSeconds}-${targetMaxSeconds}s. Never invent quotes or stats. Reply strictly in JSON: {"picks":[{"id":0,"score":8.5,"reason":"one crisp sentence","hook":"under 40 chars"}]}.`,
              user: JSON.stringify({
                videoType: resolvedType,
                campaignName: campaign?.name || '',
                windows: chunk.map((w, localIdx) => ({
                  id: offset + localIdx,
                  start: w.startSeconds,
                  end: w.endSeconds,
                  duration: Math.round((w.endSeconds - w.startSeconds) * 10) / 10,
                  text: w.text.slice(0, 380),
                })),
              }),
              numCtx: 8192,
              timeoutMs: 35000,
              signal,
            });

            if (res.ok && Array.isArray(res.data.picks)) {
              for (const item of res.data.picks) {
                const idx = Number(item.id);
                const sc = Number(item.score);
                if (Number.isInteger(idx) && idx >= 0 && idx < allWindows.length && Number.isFinite(sc)) {
                  aiScores.set(idx, {
                    score: Math.max(0, Math.min(10, Math.round(sc * 10) / 10)),
                    reason: typeof item.reason === 'string' ? clampWords(item.reason, 14, 100) : undefined,
                    hook: typeof item.hook === 'string' ? clampHook(item.hook) : undefined,
                  });
                }
              }
            } else if (!res.ok) {
              transcriptJsonError = true;
            }
          }
        }

        const scoredWindows = allWindows.map((w, idx) => {
          const ai = aiScores.get(idx);
          return {
            startSeconds: w.startSeconds,
            endSeconds: w.endSeconds,
            text: w.text,
            score: ai ? ai.score : w.baseScore,
            reason: ai?.reason || w.reason,
            hook: ai?.hook || buildFallbackHookFromText(w.text, 'Key takeaway'),
            selectionNotes: w.selectionNotes,
          };
        });

        // Keep full ranked pool (spreading non-overlapping first, then preserving all scored windows)
        // so valid lower-ranked windows survive if top candidates snap out of campaign bounds.
        const selectedSpread = selectNonOverlapping(scoredWindows, 30, totalDuration);
        const spreadSet = new Set(selectedSpread);
        const orderedPool = [
          ...selectedSpread,
          ...scoredWindows
            .filter((w) => !spreadSet.has(w))
            .sort((a, b) => b.score - a.score || a.startSeconds - b.startSeconds),
        ];
        baseCandidates = orderedPool.map((w, idx) => ({
          id: `cand_${idx + 1}`,
          title: buildCandidateTitle(w.text, `Clip ${idx + 1}`),
          startSeconds: w.startSeconds,
          endSeconds: w.endSeconds,
          score: w.score,
          scoreIsEstimated: true,
          reason: w.reason,
          hook: w.hook,
          transcriptText: w.text,
          loudnessDb: null,
          source: 'transcript',
          selectionNotes: w.selectionNotes,
        }));

        if (transcriptJsonError && aiScores.size === 0) {
          snapshot.notes = 'Ollama returned invalid JSON on transcript chunks; kept deterministic editorial scores.';
        }
      } else if (hasLocalFile && mediaInfo.audioStreamSpecifier) {
        snapshot.phase = 'No speech detected — scanning audio loudness peaks...';
        const peaks = await scanAudioLoudnessPeaks(
          settings.ffmpegPath,
          resolvedInput,
          mediaInfo.audioStreamSpecifier,
          totalDuration,
          30,
          signal,
          targetMinSeconds,
          targetMaxSeconds
        );
        baseCandidates = peaks.map((p, idx) => ({
          id: `cand_${idx + 1}`,
          title: `Audio Peak ${idx + 1}`,
          startSeconds: p.startSeconds,
          endSeconds: p.endSeconds,
          score: p.score,
          scoreIsEstimated: true,
          reason: `Audio peak +${p.surgeDb.toFixed(1)}dB above baseline`,
          hook: 'Watch this moment',
          transcriptText: '',
          loudnessDb: p.peakDb,
          source: 'loudness',
        }));
      } else if (totalDuration >= targetMinSeconds) {
        const targetWinDur = Math.max(targetMinSeconds, Math.min(targetMaxSeconds, Math.round((targetMinSeconds + targetMaxSeconds) / 2)));
        const maxStart = Math.max(0, totalDuration - targetWinDur);
        const count = Math.min(30, Math.max(1, Math.floor(totalDuration / targetWinDur)));
        const step = count > 1 ? maxStart / (count - 1) : 0;
        baseCandidates = Array.from({ length: count }, (_, idx) => {
          const start = Math.round(Math.min(maxStart, idx * step) * 10) / 10;
          const end = Math.round(Math.min(totalDuration, start + targetWinDur) * 10) / 10;
          return {
            id: `cand_${idx + 1}`,
            title: `Timeline Sample ${idx + 1}`,
            startSeconds: start,
            endSeconds: end,
            score: 5,
            scoreIsEstimated: true,
            reason: 'Sampled timeline window',
            hook: 'Key moment',
            transcriptText: '',
            loudnessDb: null,
            source: 'sampled' as const,
          };
        }).filter((c) => Math.round((c.endSeconds - c.startSeconds) * 100) / 100 >= targetMinSeconds);
      } else {
        baseCandidates = [];
      }
    }

    if (signal.aborted) throw new Error('Cancelled');

    // Step 3: Score up to 30 candidates with 6 x 432px SDR frames via Ollama vision model
    const canRunVision = Boolean(ollamaStatus.online && modelUsed && hasVision && hasLocalFile);
    const visionPoolCount = Math.min(30, baseCandidates.length);
    snapshot.total = canRunVision ? visionPoolCount : baseCandidates.length;
    snapshot.processed = 0;

    let visionSuccessCount = 0;
    let visionFailureCount = 0;

    if (canRunVision && visionPoolCount > 0) {
      aiScoringRan = true;
      const loopStart = Date.now();
      for (let i = 0; i < visionPoolCount; i++) {
        if (signal.aborted) throw new Error('Cancelled');
        const cand = baseCandidates[i];
        snapshot.phase = `Scoring candidate ${i + 1}/${visionPoolCount} with ${modelUsed}...`;

        const candDir = path.join(tempRoot, `c_${i}`);
        const span = Math.max(1, cand.endSeconds - cand.startSeconds);
        const frameTimestamps = Array.from({ length: 6 }, (_, fIdx) =>
          Math.min(totalDuration - 0.1, cand.startSeconds + ((fIdx + 0.5) / 6) * span)
        );

        let framesB64: string[] = [];
        try {
          const frameFiles = await extractSampleFrames(
            settings.ffmpegPath,
            resolvedInput,
            frameTimestamps,
            candDir,
            mediaInfo.isHdr,
            432,
            signal
          );
          framesB64 = frameFiles.map((fp) => fs.readFileSync(fp).toString('base64'));
        } finally {
          fs.rmSync(candDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
        }

        if (signal.aborted) throw new Error('Cancelled');

        if (framesB64.length > 0) {
          const visionRes = await callOllamaChatJson<{
            score?: number;
            reason?: string;
            hook?: string;
          }>({
            baseUrl: ollamaStatus.baseUrl,
            model: modelUsed,
            system:
              `Review 6 frames from a ${resolvedType} video. ${formatVisionRubric(resolvedType)} NEVER invent scores, results, quotes, or discounts. Reply ONLY in short JSON: {"score":0-10,"reason":"under 10 words","hook":"under 40 chars describing only what is visible or said"}.`,
            user: JSON.stringify({
              videoType: resolvedType,
              startSeconds: cand.startSeconds,
              endSeconds: cand.endSeconds,
              transcript: cand.transcriptText.slice(0, 240),
            }),
            imagesBase64: framesB64,
            numCtx: 8192,
            timeoutMs: 45000,
            signal,
          });

          if (visionRes.ok) {
            const parsedScore = Number(visionRes.data.score);
            if (Number.isFinite(parsedScore)) {
              cand.score = Math.max(0, Math.min(10, Math.round(parsedScore * 10) / 10));
            }
            if (typeof visionRes.data.reason === 'string' && visionRes.data.reason.trim()) {
              const r = clampWords(visionRes.data.reason, 9, 65);
              if (r) cand.reason = r;
            }
            if (typeof visionRes.data.hook === 'string' && visionRes.data.hook.trim()) {
              const h = clampHook(visionRes.data.hook);
              if (h) cand.hook = h;
            }
            visionSuccessCount += 1;
          } else {
            visionFailureCount += 1;
          }
        }

        snapshot.processed = i + 1;
        const elapsedSec = (Date.now() - loopStart) / 1000;
        const avgPerCand = elapsedSec / snapshot.processed;
        snapshot.etaSeconds = Math.max(0, Math.round(avgPerCand * (snapshot.total - snapshot.processed)));
      }
    } else {
      snapshot.processed = baseCandidates.length;
      snapshot.etaSeconds = 0;
    }

    if (signal.aborted) throw new Error('Cancelled');

    // Item 4: Snap & scan sorted candidates in batches without discarding valid lower-ranked moments
    // when earlier top candidates snap invalid.
    const top10 = await snapAndFilterAutoFindCandidates({
      baseCandidates,
      totalDuration,
      segments: currentVideo.segments,
      minDurationSeconds: targetMinSeconds,
      maxDurationSeconds: targetMaxSeconds,
      ffmpegPath: hasLocalFile ? settings.ffmpegPath : undefined,
      inputPath: hasLocalFile ? resolvedInput : undefined,
      signal,
    });

    snapshot.candidates = top10;
    snapshot.status = 'completed';
    snapshot.phase = 'Done';
    snapshot.etaSeconds = 0;

    if (top10.length === 0) {
      snapshot.usedAi = aiScoringRan;
      snapshot.usedVision = visionSuccessCount > 0;
      snapshot.notes = aiScoringRan
        ? `AI scoring ran (${modelUsed}), but no moments met the campaign length of ${targetMinSeconds}-${targetMaxSeconds}s. Try lowering the minimum or pick moments manually.`
        : `No moments met the campaign length of ${targetMinSeconds}-${targetMaxSeconds}s. Try lowering the minimum or pick moments manually.`;
    } else if (!ollamaStatus.online || !modelUsed) {
      snapshot.usedAi = false;
      snapshot.usedVision = false;
      snapshot.notes = `Ollama is not running (${ollamaStatus.notes}). Ranked top ${top10.length} by loudness and transcript only.`;
    } else if (!hasVision) {
      snapshot.usedVision = false;
      snapshot.notes = `Model "${modelUsed}" does not support vision. Ranked top ${top10.length} by loudness and transcript only.`;
    } else if (!hasLocalFile) {
      snapshot.usedVision = false;
      snapshot.notes = `Preview mode (no local video file on disk). Ranked top ${top10.length} without vision frames.`;
    } else if (visionSuccessCount === 0 && visionFailureCount > 0) {
      snapshot.notes = `Ollama vision returned invalid JSON or failed (${visionFailureCount}/${visionPoolCount}). Kept loudness and transcript ranking.`;
    } else if (visionFailureCount > 0) {
      snapshot.notes = `Scored ${visionSuccessCount}/${visionPoolCount} candidates with ${modelUsed} vision (${visionFailureCount} fell back to loudness/transcript). Showing top ${top10.length}.`;
    } else {
      snapshot.notes = `Scored ${visionPoolCount} non-overlapping candidates with ${modelUsed} vision (${resolvedType}). Showing top ${top10.length}.`;
    }
  } catch (err) {
    if (signal.aborted || (err instanceof Error && err.message === 'Cancelled')) {
      snapshot.status = 'cancelled';
      snapshot.phase = 'Cancelled';
      snapshot.etaSeconds = 0;
      snapshot.notes = 'Auto-Find Clips cancelled. Temporary frames cleaned up.';
    } else {
      snapshot.status = 'error';
      snapshot.phase = 'Failed';
      snapshot.etaSeconds = 0;
      snapshot.error = err instanceof Error ? err.message : 'Auto-Find Clips failed.';
      snapshot.notes = snapshot.error;
    }
  } finally {
    job.finishedMs = Date.now();
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
    } catch {
      // ignore temp cleanup errors
    }
  }
}

export function startAutoFindJob(input: {
  videoId: string;
  campaignId?: string | null;
  videoType?: VideoTypeOption;
}): AutoFindJobStatus {
  pruneOldJobs();

  const video = getSourceVideoById(input.videoId);
  if (!video) {
    throw new Error('Imported video not found.');
  }

  const resolvedCampaignId = input.campaignId?.trim() || video.campaignId || '';
  const campaign = resolvedCampaignId ? getCampaignById(resolvedCampaignId) : null;

  const requestedType: VideoTypeOption =
    input.videoType === 'sports' ||
    input.videoType === 'talking' ||
    input.videoType === 'gaming' ||
    input.videoType === 'other'
      ? input.videoType
      : 'auto';

  const jobId = `af_${crypto.randomUUID().slice(0, 12)}`;
  const initial: AutoFindJobStatus = {
    jobId,
    videoId: video.id,
    status: 'running',
    phase: 'Starting Auto-Find Clips...',
    videoTypeRequested: requestedType,
    resolvedVideoType: requestedType === 'auto' ? 'other' : requestedType,
    processed: 0,
    total: 0,
    etaSeconds: null,
    candidates: [],
    usedAi: false,
    usedVision: false,
    modelUsed: '',
    notes: '',
    error: null,
  };

  const entry: InternalAutoFindJob = {
    snapshot: initial,
    controller: new AbortController(),
    startedMs: Date.now(),
    finishedMs: null,
  };
  jobs.set(jobId, entry);

  // Run async in background so client can poll progress/ETA and cancel cleanly
  void runAutoFindPipeline(entry, video, campaign, requestedType);

  return getAutoFindJob(jobId)!;
}
