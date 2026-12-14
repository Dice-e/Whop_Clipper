import type { TranscriptWordTiming } from '../../src/types/clipper.ts';

/** A span of the clip that survives silence trimming, in seconds from clip start. */
export interface KeepRange {
  start: number;
  end: number;
}

const normalize = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

function spreadEvenly(tokens: string[], duration: number): TranscriptWordTiming[] {
  const slot = duration / tokens.length;
  return tokens.map((word, i) => ({ word, start: i * slot, end: (i + 1) * slot }));
}

/**
 * Times each word of the (possibly user-edited) clip transcript using the Whisper
 * word timestamps of the source video. Returns times in seconds from clip start.
 * Falls back to an even spread when there are no usable timestamps.
 */
export function timeTranscriptWords(
  transcript: string,
  sourceWords: TranscriptWordTiming[],
  clipStart: number,
  clipEnd: number
): TranscriptWordTiming[] {
  const tokens = transcript.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const duration = Math.max(1, clipEnd - clipStart);

  // Look outside the clip too, so transcript text beyond either cut is matched and dropped.
  const window = sourceWords.filter((w) => w.end > clipStart - 60 && w.start < clipEnd + 60);
  if (window.length === 0) return spreadEvenly(tokens, duration);

  // Longest common subsequence between transcript tokens and spoken words.
  const a = tokens.map(normalize);
  const b = window.map((w) => normalize(w.word));
  const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] && a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const matched: Array<TranscriptWordTiming | null> = tokens.map(() => null);
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] && a[i] === b[j] && dp[i][j] === dp[i + 1][j + 1] + 1) {
      matched[i] = window[j];
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  // A mostly rewritten transcript has nothing reliable to anchor to.
  if (matched.filter(Boolean).length < tokens.length * 0.3) return spreadEvenly(tokens, duration);

  const timed: TranscriptWordTiming[] = [];
  for (let i = 0; i < tokens.length; ) {
    const hit = matched[i];
    if (hit) {
      timed.push({ word: tokens[i], start: hit.start - clipStart, end: hit.end - clipStart });
      i++;
      continue;
    }
    // Share the gap between the neighbouring matches across the unmatched run.
    let next = i;
    while (next < tokens.length && !matched[next]) next++;
    const run = next - i;
    const after = matched[next];
    const from = timed.length ? timed[timed.length - 1].end : Math.max(0, (after?.start ?? clipStart) - clipStart - run * 0.35);
    const to = after ? after.start - clipStart : from + run * 0.35;
    const slot = Math.max(0.08, (to - from) / run);
    for (let k = 0; k < run; k++) {
      timed.push({ word: tokens[i + k], start: from + k * slot, end: from + (k + 1) * slot });
    }
    i = next;
  }

  return timed
    .filter((w) => w.end > 0 && w.start < duration)
    .map((w) => ({ word: w.word, start: Math.max(0, w.start), end: Math.min(duration, w.end) }));
}

/** Turns FFmpeg silencedetect log output into frame-aligned ranges worth keeping. */
export function parseKeepRanges(
  log: string,
  duration: number,
  fps: number,
  padding = 0.15,
  minSaveSeconds = 0.4
): KeepRange[] {
  const starts = [...log.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...log.matchAll(/silence_end:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
  const snap = (t: number) => Math.round(Math.min(duration, Math.max(0, t)) * fps) / fps;

  const keeps: KeepRange[] = [];
  let cursor = 0;
  starts.forEach((silenceStart, i) => {
    const silenceEnd = ends[i] ?? duration;
    const cutFrom = silenceStart <= 0.05 ? 0 : snap(silenceStart + padding);
    const cutTo = silenceEnd >= duration - 0.05 ? snap(duration) : snap(silenceEnd - padding);
    if (cutTo - cutFrom < minSaveSeconds) return;
    if (cutFrom > cursor) keeps.push({ start: cursor, end: cutFrom });
    cursor = cutTo;
  });
  if (snap(duration) > cursor) keeps.push({ start: cursor, end: snap(duration) });
  return keeps;
}

/** Maps a time on the original clip timeline onto the silence-trimmed timeline. */
export function mapTimeThroughKeepRanges(t: number, keeps: KeepRange[]): number {
  return keeps.reduce((total, k) => total + Math.max(0, Math.min(t, k.end) - k.start), 0);
}

/** Moves word timings from the original clip timeline onto the trimmed timeline. */
export function remapWords(words: TranscriptWordTiming[], keeps: KeepRange[]): TranscriptWordTiming[] {
  return words.map((w) => {
    const start = mapTimeThroughKeepRanges(w.start, keeps);
    return { word: w.word, start, end: Math.max(start + 0.08, mapTimeThroughKeepRanges(w.end, keeps)) };
  });
}

/** Shifts and stretches word timings when a key-moment span is slowed down. */
export function remapWordsForKeyMoment(
  words: TranscriptWordTiming[],
  kmStart: number,
  kmEnd: number,
  slowMoRate: number
): TranscriptWordTiming[] {
  if (slowMoRate >= 1 || slowMoRate <= 0 || kmEnd <= kmStart) return words;
  const stretch = 1 / slowMoRate;
  const shiftTime = (t: number) => {
    if (t <= kmStart) return t;
    if (t <= kmEnd) return kmStart + (t - kmStart) * stretch;
    return t + (kmEnd - kmStart) * (stretch - 1);
  };
  return words.map((w) => {
    const start = shiftTime(w.start);
    const end = Math.max(start + 0.08, shiftTime(w.end));
    return { word: w.word, start, end };
  });
}

/** FFmpeg select expression over frame numbers, nested to stay within parser depth limits. */
export function selectExpression(keeps: KeepRange[], fps: number): string {
  const terms = keeps.map((k) => `between(n,${Math.round(k.start * fps)},${Math.round(k.end * fps) - 1})`);
  const sum = (list: string[]): string => {
    if (list.length === 1) return list[0];
    const mid = Math.ceil(list.length / 2);
    return `(${sum(list.slice(0, mid))}+${sum(list.slice(mid))})`;
  };
  return sum(terms);
}
