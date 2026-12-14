import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import type { BoundarySnapResult, TranscriptSegmentSuggestion, TranscriptWordTiming } from '../../src/types/clipper.ts';

const execFileAsync = promisify(execFile);

interface BlackSpan {
  start: number;
  end: number;
  duration: number;
}

export interface SentenceBoundHint {
  startSeconds: number;
  endSeconds: number;
  text: string;
}

export function extractWordsFromSegments(segments: TranscriptSegmentSuggestion[]): TranscriptWordTiming[] {
  return segments
    .flatMap((s) => s.words ?? [])
    .filter((w) => w.word && w.word.trim() && Number.isFinite(w.start) && Number.isFinite(w.end))
    .sort((a, b) => a.start - b.start);
}

async function detectBlackSpansInRange(
  ffmpegPath: string,
  inputPath: string,
  rangeStart: number,
  rangeEnd: number
): Promise<BlackSpan[]> {
  if (rangeEnd - rangeStart < 0.6) return [];
  const { stderr } = await execFileAsync(
    ffmpegPath,
    [
      '-hide_banner',
      '-nostats',
      '-ss',
      String(Math.max(0, rangeStart)),
      '-to',
      String(rangeEnd),
      '-i',
      inputPath,
      '-an',
      '-vf',
      'blackdetect=d=0.5:pix_th=0.10',
      '-f',
      'null',
      '-',
    ],
    { maxBuffer: 8 * 1024 * 1024 }
  );

  const spans: BlackSpan[] = [];
  for (const line of stderr.split(/\r?\n/)) {
    const match = /black_start:\s*([\d.]+)\s+black_end:\s*([\d.]+)\s+black_duration:\s*([\d.]+)/.exec(line);
    if (!match) continue;
    const s = rangeStart + Number(match[1]);
    const e = rangeStart + Number(match[2]);
    const d = Number(match[3]);
    if (Number.isFinite(s) && Number.isFinite(e) && Number.isFinite(d)) {
      spans.push({ start: s, end: e, duration: d });
    }
  }
  return spans;
}

/**
 * Refines clip start/end boundaries so cuts breathe naturally:
 * - Start snaps 0.3–0.6s (target 0.4s) before the first spoken word without bleeding into the prior sentence.
 * - End snaps 0.2–0.5s (target 0.35s) after the final spoken word without chopping mid-word.
 * - Optional FFmpeg blackdetect trims >0.5s dead black lead-in/out ONLY when free of speech/words.
 */
