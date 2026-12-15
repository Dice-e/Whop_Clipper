import type { TranscriptWordTiming } from '../../src/types/clipper.ts';
export { timeTranscriptWords } from '../../src/shared/captions.ts';

/** A span of the clip that survives silence trimming, in seconds from clip start. */
export interface KeepRange {
  start: number;
  end: number;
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
