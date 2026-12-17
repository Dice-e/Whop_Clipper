export function parseCampaignLengthBounds(rules: string[]): {
  minSeconds: number;
  maxSeconds: number;
} {
  let minSeconds = 25;
  let maxSeconds = 45;
  const text = rules.join('\n');

  const rangeMatch =
    /\b(\d{1,3})\s*(?:-|–|—|to)\s*(\d{1,3})\s*(?:s|sec|secs|second|seconds)\b/i.exec(text) ||
    /\bbetween\s+(\d{1,3})\s+and\s+(\d{1,3})\s*(?:s|sec|secs|second|seconds)\b/i.exec(text);
  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && a >= 3 && b > a && b <= 180) {
      return { minSeconds: a, maxSeconds: b };
    }
  }

  const minMatch =
    /\b(?:at\s+least|min(?:imum)?(?:\s+of)?)\s+(\d{1,3})\s*(?:s|sec|secs|second|seconds)\b/i.exec(text) ||
    /\b(\d{1,3})\s*\+\s*(?:s|sec|secs|second|seconds)\b/i.exec(text);
  if (minMatch) {
    const v = Number(minMatch[1]);
    if (Number.isFinite(v) && v >= 3 && v <= 90) {
      minSeconds = v;
    }
  }

  const maxMatch =
    /\b(?:under|max(?:imum)?(?:\s+of)?|up\s+to|no\s+more\s+than)\s+(\d{1,3})\s*(?:s|sec|secs|second|seconds)\b/i.exec(
      text
    );
  if (maxMatch) {
    const v = Number(maxMatch[1]);
    if (Number.isFinite(v) && v > minSeconds && v <= 180) {
      maxSeconds = v;
    }
  }

  return {
    minSeconds,
    maxSeconds: Math.max(minSeconds + 5, maxSeconds),
  };
}

/**
 * Item 12: Caps edited candidate boundaries by campaign max length and, when source duration
 * is known (> 0), by sourceDuration. Unknown source duration must never grant a larger (e.g. 600s) cap.
 */
export function clampCandidateEditWindow(params: {
  currentStart: number;
  currentEnd: number;
  patchStart?: number;
  patchEnd?: number;
  sourceDuration: number | null | undefined;
  campaignMaxSeconds: number;
}): { startSeconds: number; endSeconds: number } {
  const maxSpan = Math.max(2, Number.isFinite(params.campaignMaxSeconds) ? params.campaignMaxSeconds : 45);
  const hasKnownDuration =
    params.sourceDuration !== null &&
    params.sourceDuration !== undefined &&
    Number.isFinite(params.sourceDuration) &&
    params.sourceDuration > 0;
  const knownDuration = hasKnownDuration ? Number(params.sourceDuration) : null;

  const refEnd =
    params.patchEnd !== undefined && Number.isFinite(params.patchEnd)
      ? Number(params.patchEnd)
      : params.currentEnd;

  const upperStartBound =
    knownDuration !== null
      ? Math.max(0, Math.round((knownDuration - 1) * 100) / 100)
      : params.patchEnd !== undefined
        ? Math.max(0, Math.round((refEnd - 1) * 100) / 100)
        : Math.max(0, Math.round((params.currentEnd - 1) * 100) / 100);

  const nextStart =
    params.patchStart !== undefined
      ? Math.max(0, Math.min(upperStartBound, Math.round(params.patchStart * 100) / 100))
      : Math.max(0, Math.round(params.currentStart * 100) / 100);

  const rawEnd =
    params.patchEnd !== undefined
      ? Math.round(params.patchEnd * 100) / 100
      : Math.round(params.currentEnd * 100) / 100;

  const maxAllowedEnd =
    knownDuration !== null
      ? Math.min(knownDuration, nextStart + maxSpan)
      : nextStart + maxSpan;

  const nextEnd = Math.round(
    Math.min(maxAllowedEnd, Math.max(nextStart + 1, rawEnd)) * 100
  ) / 100;

  return {
    startSeconds: nextStart,
    endSeconds: Math.max(nextStart + 1, nextEnd),
  };
}

