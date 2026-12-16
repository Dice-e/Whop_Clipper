import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  KeyMomentSlowMo,
  KeyMomentSuggestion,
  ResolvedVideoType,
} from '../../src/types/clipper.ts';
import { getCampaignById, getClipById } from '../db.ts';
import { extractSampleFrames, inspectLocalMediaFile } from '../media/localCliAdapter.ts';
import { getPublicLocalSettings } from '../settings.ts';
import {
  callOllamaChatJson,
  checkOllamaStatus,
  checkOllamaVisionSupport,
} from './ollamaAi.ts';

export async function findLoudestTimestampInRange(
  ffmpegPath: string,
  inputPath: string,
  audioStreamSpecifier: string,
  startSeconds: number,
  endSeconds: number
): Promise<number | null> {
  const span = Math.max(1, endSeconds - startSeconds);
  const sampleRate = 2000;
  const bucketSize = 500; // 0.25s buckets for tighter peak localization inside a clip
  const buckets: number[] = [];

  await new Promise<void>((resolve) => {
    const child = spawn(
      ffmpegPath,
      [
        '-hide_banner',
        '-nostats',
        '-ss',
        String(Math.max(0, startSeconds)),
        '-to',
        String(endSeconds),
        '-i',
        path.resolve(inputPath),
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

    child.stdout.on('data', (chunk: Buffer) => {
      const buf = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      const usable = buf.length - (buf.length % 2);
      carry = buf.subarray(usable);
      for (let off = 0; off < usable; off += 2) {
        const sample = buf.readInt16LE(off) / 32768;
        sumSq += sample * sample;
        count += 1;
        if (count >= bucketSize) {
          buckets.push(Math.sqrt(sumSq / count));
          sumSq = 0;
          count = 0;
        }
      }
    });

    child.on('error', () => resolve());
    child.on('close', () => {
      if (count > 80) buckets.push(Math.sqrt(sumSq / count));
      resolve();
    });
  });

  if (buckets.length === 0) return null;
  let bestIdx = 0;
  let bestVal = -1;
  for (let i = 0; i < buckets.length; i++) {
    if (buckets[i] > bestVal) {
      bestVal = buckets[i];
      bestIdx = i;
    }
  }

  const peakAbs = startSeconds + (bestIdx + 0.5) * 0.25;
  return Math.max(startSeconds + 0.5, Math.min(startSeconds + span - 0.1, peakAbs));
}

function clampCoord(val: unknown, fallback: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.round(Math.max(0.05, Math.min(0.95, num)) * 100) / 100;
}

export async function suggestKeyMomentForClip(
  clipId: string,
  requestedVideoType?: ResolvedVideoType
): Promise<KeyMomentSuggestion> {
  const clip = getClipById(clipId);
  if (!clip) {
    throw new Error('Clip not found.');
  }

  const campaign = getCampaignById(clip.campaignId);
  const settings = getPublicLocalSettings();
  const resolvedInput = clip.sourceFilePath ? path.resolve(clip.sourceFilePath) : '';
  const hasLocalFile = Boolean(settings.mediaMode === 'local' && resolvedInput && fs.existsSync(resolvedInput));

  const mediaInfo = hasLocalFile
    ? await inspectLocalMediaFile(settings.ffmpegPath, resolvedInput).catch(() => null)
    : null;

  const clipStart = clip.startSeconds;
  const clipEnd = Math.max(clipStart + 1, clip.endSeconds);
  const clipSpan = clipEnd - clipStart;

  // Locate loudest audio peak inside [clipStart, clipEnd]
  let peakAbs: number | null = null;
  if (hasLocalFile && mediaInfo?.audioStreamSpecifier) {
    peakAbs = await findLoudestTimestampInRange(
      settings.ffmpegPath,
      resolvedInput,
      mediaInfo.audioStreamSpecifier,
      clipStart,
      clipEnd
    );
  }

  // Fallback suggestion: 2 seconds before the loudness peak (or clip midpoint)
  const fallbackAnchor = peakAbs ?? clipStart + Math.min(clipSpan * 0.65, clipSpan);
  const fallbackEnd = Math.round(Math.min(clipEnd, Math.max(clipStart + 1.5, fallbackAnchor)) * 10) / 10;
  const fallbackStart = Math.round(Math.max(clipStart, fallbackEnd - 2.0) * 10) / 10;

  const inferredType: ResolvedVideoType =
    requestedVideoType ||
    (/sport|game|match|popdarts|pickleball|goal|score/i.test(campaign?.name || '') ? 'sports' : 'other');

  const ollama = await checkOllamaStatus();
  const model = ollama.online ? ollama.selectedModel : '';
  const hasVision = Boolean(ollama.online && model) && (await checkOllamaVisionSupport(ollama.baseUrl, model));

  if (!ollama.online || !model || !hasVision || !hasLocalFile) {
    const why = !ollama.online
      ? 'Ollama offline'
      : !hasVision
        ? `Model "${model}" is not a vision model`
        : 'Preview mode (no local video file)';

    return {
      startSeconds: fallbackStart,
      endSeconds: fallbackEnd,
      zoomCenterX: 0.5,
      zoomCenterY: 0.5,
      slowMo: inferredType === 'sports' || inferredType === 'gaming' ? 0.75 : 1,
      zoom: true,
      reason: peakAbs !== null
        ? '2 seconds leading into the strongest loudness peak'
        : 'Peak action window near clip climax',
      usedAi: false,
      usedVision: false,
      modelUsed: model,
      notes: `${why}. Suggested the 2 seconds before ${peakAbs !== null ? `the loudness peak (${peakAbs.toFixed(1)}s)` : 'the clip midpoint'}. Click Apply to enable.`,
    };
  }

  // Extract closely-spaced frames (~0.6s apart, 8 frames) around the candidate moment
  const searchStart = Math.max(clipStart, fallbackStart - 2.0);
  const searchEnd = Math.min(clipEnd, fallbackEnd + 2.0);
  const searchSpan = Math.max(1.5, searchEnd - searchStart);
  const frameCount = 8;
  const timestamps = Array.from({ length: frameCount }, (_, idx) =>
    Math.round((searchStart + ((idx + 0.5) / frameCount) * searchSpan) * 100) / 100
  );

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whop-clipper-km-'));
  try {
    const files = await extractSampleFrames(
      settings.ffmpegPath,
      resolvedInput,
      timestamps,
      tempDir,
      Boolean(mediaInfo?.isHdr),
      432
    );
    const imagesBase64 = files.map((f) => fs.readFileSync(f).toString('base64'));

    const res = await callOllamaChatJson<{
      startSeconds?: unknown;
      endSeconds?: unknown;
      zoomCenterX?: unknown;
      zoomCenterY?: unknown;
      slowMo?: unknown;
      zoom?: unknown;
      reason?: unknown;
    }>({
      baseUrl: ollama.baseUrl,
      model,
      system: [
        'Inspect these closely-spaced frames from a short video clip and suggest the single best <=3 second Key Moment.',
        'Decide whether slow motion (1 = Off, 0.75, or 0.5) and/or 1.3x zoom helps this video type, plus normalized zoom center (zoomCenterX, zoomCenterY between 0.1 and 0.9 where the subject/action sits).',
        'For talking videos, slowMo should normally be 1 (Off) unless a strong physical reaction happens.',
        'Never invent scores, results, quotes, or discounts.',
        'Reply strictly in JSON: {"startSeconds":number,"endSeconds":number,"zoomCenterX":0.5,"zoomCenterY":0.5,"slowMo":1|0.75|0.5,"zoom":true|false,"reason":"under 12 words"}.',
      ].join(' '),
      user: JSON.stringify({
        videoType: inferredType,
        clipStartSeconds: clipStart,
        clipEndSeconds: clipEnd,
        audioPeakSeconds: peakAbs,
        frameTimestampsSeconds: timestamps,
        campaignName: campaign?.name || '',
      }),
      imagesBase64,
      numCtx: 8192,
      timeoutMs: 45000,
    });

    if (!res.ok) {
      return {
        startSeconds: fallbackStart,
        endSeconds: fallbackEnd,
        zoomCenterX: 0.5,
        zoomCenterY: 0.5,
        slowMo: inferredType === 'sports' || inferredType === 'gaming' ? 0.75 : 1,
        zoom: true,
        reason: '2 seconds before the loudness peak (AI fallback)',
        usedAi: false,
        usedVision: false,
        modelUsed: model,
        notes: `${res.error} Kept 2s pre-peak suggestion; current clip settings untouched.`,
      };
    }

    const rawStart = Number(res.data.startSeconds);
    const rawEnd = Number(res.data.endSeconds);
    let suggestedStart = fallbackStart;
    let suggestedEnd = fallbackEnd;
    if (Number.isFinite(rawStart) && Number.isFinite(rawEnd) && rawEnd > rawStart + 0.3) {
      suggestedStart = Math.max(clipStart, Math.min(clipEnd - 0.5, rawStart));
      suggestedEnd = Math.min(clipEnd, suggestedStart + 3.0, Math.max(suggestedStart + 0.5, rawEnd));
    }

    const rawSlowMo = Number(res.data.slowMo);
    const slowMo: KeyMomentSlowMo =
      rawSlowMo === 0.5 ? 0.5 : rawSlowMo === 0.75 ? 0.75 : 1;
    const zoom = typeof res.data.zoom === 'boolean' ? res.data.zoom : true;
    const zoomCenterX = clampCoord(res.data.zoomCenterX, 0.5);
    const zoomCenterY = clampCoord(res.data.zoomCenterY, 0.5);
    const reason =
      typeof res.data.reason === 'string' && res.data.reason.trim()
        ? res.data.reason.trim().slice(0, 90)
        : 'Visual climax & focal point detected';

    return {
      startSeconds: Math.round(suggestedStart * 10) / 10,
      endSeconds: Math.round(suggestedEnd * 10) / 10,
      zoomCenterX,
      zoomCenterY,
      slowMo,
      zoom,
      reason,
      usedAi: true,
      usedVision: true,
      modelUsed: model,
      notes: `Suggested by ${model} vision (${suggestedStart.toFixed(1)}s–${suggestedEnd.toFixed(1)}s). Click Apply to turn it on.`,
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
    } catch {
      // ignore temp cleanup errors
    }
  }
}
