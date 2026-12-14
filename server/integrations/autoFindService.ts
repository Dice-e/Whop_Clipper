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
import { extractCampaignGlossary } from './autoEditService.ts';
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

function scoreTranscriptWindowDeterministic(text: string, campaignKeywords: string[]): number {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length < 8) return 1.5;

  const opinionHits = (
    text.match(
      /\b(unpopular|honestly|truth|wrong|mistake|never|always|disagree|believe|problem|nobody|everyone|secret|actually|biggest|worst|best)\b/gi
    ) ?? []
  ).length;
  const storyHits = (
    text.match(/\b(when i|one day|remember|happened|story|suddenly|turned out|realized|asked me|told me)\b/gi) ??
    []
  ).length;
  const tipHits = (
    text.match(/\b(how to|step|tip|trick|rule|instead|avoid|make sure|here is|first|second|why you)\b/gi) ?? []
  ).length;
  const surpriseHits = (
    text.match(/\b(wait|what|crazy|insane|shocking|weird|turns out|surprised|no way|\?)\b/gi) ?? []
  ).length;
  const keywordHits = campaignKeywords.reduce(
    (acc, kw) => (kw.length >= 3 && text.toLowerCase().includes(kw) ? acc + 1 : acc),
    0
  );

  const lengthBonus = words.length >= 25 && words.length <= 130 ? 2 : 0.8;
  const raw = 3.2 + lengthBonus + opinionHits * 0.9 + storyHits * 1.1 + tipHits * 0.9 + surpriseHits * 0.8 + keywordHits * 0.7;
  return Math.round(Math.min(9.8, Math.max(1.0, raw)) * 10) / 10;
}

function buildTranscriptWindows(
  units: SentenceUnit[],
  durationSeconds: number,
  campaignKeywords: string[]
): Array<{
  startSeconds: number;
  endSeconds: number;
  text: string;
  baseScore: number;
}> {
  const windows: Array<{
    startSeconds: number;
    endSeconds: number;
    text: string;
    baseScore: number;
  }> = [];

  for (let i = 0; i < units.length; i++) {
    const start = units[i].startSeconds;
    let end = units[i].endSeconds;
    const parts: string[] = [units[i].text];
    let j = i + 1;
    while (j < units.length && end - start < 22) {
      if (units[j].endSeconds - start > 58 && parts.length >= 1) break;
      parts.push(units[j].text);
      end = units[j].endSeconds;
      j += 1;
    }
    while (j < units.length && end - start < 40 && parts.length < 6) {
      if (units[j].endSeconds - start > 56) break;
      if (units[j].startSeconds - end > 3) break;
      parts.push(units[j].text);
      end = units[j].endSeconds;
      j += 1;
    }

    const paddedStart = Math.max(0, start - 0.4);
    const paddedEnd = durationSeconds > 0 ? Math.min(durationSeconds, end + 0.3) : end + 0.3;
    if (paddedEnd - paddedStart < 6) continue;
    const text = parts.join(' ').replace(/\s+/g, ' ').trim();
    windows.push({
      startSeconds: Math.round(paddedStart * 10) / 10,
      endSeconds: Math.round(paddedEnd * 10) / 10,
      text,
      baseScore: scoreTranscriptWindowDeterministic(text, campaignKeywords),
    });

    // Advance by at least 2 sentences to create manageable, non-redundant windows across long videos.
    i += Math.max(1, Math.floor((j - i) / 2) - 1);
  }

  return windows;
}

