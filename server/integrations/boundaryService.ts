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

function floorTenths(n: number): number {
  return Math.floor(n * 10 + 1e-9) / 10;
}

function ceilTenths(n: number): number {
  return Math.ceil(n * 10 - 1e-9) / 10;
}

/**
 * Refines clip start/end boundaries so cuts breathe naturally:
 * - Start snaps 0.3–0.6s (target 0.4s) before the first spoken word without bleeding into prior speech or cutting the first word.
 * - End snaps 0.2–0.5s (target 0.35s) after the final spoken word without chopping mid-word.
 * - Max duration caps back cleanly on a word/sentence boundary.
 * - Outward 0.1s rounding respects prior/next speech guards.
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
  const maxDur = Math.max(minDur, params.maxDurationSeconds ?? 180);
  const notes: string[] = [];

  let nextStart = Math.max(0, Math.min(sourceDur - 1, params.startSeconds));
  let nextEnd = Math.min(sourceDur, Math.max(nextStart + 1, params.endSeconds));

  const words =
    params.words && params.words.length > 0
      ? [...params.words].sort((a, b) => a.start - b.start)
      : params.segments
        ? extractWordsFromSegments(params.segments)
        : [];

  let firstSpeechStart: number | null = null;
  let lastSpeechEnd: number | null = null;
  let prevSpeechEnd: number | null = null;
  let nextSpeechStart: number | null = null;

  // 1. Word/sentence boundary alignment (never slice mid-word or bleed into previous sentence)
  if (words.length > 0) {
    // Only include words actually belonging inside [nextStart, nextEnd] (center inside or >=50% overlap),
    // never pulling in neighbouring words separated by a pause up to 0.15s outside the cut.
    const windowWords = words.filter((w) => {
      const mid = (w.start + w.end) / 2;
      if (mid >= nextStart && mid <= nextEnd) return true;
      const overlap = Math.min(w.end, nextEnd) - Math.max(w.start, nextStart);
      const wLen = Math.max(0.01, w.end - w.start);
      return overlap > 0 && overlap >= wLen * 0.5;
    });

    if (windowWords.length > 0) {
      const firstWord = windowWords[0];
      const lastWord = windowWords[windowWords.length - 1];
      firstSpeechStart = firstWord.start;
      lastSpeechEnd = lastWord.end;

      // Find previous word outside this window so we don't bleed into it
      const prevWord = [...words]
        .reverse()
        .find((w) => w.end <= firstWord.start + 0.02 && w.start < firstWord.start);
      if (prevWord) {
        prevSpeechEnd = prevWord.end;
      }

      const safeLeadTarget = firstWord.start - 0.4; // right inside 0.3–0.6s breathing window
      const earliestSafe = prevWord ? prevWord.end + 0.08 : 0;
      // Never push snappedStart past firstWord.start when prevWord sits right against it
      const minAllowedStart = prevWord ? Math.min(firstWord.start, earliestSafe) : 0;
      const idealStart = Math.max(0, Math.min(firstWord.start - 0.25, safeLeadTarget));
      const snappedStart = Math.min(firstWord.start, Math.max(minAllowedStart, idealStart));
      if (Math.abs(snappedStart - nextStart) >= 0.05) {
        nextStart = snappedStart;
        notes.push('Snapped opening 0.3–0.6s before first word without bleeding into prior speech.');
      }

      // Extend past lastWord completion + breathing room without bleeding into nextWordAfter
      const nextWordAfter = words.find((w) => w.start >= lastWord.end - 0.02 && w.start > lastWord.start);
      if (nextWordAfter) {
        nextSpeechStart = nextWordAfter.start;
      }
      const safeTailTarget = lastWord.end + 0.35; // right inside 0.2–0.5s completion window
      const latestSafe = nextWordAfter ? Math.max(lastWord.end, nextWordAfter.start - 0.08) : sourceDur;
      const snappedEnd = Math.max(lastWord.end, Math.min(sourceDur, latestSafe, Math.max(lastWord.end + 0.2, safeTailTarget)));
      if (snappedEnd >= nextStart + minDur && Math.abs(snappedEnd - nextEnd) >= 0.05) {
        nextEnd = snappedEnd;
        notes.push('Snapped ending 0.2–0.5s after final spoken word completed.');
      } else if (nextEnd < lastWord.end && Math.min(sourceDur, latestSafe) >= nextStart + 1) {
        // At minimum, never leave lastWord cut mid-word even on short test ranges
        nextEnd = Math.min(sourceDur, latestSafe, safeTailTarget);
      }
    }
  } else if (params.sentenceUnits && params.sentenceUnits.length > 0) {
    const overlappingUnits = params.sentenceUnits.filter((u) => {
      const overlap = Math.min(u.endSeconds, nextEnd) - Math.max(u.startSeconds, nextStart);
      const uLen = Math.max(0.01, u.endSeconds - u.startSeconds);
      return overlap > 0 && (overlap >= uLen * 0.5 || (u.startSeconds >= nextStart && u.endSeconds <= nextEnd));
    });
    if (overlappingUnits.length > 0) {
      const firstUnit = overlappingUnits[0];
      const lastUnit = overlappingUnits[overlappingUnits.length - 1];
      firstSpeechStart = firstUnit.startSeconds;
      lastSpeechEnd = lastUnit.endSeconds;
      const prevUnit = [...params.sentenceUnits]
        .reverse()
        .find((u) => u.endSeconds <= firstUnit.startSeconds + 0.05 && u.startSeconds < firstUnit.startSeconds);
      const nextUnit = params.sentenceUnits.find(
        (u) => u.startSeconds >= lastUnit.endSeconds - 0.05 && u.startSeconds > lastUnit.startSeconds
      );
      if (prevUnit) prevSpeechEnd = prevUnit.endSeconds;
      if (nextUnit) nextSpeechStart = nextUnit.startSeconds;

      const minStart = prevUnit ? Math.min(firstUnit.startSeconds, prevUnit.endSeconds + 0.08) : 0;
      nextStart = Math.min(firstUnit.startSeconds, Math.max(0, minStart, firstUnit.startSeconds - 0.4));
      const maxEnd = nextUnit ? Math.max(lastUnit.endSeconds, nextUnit.startSeconds - 0.08) : sourceDur;
      nextEnd = Math.max(lastUnit.endSeconds, Math.min(sourceDur, maxEnd, lastUnit.endSeconds + 0.35));
      notes.push('Aligned clip edges to complete sentence units.');
    }
  }

  // 2. Enforce campaign length ceiling cleanly at a word/sentence boundary, never mid-word
  if (nextEnd - nextStart > maxDur) {
    const ceiling = Math.min(sourceDur, nextStart + maxDur);
    if (words.length > 0) {
      const minCapEnd = nextStart + Math.min(minDur, maxDur * 0.5);
      const lastWordFitting = [...words]
        .reverse()
        .find((w) => w.end <= ceiling && w.end >= minCapEnd);
      if (lastWordFitting) {
        const nextAfterCap = words.find(
          (w) => w.start >= lastWordFitting.end - 0.02 && w.start > lastWordFitting.start
        );
        lastSpeechEnd = lastWordFitting.end;
        nextSpeechStart = nextAfterCap ? nextAfterCap.start : null;
        const guardCap = nextAfterCap
          ? Math.max(lastWordFitting.end, nextAfterCap.start - 0.08)
          : ceiling;
        nextEnd = Math.max(
          lastWordFitting.end,
          Math.min(ceiling, guardCap, lastWordFitting.end + 0.35)
        );
        notes.push('Capped clip length on complete word boundary.');
      } else {
        nextEnd = ceiling;
      }
    } else if (params.sentenceUnits && params.sentenceUnits.length > 0) {
      const lastUnitFitting = [...params.sentenceUnits]
        .reverse()
        .find(
          (u) =>
            u.endSeconds <= ceiling &&
            u.endSeconds >= nextStart + Math.min(minDur, maxDur * 0.5)
        );
      if (lastUnitFitting) {
        const nextAfterCap = params.sentenceUnits.find(
          (u) => u.startSeconds >= lastUnitFitting.endSeconds - 0.05 && u.startSeconds > lastUnitFitting.startSeconds
        );
        lastSpeechEnd = lastUnitFitting.endSeconds;
        nextSpeechStart = nextAfterCap ? nextAfterCap.startSeconds : null;
        const guardCap = nextAfterCap
          ? Math.max(lastUnitFitting.endSeconds, nextAfterCap.startSeconds - 0.08)
          : ceiling;
        nextEnd = Math.max(
          lastUnitFitting.endSeconds,
          Math.min(ceiling, guardCap, lastUnitFitting.endSeconds + 0.35)
        );
        notes.push('Capped clip length on complete sentence boundary.');
      } else {
        nextEnd = ceiling;
      }
    } else {
      nextEnd = ceiling;
    }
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

  // 4. Round outward to 0.1s without crossing prior/next sentence guards or cutting first/last speech
  let outStart = floorTenths(nextStart);
  if (prevSpeechEnd !== null && outStart < prevSpeechEnd) {
    const safeCeil = ceilTenths(prevSpeechEnd);
    outStart = firstSpeechStart !== null && safeCeil > firstSpeechStart ? nextStart : safeCeil;
  }
  if (firstSpeechStart !== null && outStart > firstSpeechStart) {
    const safeFloor = floorTenths(firstSpeechStart);
    outStart = prevSpeechEnd !== null && safeFloor < prevSpeechEnd ? firstSpeechStart : safeFloor;
  }
  outStart = Math.max(0, Math.round(outStart * 100) / 100);

  let outEnd = ceilTenths(Math.max(outStart + 1, nextEnd));
  if (nextSpeechStart !== null && outEnd > nextSpeechStart) {
    const safeFloor = floorTenths(nextSpeechStart);
    outEnd = lastSpeechEnd !== null && safeFloor < lastSpeechEnd ? nextEnd : safeFloor;
  }
  if (lastSpeechEnd !== null && outEnd < lastSpeechEnd) {
    const safeCeil = ceilTenths(lastSpeechEnd);
    outEnd = nextSpeechStart !== null && safeCeil > nextSpeechStart ? lastSpeechEnd : safeCeil;
  }
  const hardCeiling = Math.min(sourceDur, outStart + maxDur);
  if (outEnd > hardCeiling) {
    const floored = floorTenths(hardCeiling);
    outEnd =
      lastSpeechEnd !== null && floored < lastSpeechEnd
        ? Math.min(hardCeiling, Math.max(lastSpeechEnd, outStart + 1))
        : Math.max(outStart + 1, floored);
  }
  const minSafeEnd = Math.min(
    hardCeiling,
    nextSpeechStart !== null ? Math.max(outEnd, Math.min(nextSpeechStart - 0.08, outStart + minDur)) : outStart + minDur
  );
  if (nextEnd - nextStart >= minDur - 0.001 && outEnd - outStart < minDur && minSafeEnd >= outStart + minDur) {
    outEnd = ceilTenths(outStart + minDur);
    if (nextSpeechStart !== null && outEnd > nextSpeechStart) {
      outEnd = nextSpeechStart;
    }
    if (outEnd > hardCeiling) {
      outEnd = hardCeiling;
    }
  }
  outEnd = Math.min(sourceDur, Math.max(outStart + 1, Math.round(outEnd * 100) / 100));

  return {
    startSeconds: outStart,
    endSeconds: outEnd,
    trimmedLeadingBlackSeconds: trimmedLeadingBlack,
    trimmedTrailingBlackSeconds: trimmedTrailingBlack,
    notes,
  };
}