export async function refineClipBoundaries(params: {
  startSeconds: number;
  endSeconds: number;
  sourceDuration: number;
  segments?: TranscriptSegmentSuggestion[];
  words?: TranscriptWordTiming[];
  sentenceUnits?: SentenceBoundHint[];
  ffmpegPath?: string;
  inputPath?: string;
  minDurationSeconds?: number;
  maxDurationSeconds?: number;
}): Promise<BoundarySnapResult> {
  const sourceDur = Math.max(2, params.sourceDuration || params.endSeconds);
  const minDur = Math.max(2, params.minDurationSeconds ?? 4);
  const maxDur = Math.max(minDur + 2, params.maxDurationSeconds ?? 180);
  const notes: string[] = [];

  let nextStart = Math.max(0, Math.min(sourceDur - 1, params.startSeconds));
  let nextEnd = Math.min(sourceDur, Math.max(nextStart + 1, params.endSeconds));

  const words =
    params.words && params.words.length > 0
      ? [...params.words].sort((a, b) => a.start - b.start)
      : params.segments
        ? extractWordsFromSegments(params.segments)
        : [];

  // 1. Word/sentence boundary alignment (never slice mid-word or bleed into previous sentence)
  if (words.length > 0) {
    // Words mostly overlapping inside our window
    const windowWords = words.filter((w) => w.end > nextStart - 0.15 && w.start < nextEnd + 0.15);
    if (windowWords.length > 0) {
      const firstWord = windowWords[0];
      const lastWord = windowWords[windowWords.length - 1];

      // Find previous word outside this sentence/window so we don't bleed into it
      const prevWord = [...words].reverse().find((w) => w.end <= firstWord.start + 0.02 && w.start < firstWord.start);
      const safeLeadTarget = firstWord.start - 0.4; // right inside 0.3–0.6s breathing window
      const earliestSafe = prevWord ? prevWord.end + 0.08 : 0;
      const snappedStart = Math.max(0, earliestSafe, Math.min(firstWord.start - 0.25, safeLeadTarget));
      if (Math.abs(snappedStart - nextStart) >= 0.08) {
        nextStart = snappedStart;
        notes.push('Snapped opening 0.3–0.6s before first word without bleeding into prior speech.');
      }

      // If lastWord started inside our window but got clipped mid-word, extend past its end + breathing room
      const nextWordAfter = words.find((w) => w.start >= lastWord.end - 0.02 && w.start > lastWord.start);
      const safeTailTarget = lastWord.end + 0.35; // right inside 0.2–0.5s completion window
      const latestSafe = nextWordAfter ? Math.max(lastWord.end + 0.2, nextWordAfter.start - 0.08) : sourceDur;
      const snappedEnd = Math.min(sourceDur, latestSafe, Math.max(lastWord.end + 0.2, safeTailTarget));
      if (snappedEnd > nextStart + minDur && Math.abs(snappedEnd - nextEnd) >= 0.08) {
        nextEnd = snappedEnd;
        notes.push('Snapped ending 0.2–0.5s after final spoken word completed.');
      }
    }
  } else if (params.sentenceUnits && params.sentenceUnits.length > 0) {
    const overlappingUnits = params.sentenceUnits.filter(
      (u) => u.endSeconds > nextStart && u.startSeconds < nextEnd
    );
    if (overlappingUnits.length > 0) {
      const firstUnit = overlappingUnits[0];
      const lastUnit = overlappingUnits[overlappingUnits.length - 1];
      const prevUnit = [...params.sentenceUnits]
        .reverse()
        .find((u) => u.endSeconds <= firstUnit.startSeconds + 0.05 && u.startSeconds < firstUnit.startSeconds);
      const floor = prevUnit ? prevUnit.endSeconds + 0.08 : 0;
      nextStart = Math.max(0, floor, firstUnit.startSeconds - 0.4);
      nextEnd = Math.min(sourceDur, lastUnit.endSeconds + 0.35);
      notes.push('Aligned clip edges to complete sentence units.');
    }
  }

  // 2. Enforce campaign length ceiling without violating minimum
  if (nextEnd - nextStart > maxDur) {
    nextEnd = Math.min(sourceDur, nextStart + maxDur);
  }

  // 3. Trim leading or trailing black frames ONLY when >0.5s and free of speech/words
  let trimmedLeadingBlack = 0;
  let trimmedTrailingBlack = 0;
  const resolvedInput = params.inputPath ? path.resolve(params.inputPath) : '';
  if (params.ffmpegPath && resolvedInput && fs.existsSync(resolvedInput)) {
    const probeSpan = Math.min(2.5, Math.max(0.8, (nextEnd - nextStart) * 0.3));
    const hasWordsInSpan = (s: number, e: number) =>
      words.some((w) => w.end > s + 0.05 && w.start < e - 0.05);

    try {
      const leadSpans = await detectBlackSpansInRange(
        params.ffmpegPath,
        resolvedInput,
        nextStart,
        Math.min(nextEnd, nextStart + probeSpan)
      );
      const firstBlack = leadSpans.find((b) => b.start <= nextStart + 0.25 && b.duration > 0.5);
      if (firstBlack && !hasWordsInSpan(nextStart, firstBlack.end)) {
        const trimTo = Math.min(nextEnd - minDur, firstBlack.end - 0.15);
        if (trimTo - nextStart > 0.25) {
          trimmedLeadingBlack = Math.round((trimTo - nextStart) * 100) / 100;
          nextStart = trimTo;
          notes.push(`Trimmed ${trimmedLeadingBlack}s dead black lead-in (free of speech).`);
        }
      }

      const tailProbeStart = Math.max(nextStart, nextEnd - probeSpan);
      const tailSpans = await detectBlackSpansInRange(
        params.ffmpegPath,
        resolvedInput,
        tailProbeStart,
        nextEnd
      );
      const lastBlack = tailSpans.find((b) => b.end >= nextEnd - 0.25 && b.duration > 0.5);
      if (lastBlack && !hasWordsInSpan(lastBlack.start, nextEnd)) {
        const trimTo = Math.max(nextStart + minDur, lastBlack.start + 0.15);
        if (nextEnd - trimTo > 0.25) {
          trimmedTrailingBlack = Math.round((nextEnd - trimTo) * 100) / 100;
          nextEnd = trimTo;
          notes.push(`Trimmed ${trimmedTrailingBlack}s dead black tail-out (free of speech).`);
        }
      }
    } catch {
      // ignore blackdetect probe failures cleanly
    }
  }

  return {
    startSeconds: Math.round(nextStart * 10) / 10,
    endSeconds: Math.round(Math.max(nextStart + 1, nextEnd) * 10) / 10,
    trimmedLeadingBlackSeconds: trimmedLeadingBlack,
    trimmedTrailingBlackSeconds: trimmedTrailingBlack,
    notes,
  };
}