function selectNonOverlapping<T extends { startSeconds: number; endSeconds: number; score: number }>(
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
    const mediaInfo = hasLocalFile
      ? await inspectLocalMediaFile(settings.ffmpegPath, resolvedInput)
      : {
          fps: video.fps || 30,
          durationSeconds: video.durationSeconds || 180,
          width: video.width || 1920,
          height: video.height || 1080,
          isHdr: false,
          audioStreamSpecifier: hasLocalFile ? null : 'mock:0',
        };

    const totalDuration = Math.max(4, mediaInfo.durationSeconds || video.durationSeconds || 180);

    const ollamaStatus = await checkOllamaStatus();
    const modelUsed = ollamaStatus.online ? ollamaStatus.selectedModel : '';
    const hasVision =
      Boolean(ollamaStatus.online && modelUsed) &&
      (await checkOllamaVisionSupport(ollamaStatus.baseUrl, modelUsed));

    snapshot.modelUsed = modelUsed;
    snapshot.usedAi = Boolean(ollamaStatus.online && modelUsed);
    snapshot.usedVision = Boolean(hasVision && hasLocalFile);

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
        const glossaryTerms = extractCampaignGlossary(campaign);
        const tr = await transcriber.transcribeAndSuggestSegments({
          audioOrVideoPath: resolvedInput || currentVideo.fileName,
          model: settings.whisperModel,
          preferredDevice: settings.whisperDevice,
          durationHintSeconds: totalDuration,
          terms: glossaryTerms,
        });
        const saved = saveSourceVideoTranscript(currentVideo.id, tr.segments, tr.deviceUsed, tr.adapter);
        if (saved) currentVideo = saved;
      } catch {
        // Silent/non-speech videos or missing whisper should not block Auto-Find Clips
      }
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
      ...(campaign?.rules.flatMap((r) => r.ruleText.toLowerCase().split(/\W+/)) ?? []),
    ].filter((w) => w.length >= 4);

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
          signal
        );
        baseCandidates = peaks.map((p, idx) => {
          const text = collectTranscriptInRange(currentVideo.segments, p.startSeconds, p.endSeconds);
          return {
            id: `cand_${idx + 1}`,
            startSeconds: p.startSeconds,
            endSeconds: p.endSeconds,
            score: p.score,
            reason: `Audio peak +${p.surgeDb.toFixed(1)}dB above surrounding level`,
            hook: buildFallbackHookFromText(text, resolvedType === 'sports' ? 'Watch this play' : 'Watch this moment'),
            transcriptText: text,
            loudnessDb: p.peakDb,
            source: 'loudness',
          };
        });
      }

      // Video without decodable audio or mock mode -> sample evenly across the whole video
      if (baseCandidates.length === 0) {
        const units = buildSentenceUnits(currentVideo.segments);
        const windows = buildTranscriptWindows(units, totalDuration, campaignKeywords);
        if (windows.length > 0) {
          const picked = selectNonOverlapping(
            windows.map((w) => ({ ...w, score: w.baseScore })),
            30,
            totalDuration
          );
          baseCandidates = picked.map((w, idx) => ({
            id: `cand_${idx + 1}`,
            startSeconds: w.startSeconds,
            endSeconds: w.endSeconds,
            score: w.score,
            reason: 'Selected from transcript moment',
            hook: buildFallbackHookFromText(w.text, 'Key moment'),
            transcriptText: w.text,
            loudnessDb: null,
            source: 'transcript',
          }));
        } else {
          const count = Math.min(30, Math.max(4, Math.floor(totalDuration / 15)));
          const step = totalDuration / count;
          baseCandidates = Array.from({ length: count }, (_, idx) => {
            const start = Math.round(idx * step * 10) / 10;
            const end = Math.round(Math.min(totalDuration, start + 13) * 10) / 10;
            return {
              id: `cand_${idx + 1}`,
              startSeconds: start,
              endSeconds: end,
              score: 5,
              reason: mediaInfo.audioStreamSpecifier
                ? 'Sampled window across timeline'
                : 'No audio track — visual window sample',
              hook: 'Key visual moment',
              transcriptText: '',
              loudnessDb: null,
              source: 'sampled',
            };
          });
        }
      }
    } else {
      // Talking & Other: evaluate ALL transcript segments in chunks, complete sentences only.
      const units = buildSentenceUnits(currentVideo.segments);
      const allWindows = buildTranscriptWindows(units, totalDuration, campaignKeywords);

      if (allWindows.length > 0) {
        snapshot.phase = `Scanning ${allWindows.length} sentence windows across full transcript...`;
        const aiScores = new Map<number, { score: number; reason?: string }>();
        let transcriptJsonError = false;

        if (ollamaStatus.online && modelUsed) {
          const chunkSize = 12;
          for (let offset = 0; offset < allWindows.length; offset += chunkSize) {
            if (signal.aborted) throw new Error('Cancelled');
            const chunk = allWindows.slice(offset, offset + chunkSize);
            const res = await callOllamaChatJson<{
              picks?: Array<{ id?: number; score?: number; reason?: string }>;
            }>({
              baseUrl: ollamaStatus.baseUrl,
              model: modelUsed,
              system:
                'Rate each transcript window from 0 to 10 for strong opinions, compelling stories, surprises, or useful tips. Never invent quotes or stats. Reply strictly in JSON: {"picks":[{"id":0,"score":8.5,"reason":"under 10 words"}]}.',
              user: JSON.stringify({
                videoType: resolvedType,
                campaignName: campaign?.name || '',
                windows: chunk.map((w, localIdx) => ({
                  id: offset + localIdx,
                  start: w.startSeconds,
                  end: w.endSeconds,
                  text: w.text.slice(0, 340),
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
                    reason: typeof item.reason === 'string' ? clampWords(item.reason, 9, 65) : undefined,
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
            reason: ai?.reason || 'Strong talking point in transcript',
          };
        });

        const selected = selectNonOverlapping(scoredWindows, 30, totalDuration);
        baseCandidates = selected.map((w, idx) => ({
          id: `cand_${idx + 1}`,
          startSeconds: w.startSeconds,
          endSeconds: w.endSeconds,
          score: w.score,
          reason: w.reason,
          hook: buildFallbackHookFromText(w.text, 'Key takeaway'),
          transcriptText: w.text,
          loudnessDb: null,
          source: 'transcript',
        }));

        if (transcriptJsonError && aiScores.size === 0) {
          snapshot.notes = 'Ollama returned invalid JSON on transcript chunks; kept deterministic transcript scores.';
        }
      } else if (hasLocalFile && mediaInfo.audioStreamSpecifier) {
        snapshot.phase = 'No speech detected — scanning audio loudness peaks...';
        const peaks = await scanAudioLoudnessPeaks(
          settings.ffmpegPath,
          resolvedInput,
          mediaInfo.audioStreamSpecifier,
          totalDuration,
          30,
          signal
        );
        baseCandidates = peaks.map((p, idx) => ({
          id: `cand_${idx + 1}`,
          startSeconds: p.startSeconds,
          endSeconds: p.endSeconds,
          score: p.score,
          reason: `Audio peak +${p.surgeDb.toFixed(1)}dB above baseline`,
          hook: 'Watch this moment',
          transcriptText: '',
          loudnessDb: p.peakDb,
          source: 'loudness',
        }));
      } else {
        const count = Math.min(30, Math.max(4, Math.floor(totalDuration / 20)));
        const step = totalDuration / count;
        baseCandidates = Array.from({ length: count }, (_, idx) => {
          const start = Math.round(idx * step * 10) / 10;
          const end = Math.round(Math.min(totalDuration, start + 18) * 10) / 10;
          return {
            id: `cand_${idx + 1}`,
            startSeconds: start,
            endSeconds: end,
            score: 5,
            reason: 'Sampled timeline window',
            hook: 'Key moment',
            transcriptText: '',
            loudnessDb: null,
            source: 'sampled',
          };
        });
      }
    }

    if (signal.aborted) throw new Error('Cancelled');

    snapshot.total = baseCandidates.length;
    snapshot.processed = 0;

    // Step 3: Score up to 30 candidates with 6 x 432px SDR frames via Ollama vision model
    const canRunVision = Boolean(ollamaStatus.online && modelUsed && hasVision && hasLocalFile);
    let visionSuccessCount = 0;
    let visionFailureCount = 0;

    if (canRunVision && baseCandidates.length > 0) {
      const loopStart = Date.now();
      for (let i = 0; i < baseCandidates.length; i++) {
        if (signal.aborted) throw new Error('Cancelled');
        const cand = baseCandidates[i];
        snapshot.phase = `Scoring candidate ${i + 1}/${baseCandidates.length} with ${modelUsed}...`;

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
          fs.rmSync(candDir, { recursive: true, force: true });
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

    // Top 10 ranked candidates
    const top10 = [...baseCandidates]
      .sort((a, b) => b.score - a.score || a.startSeconds - b.startSeconds)
      .slice(0, 10);

    snapshot.candidates = top10;
    snapshot.status = 'completed';
    snapshot.phase = 'Done';
    snapshot.etaSeconds = 0;

    if (!ollamaStatus.online || !modelUsed) {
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
      snapshot.notes = `Ollama vision returned invalid JSON or failed (${visionFailureCount}/${baseCandidates.length}). Kept loudness and transcript ranking.`;
    } else if (visionFailureCount > 0) {
      snapshot.notes = `Scored ${visionSuccessCount}/${baseCandidates.length} candidates with ${modelUsed} vision (${visionFailureCount} fell back to loudness/transcript). Showing top ${top10.length}.`;
    } else {
      snapshot.notes = `Scored ${baseCandidates.length} non-overlapping candidates with ${modelUsed} vision (${resolvedType}). Showing top ${top10.length}.`;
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
      fs.rmSync(tempRoot, { recursive: true, force: true });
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
