import type { TranscriptWordTiming } from '../types/clipper.ts';

export interface CaptionChunk {
  words: TranscriptWordTiming[];
  start: number;
  end: number;
}

const normalizeWordToken = (word: string) =>
  word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

function spreadWordsEvenly(tokens: string[], duration: number): TranscriptWordTiming[] {
  const slot = duration / tokens.length;
  return tokens.map((word, i) => ({ word, start: i * slot, end: (i + 1) * slot }));
}

export function formatSrtTimestamp(seconds: number): string {
  const safe = Math.max(0, seconds);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const ms = Math.round((safe - Math.floor(safe)) * 1000);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

/**
 * Times each word of the (possibly user-edited) clip transcript using Whisper word timestamps.
 * Returns timestamps relative to clip start (`0` .. `clipEnd - clipStart`).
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
  if (window.length === 0) return spreadWordsEvenly(tokens, duration);

  // Longest common subsequence between transcript tokens and spoken words.
  const a = tokens.map(normalizeWordToken);
  const b = window.map((w) => normalizeWordToken(w.word));
  const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] =
        a[i] && a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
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
  if (matched.filter(Boolean).length < tokens.length * 0.3) return spreadWordsEvenly(tokens, duration);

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
    const from = timed.length
      ? timed[timed.length - 1].end
      : Math.max(0, (after?.start ?? clipStart) - clipStart - run * 0.35);
    const to = after ? after.start - clipStart : from + run * 0.35;
    const slot = Math.max(0.08, (to - from) / run);
    for (let k = 0; k < run; k++) {
      timed.push({ word: tokens[i + k], start: from + k * slot, end: from + (k + 1) * slot });
    }
    i = next;
  }

  return timed
    .filter((w) => w.end > 0 && w.start < duration)
    .map((w) => ({
      word: w.word,
      start: Math.max(0, w.start),
      end: Math.min(duration, w.end),
    }));
}

export function chunkWords(words: TranscriptWordTiming[], maxWords = 6): CaptionChunk[] {
  const cleanWords = words.filter((w) => w.word && w.word.trim().length > 0);
  if (cleanWords.length === 0) return [];

  const rawChunks: TranscriptWordTiming[][] = [];
  let current: TranscriptWordTiming[] = [];

  for (const word of cleanWords) {
    const previous = current[current.length - 1];
    const token = word.word.trim();
    const prevToken = previous?.word.trim() || '';
    const gap = previous ? word.start - previous.end : 0;
    const candidateLen =
      current.reduce((acc, w) => acc + w.word.trim().length, 0) + current.length + token.length;

    const shouldBreak =
      current.length > 0 &&
      (gap > 0.85 ||
        /[.!?]["')\]]*$/.test(prevToken) ||
        (/[,;:]$/.test(prevToken) && current.length >= 3) ||
        current.length >= maxWords ||
        candidateLen > 36);

    if (shouldBreak) {
      rawChunks.push(current);
      current = [];
    }
    current.push(word);
  }
  if (current.length) rawChunks.push(current);

  // Merge lonely 1-2 word trailing fragments into the preceding caption ONLY if
  // combined word count stays <= maxWords AND combined character length stays <= 36.
  const merged: TranscriptWordTiming[][] = [];
  for (const chunk of rawChunks) {
    const prev = merged[merged.length - 1];
    if (prev && chunk.length <= 2 && prev.length + chunk.length <= maxWords) {
      const combinedLen = [...prev, ...chunk].map((w) => w.word.trim()).join(' ').length;
      const gap = chunk[0].start - prev[prev.length - 1].end;
      const prevEndsHard = /[.!?]["')\]]*$/.test(prev[prev.length - 1].word.trim());
      if (combinedLen <= 36 && gap <= 0.85 && (!prevEndsHard || chunk.length === 1)) {
        prev.push(...chunk);
        continue;
      }
    }
    merged.push([...chunk]);
  }

  return merged.map((chunk, i) => {
    const start = chunk[0].start;
    const lastEnd = chunk[chunk.length - 1].end;
    const nextStart = merged[i + 1]?.[0].start;
    const hasNext = nextStart !== undefined;
    const pauseToNext = hasNext ? nextStart - lastEnd : Infinity;
    const end =
      hasNext && pauseToNext <= 0.85
        ? Math.max(start + 0.15, nextStart)
        : Math.max(start + 0.15, lastEnd + 0.45);
    return { words: chunk, start, end };
  });
}

export function splitCaptionWordsIntoBalancedLines(
  words: TranscriptWordTiming[]
): TranscriptWordTiming[][] {
  const joined = words.map((w) => w.word.trim()).join(' ');
  if (words.length < 3 || joined.length <= 18) {
    return [words];
  }
  let bestIdx = 1;
  let bestDiff = Infinity;
  for (let i = 1; i < words.length; i++) {
    const l1 = words
      .slice(0, i)
      .map((w) => w.word.trim())
      .join(' ').length;
    const l2 = words
      .slice(i)
      .map((w) => w.word.trim())
      .join(' ').length;
    const diff = Math.abs(l1 - l2);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return [words.slice(0, bestIdx), words.slice(bestIdx)];
}

export function getActiveCaptionSlice(
  transcript: string,
  currentTimeSeconds: number,
  clipStart: number,
  clipEnd: number,
  sourceWords: TranscriptWordTiming[] = []
): {
  lines: string[][];
  words: string[];
  activeWordIndex: number;
} {
  const timedWords = timeTranscriptWords(transcript, sourceWords, clipStart, clipEnd);
  if (timedWords.length === 0) {
    return { lines: [], words: [], activeWordIndex: -1 };
  }
  const chunks = chunkWords(timedWords, 6);
  if (chunks.length === 0) {
    return { lines: [], words: [], activeWordIndex: -1 };
  }

  const relTime = Math.max(0, currentTimeSeconds - clipStart);
  const chunk =
    chunks.find((c) => relTime >= c.start - 0.001 && relTime <= c.end) ??
    (relTime < chunks[0].start && chunks[0].start <= 0.2 ? chunks[0] : null);

  if (!chunk) {
    return { lines: [], words: [], activeWordIndex: -1 };
  }

  let activeWordIndex = 0;
  for (let i = 0; i < chunk.words.length; i++) {
    const w = chunk.words[i];
    const nextStart = chunk.words[i + 1]?.start ?? chunk.end;
    if (relTime >= w.start - 0.001 && relTime <= nextStart) {
      activeWordIndex = i;
    }
  }
  const lines = splitCaptionWordsIntoBalancedLines(chunk.words).map((line) =>
    line.map((w) => w.word.trim())
  );

  return {
    lines,
    words: chunk.words.map((w) => w.word.trim()),
    activeWordIndex,
  };
}
