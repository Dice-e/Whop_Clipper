import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import type {
  ExportManifest,
  FinalCheckResult,
  FinalCheckWarning,
  FinalCheckWarningCode,
  Layer1CheckItem,
} from '../../src/types/clipper.ts';
import {
  extractSampleFrames,
  inspectLocalMediaFile,
  measureAudioLoudness,
} from '../media/localCliAdapter.ts';
import { getPublicLocalSettings } from '../settings.ts';
import {
  callOllamaChatJson,
  checkOllamaStatus,
  checkOllamaVisionSupport,
} from './ollamaAi.ts';

const execFileAsync = promisify(execFile);

const VALID_WARNING_CODES = new Set<FinalCheckWarningCode>([
  'subject_not_visible',
  'text_covering_subject',
  'required_text_missing',
  'weak_opening',
]);

function parseSrtTimestampSeconds(raw: string): number | null {
  const m = /^(\d{2}):(\d{2}):(\d{2})[,.](\d{3})$/.exec(raw.trim());
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

export function parseSrtCues(srtText: string): Array<{ start: number; end: number }> {
  const cues: Array<{ start: number; end: number }> = [];
  for (const line of srtText.split(/\r?\n/)) {
    const m = /^(\d{2}:\d{2}:\d{2}[,.]\d{3})\s+-->\s+(\d{2}:\d{2}:\d{2}[,.]\d{3})/.exec(line.trim());
    if (!m) continue;
    const start = parseSrtTimestampSeconds(m[1]);
    const end = parseSrtTimestampSeconds(m[2]);
    if (start !== null && end !== null) {
      cues.push({ start, end });
    }
  }
  return cues;
}

export async function runLayer1DeterministicChecks(params: {
  ffmpegPath: string;
  exportedFilePath: string;
  expectedDurationSeconds?: number;
  loudnessNormalizeEnabled?: boolean;
  captionsEnabled?: boolean;
  hasSpeech?: boolean;
  firstSpeechOffsetSeconds?: number | null;
  requireAudioStream?: boolean;
}): Promise<{
  passed: boolean;
  checks: Layer1CheckItem[];
  durationSeconds: number;
  hasAudioStream: boolean;
}> {
  const resolved = path.resolve(params.exportedFilePath);
  const checks: Layer1CheckItem[] = [];
  const manifestPath = resolved.replace(/\.mp4$/i, '.export.json');
  let manifest: ExportManifest | null = null;
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ExportManifest;
    } catch {
      manifest = null;
    }
  }

  const ffprobeBinary = params.ffmpegPath.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
  let width = 0;
  let height = 0;
  let durationSeconds = 0;
  let hasVideo = false;
  let hasAudio = false;
  let videoCodec = '';
  let audioCodec = '';
  let fileSizeBytes = 0;

  try {
    fileSizeBytes = fs.statSync(resolved).size;
  } catch {
    fileSizeBytes = 0;
  }

  try {
    const { stdout } = await execFileAsync(ffprobeBinary, [
      '-v',
      'quiet',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      resolved,
    ]);
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
      }>;
    };
    const streams = parsed.streams ?? [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    const audioStream = streams.find((s) => s.codec_type === 'audio');
    hasVideo = Boolean(videoStream);
    hasAudio = Boolean(audioStream);
    videoCodec = String(videoStream?.codec_name ?? '').trim().toLowerCase();
    audioCodec = String(audioStream?.codec_name ?? '').trim().toLowerCase();
    width = Number(videoStream?.width ?? 0);
    height = Number(videoStream?.height ?? 0);
    durationSeconds = Number(parsed.format?.duration ?? 0);
  } catch {
    checks.push({
      id: 'resolution_streams',
      label: 'Format & streams',
      status: 'warn',
      detail: 'Could not inspect exported MP4 with ffprobe.',
    });
    return { passed: false, checks, durationSeconds: 0, hasAudioStream: false };
  }

  // 1. Resolution & codec/stream checks
  const videoOk = hasVideo && width === 1080 && height === 1920 && videoCodec === 'h264';
  const audioOk = hasAudio ? audioCodec === 'aac' : !params.requireAudioStream;
  if (videoOk && audioOk) {
    checks.push({
      id: 'resolution_streams',
      label: 'Resolution & streams',
      status: 'pass',
      detail: hasAudio
        ? '1080x1920 vertical H.264 + AAC audio.'
        : '1080x1920 vertical H.264 video-only stream.',
    });
  } else {
    checks.push({
      id: 'resolution_streams',
      label: 'Resolution & streams',
      status: 'warn',
      detail: !hasVideo
        ? 'Exported file has no video stream.'
        : width !== 1080 || height !== 1920
          ? `Expected 1080x1920 but exported ${width}x${height}.`
          : videoCodec !== 'h264'
            ? `Expected H.264 video codec but found "${videoCodec || 'unknown'}".`
            : !hasAudio
              ? 'Expected audio stream is missing in exported MP4.'
              : `Expected AAC audio codec but found "${audioCodec || 'unknown'}".`,
    });
  }

  // 2. Duration accuracy (Items 6 & 7: never silently skip missing expectations, and never compare legacy trimmed/slow-mo clips against sourceEnd-sourceStart)
  const isLegacyUnplannedManifest = Boolean(
    manifest && (manifest.plannedDurationSeconds === undefined || manifest.plannedDurationSeconds === null)
  );
  const legacyHasDurationTransform = Boolean(
    manifest?.advancedEdits?.trimSilence ||
      (manifest?.advancedEdits?.keyMomentSlowMo !== undefined &&
        manifest.advancedEdits.keyMomentSlowMo < 1)
  );

  let expectedDur: number | null = null;
  let durationMissingReason = 'Expected clip duration is missing; duration cannot be verified.';

  if (
    params.expectedDurationSeconds !== undefined &&
    params.expectedDurationSeconds !== null &&
    Number.isFinite(params.expectedDurationSeconds) &&
    params.expectedDurationSeconds > 0
  ) {
    expectedDur = params.expectedDurationSeconds;
  } else if (
    manifest?.plannedDurationSeconds !== undefined &&
    manifest.plannedDurationSeconds !== null &&
    Number.isFinite(manifest.plannedDurationSeconds) &&
    manifest.plannedDurationSeconds > 0
  ) {
    expectedDur = manifest.plannedDurationSeconds;
  } else if (isLegacyUnplannedManifest) {
    if (legacyHasDurationTransform) {
      durationMissingReason =
        'Legacy manifest missing plannedDurationSeconds; duration not verified against silence trim or slow-mo.';
    } else {
      const linearSpan = Math.round((manifest!.sourceEndSeconds - manifest!.sourceStartSeconds) * 100) / 100;
      if (Number.isFinite(linearSpan) && linearSpan > 0) {
        expectedDur = linearSpan;
      } else {
        durationMissingReason = 'Legacy manifest missing plannedDurationSeconds; duration not verified.';
      }
    }
  }

  if (expectedDur !== null && durationSeconds > 0) {
    const diff = Math.abs(durationSeconds - expectedDur);
    checks.push({
      id: 'duration_match',
      label: 'Duration match',
      status: diff <= 0.5 ? 'pass' : 'warn',
      detail:
        diff <= 0.5
          ? `Exported ${durationSeconds.toFixed(2)}s matches planned ${expectedDur.toFixed(2)}s.`
          : `Duration mismatch: exported ${durationSeconds.toFixed(2)}s vs planned ${expectedDur.toFixed(2)}s.`,
    });
  } else {
    checks.push({
      id: 'duration_match',
      label: 'Duration match',
      status: 'warn',
      detail: durationMissingReason,
    });
  }

  // 3. Bitrate & file size sanity
  const kbps = durationSeconds > 0 ? (fileSizeBytes * 8) / durationSeconds / 1000 : 0;
  const mb = fileSizeBytes / (1024 * 1024);
  if (fileSizeBytes > 10_000 && kbps >= 150 && kbps <= 50_000) {
    checks.push({
      id: 'upload_sanity',
      label: 'File size & bitrate',
      status: 'pass',
      detail: `${mb.toFixed(1)} MB (${Math.round(kbps)} kbps) — ready for upload.`,
    });
  } else {
    checks.push({
      id: 'upload_sanity',
      label: 'File size & bitrate',
      status: 'warn',
      detail:
        fileSizeBytes <= 10_000
          ? 'Exported MP4 is unusually tiny or corrupt.'
          : `Unusual bitrate (${Math.round(kbps)} kbps, ${mb.toFixed(1)} MB).`,
    });
  }

  // 4. Loudness (-15.5 to -12.5 LUFS, peak <= -1.0 dBTP) — never fail open when omitted or unverified.
  const explicitLoudnessSetting =
    params.loudnessNormalizeEnabled !== undefined
      ? params.loudnessNormalizeEnabled
      : manifest?.loudnessNormalization?.enabled;
  if (!hasAudio) {
    checks.push({
      id: 'loudness_range',
      label: 'Audio loudness',
      status: 'info',
      detail: 'No audio stream (video-only clip).',
    });
  } else if (explicitLoudnessSetting === false) {
    checks.push({
      id: 'loudness_range',
      label: 'Audio loudness',
      status: 'info',
      detail: 'Loudness normalization disabled by clip settings.',
    });
  } else {
    const measured = await measureAudioLoudness(params.ffmpegPath, resolved);
    if (measured.ok && measured.lufs !== null && measured.truePeak !== null) {
      checks.push({
        id: 'loudness_range',
        label: 'Audio loudness',
        status: measured.inRange ? 'pass' : 'warn',
        detail:
          explicitLoudnessSetting === undefined
            ? `Loudness setting omitted; measured ${measured.lufs.toFixed(1)} LUFS, ${measured.truePeak.toFixed(1)} dBTP (target -14 LUFS <= -1.0 dBTP).`
            : `Measured ${measured.lufs.toFixed(1)} LUFS, ${measured.truePeak.toFixed(1)} dBTP (target -14 LUFS <= -1.0 dBTP).`,
      });
    } else {
      checks.push({
        id: 'loudness_range',
        label: 'Audio loudness',
        status: 'warn',
        detail: 'Audio loudness measurement failed (unmeasurable or silent track).',
      });
    }
  }

  // 5. Black opening & frozen first frames (>0.5s)
  try {
    const { stderr: openerLog } = await execFileAsync(
      params.ffmpegPath,
      [
        '-hide_banner',
        '-nostats',
        '-t',
        '2.5',
        '-i',
        resolved,
        '-an',
        '-vf',
        'blackdetect=d=0.5:pix_th=0.10,freezedetect=n=0.002:d=0.8',
        '-f',
        'null',
        '-',
      ],
      { maxBuffer: 8 * 1024 * 1024 }
    );

    const blackOpener = /black_start:\s*([\d.]+)\s+black_end:\s*([\d.]+)\s+black_duration:\s*([\d.]+)/.exec(
      openerLog
    );
    const hasBlackOpening = Boolean(blackOpener && Number(blackOpener[1]) <= 0.35 && Number(blackOpener[3]) > 0.5);
    checks.push({
      id: 'black_opening',
      label: 'Opening visibility',
      status: hasBlackOpening ? 'warn' : 'pass',
      detail: hasBlackOpening
        ? `Black opening detected (${Number(blackOpener![3]).toFixed(2)}s at start).`
        : 'No >0.5s black opening frame detected.',
    });

    const freezeOpener = /lavfi\.freezedetect\.freeze_start:\s*([\d.]+)/.exec(openerLog);
    const hasFrozenOpener = Boolean(freezeOpener && Number(freezeOpener[1]) <= 0.4);
    checks.push({
      id: 'freeze_opening',
      label: 'Opening motion',
      status: hasFrozenOpener ? 'warn' : 'pass',
      detail: hasFrozenOpener
        ? 'Opening frame appears frozen for >= 0.8s.'
        : 'Opening frames contain active visual change.',
    });
  } catch {
    checks.push({
      id: 'black_opening',
      label: 'Opening visibility',
      status: 'warn',
      detail: 'Could not run FFmpeg black/freeze opening inspection.',
    });
  }

  // 6. Captions sidecar existence & timing bounds
  const captionsOn = params.captionsEnabled ?? manifest?.captionsEnabled ?? false;
  const expectSpeech = params.hasSpeech ?? Boolean(manifest?.sidecars?.srtPath);
  if (captionsOn && expectSpeech) {
    const srtPath = manifest?.sidecars?.srtPath || resolved.replace(/\.mp4$/i, '.srt');
    if (!fs.existsSync(srtPath)) {
      checks.push({
        id: 'subtitles_sync',
        label: 'Subtitle sidecar & sync',
        status: 'warn',
        detail: 'Expected .srt subtitle sidecar was not created alongside MP4.',
      });
    } else {
      const cues = parseSrtCues(fs.readFileSync(srtPath, 'utf8'));
      const firstCue = cues[0];
      const lastCue = cues[cues.length - 1];
      const effectiveFirstSpeechOffset =
        params.firstSpeechOffsetSeconds !== undefined
          ? params.firstSpeechOffsetSeconds
          : manifest?.firstSpeechOffsetSeconds;
      const lateStart =
        effectiveFirstSpeechOffset !== undefined &&
        effectiveFirstSpeechOffset !== null &&
        firstCue &&
        firstCue.start - effectiveFirstSpeechOffset > 2.0;
      const earlyStart =
        effectiveFirstSpeechOffset !== undefined &&
        effectiveFirstSpeechOffset !== null &&
        firstCue &&
        effectiveFirstSpeechOffset - firstCue.start > 1.0;
      const pastEnd = Boolean(lastCue && durationSeconds > 0 && lastCue.end > durationSeconds + 0.55);
      const ok = cues.length > 0 && !lateStart && !earlyStart && !pastEnd;
      checks.push({
        id: 'subtitles_sync',
        label: 'Subtitle sidecar & sync',
        status: ok ? 'pass' : 'warn',
        detail:
          cues.length === 0
            ? 'Subtitle .srt file has 0 cues.'
            : lateStart
              ? `First caption at ${firstCue.start.toFixed(1)}s lags >2s behind first spoken word.`
              : earlyStart
                ? `First caption at ${firstCue.start.toFixed(1)}s starts >1s before first spoken word (${effectiveFirstSpeechOffset!.toFixed(1)}s).`
                : pastEnd
                  ? `Last caption ends at ${lastCue.end.toFixed(1)}s past clip end (${durationSeconds.toFixed(1)}s).`
                  : `${cues.length} subtitle cues aligned within clip runtime.`,
      });
    }
  }

  const passed = checks.every((c) => c.status !== 'warn');
  return { passed, checks, durationSeconds, hasAudioStream: hasAudio };
}

export async function runPostExportFinalCheck(params: {
  exportedFilePath: string;
  hookText?: string;
  requiredOverlayText?: string;
  expectedDurationSeconds?: number;
  loudnessNormalizeEnabled?: boolean;
  captionsEnabled?: boolean;
  hasSpeech?: boolean;
  firstSpeechOffsetSeconds?: number | null;
  requireAudioStream?: boolean;
  forceLocalFiles?: boolean;
}): Promise<FinalCheckResult> {
  const settings = getPublicLocalSettings();
  const resolvedExport = params.exportedFilePath ? path.resolve(params.exportedFilePath) : '';

  if (
    (!params.forceLocalFiles && settings.mediaMode !== 'local') ||
    !resolvedExport ||
    !fs.existsSync(resolvedExport)
  ) {
    return {
      checked: false,
      usedVision: false,
      modelUsed: '',
      layer1Passed: false,
      layer1Checks: [],
      layer2Status: settings.mediaMode !== 'local' ? 'skipped_preview' : 'error',
      warnings: [],
      notes:
        settings.mediaMode !== 'local'
          ? 'Preview mode active: deterministic QA and vision checks run after real local FFmpeg export.'
          : 'Exported video file not found on disk for final check.',
    };
  }

  // Layer 1 always runs on local exported MP4s — even if Ollama is offline.
  const layer1 = await runLayer1DeterministicChecks({
    ffmpegPath: settings.ffmpegPath,
    exportedFilePath: resolvedExport,
    expectedDurationSeconds: params.expectedDurationSeconds,
    loudnessNormalizeEnabled: params.loudnessNormalizeEnabled,
    captionsEnabled: params.captionsEnabled,
    hasSpeech: params.hasSpeech,
    firstSpeechOffsetSeconds: params.firstSpeechOffsetSeconds,
    requireAudioStream: params.requireAudioStream,
  });

  const layer1WarnCount = layer1.checks.filter((c) => c.status === 'warn').length;
  const layer1Summary = layer1.passed
    ? `Technical QA passed (${layer1.checks.length} checks).`
    : `Technical QA flagged ${layer1WarnCount} ${layer1WarnCount === 1 ? 'issue' : 'issues'}.`;

  // Layer 2: optional Ollama vision review
  const ollama = await checkOllamaStatus();
  const model = ollama.online ? ollama.selectedModel : '';
  if (!ollama.online || !model) {
    return {
      checked: true,
      usedVision: false,
      modelUsed: '',
      layer1Passed: layer1.passed,
      layer1Checks: layer1.checks,
      layer2Status: 'skipped_offline',
      warnings: [],
      notes: `${layer1Summary} Ollama vision check skipped (offline).`,
    };
  }

  const hasVision = await checkOllamaVisionSupport(ollama.baseUrl, model);
  if (!hasVision) {
    return {
      checked: true,
      usedVision: false,
      modelUsed: model,
      layer1Passed: layer1.passed,
      layer1Checks: layer1.checks,
      layer2Status: 'skipped_no_vision',
      warnings: [],
      notes: `${layer1Summary} Vision check skipped ("${model}" does not support vision).`,
    };
  }

  const mediaInfo = await inspectLocalMediaFile(settings.ffmpegPath, resolvedExport).catch(() => null);
  const probedDur =
    mediaInfo?.durationSeconds && mediaInfo.durationSeconds > 0
      ? mediaInfo.durationSeconds
      : layer1.durationSeconds;
  const duration = Math.max(1, probedDur || 1);

  const rawTimestamps = [
    Math.min(0.4, Math.max(0.1, duration * 0.08)),
    duration * 0.2,
    duration * 0.4,
    duration * 0.6,
    duration * 0.8,
    Math.max(0.5, duration * 0.92),
  ];
  const timestamps = Array.from(
    new Set(rawTimestamps.map((t) => Math.round(Math.max(0.05, Math.min(duration - 0.05, t)) * 100) / 100))
  ).sort((a, b) => a - b);

  const requiredText = (params.requiredOverlayText || '').trim();
  const hookText = (params.hookText || '').trim();

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whop-clipper-finalcheck-'));
  try {
    const frameFiles = await extractSampleFrames(
      settings.ffmpegPath,
      resolvedExport,
      timestamps,
      tempDir,
      false,
      432
    );

    if (frameFiles.length === 0) {
      return {
        checked: true,
        usedVision: false,
        modelUsed: model,
        layer1Passed: layer1.passed,
        layer1Checks: layer1.checks,
        layer2Status: 'error',
        warnings: [],
        notes: `${layer1Summary} Could not extract frames for vision check.`,
      };
    }

    const imagesBase64 = frameFiles.map((filePath) => fs.readFileSync(filePath).toString('base64'));

    const res = await callOllamaChatJson<{ warnings?: unknown }>({
      baseUrl: ollama.baseUrl,
      model,
      system: [
        'You inspect sampled frames from an exported 9:16 vertical short video and list WARNINGS ONLY.',
        'If everything looks good, return {"warnings":[]}. Do NOT output praise, tips, or filler.',
        'Check ONLY these four failure conditions:',
        '1. "subject_not_visible": main subject or key action is cropped off, out of frame, or obscured.',
        '2. "text_covering_subject": hook text, captions, or overlays cover the main subject face or key action.',
        requiredText
          ? `3. "required_text_missing": required campaign on-screen text ("${requiredText}") is missing or unreadable.`
          : '3. Do NOT report "required_text_missing" because no required campaign text is configured.',
        '4. "weak_opening": opening frame(s) are blank, blurry, or lack a clear visual subject/hook.',
        'Never invent scores, results, quotes, or discounts.',
        'Reply strictly in JSON: {"warnings":[{"code":"subject_not_visible"|"text_covering_subject"|"required_text_missing"|"weak_opening","message":"short warning under 16 words","timestampSeconds":number}]}.',
      ].join(' '),
      user: JSON.stringify({
        frameTimestampsSeconds: timestamps,
        hookText: hookText || null,
        requiredOverlayText: requiredText || null,
      }),
      imagesBase64,
      numCtx: 8192,
      timeoutMs: 45000,
    });

    if (!res.ok) {
      return {
        checked: true,
        usedVision: false,
        modelUsed: model,
        layer1Passed: layer1.passed,
        layer1Checks: layer1.checks,
        layer2Status: 'error',
        warnings: [],
        notes: `${layer1Summary} Vision check failed (${res.error}). Clip settings untouched.`,
      };
    }

    if (!Array.isArray(res.data?.warnings)) {
      return {
        checked: true,
        usedVision: false,
        modelUsed: model,
        layer1Passed: layer1.passed,
        layer1Checks: layer1.checks,
        layer2Status: 'error',
        warnings: [],
        notes: `${layer1Summary} Ollama returned invalid JSON (missing warnings array).`,
      };
    }

    const warnings: FinalCheckWarning[] = [];
    for (const item of res.data.warnings) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const code = String(obj.code || '').trim() as FinalCheckWarningCode;
      if (!VALID_WARNING_CODES.has(code)) continue;
      if (code === 'required_text_missing' && !requiredText) continue;

      const message =
        typeof obj.message === 'string' && obj.message.trim()
          ? obj.message.trim().slice(0, 140)
          : code.replace(/_/g, ' ');
      const tsNum = Number(obj.timestampSeconds);
      warnings.push({
        code,
        message,
        ...(Number.isFinite(tsNum) && tsNum >= 0 ? { timestampSeconds: Math.round(tsNum * 10) / 10 } : {}),
      });
      if (warnings.length >= 8) break;
    }

    return {
      checked: true,
      usedVision: true,
      modelUsed: model,
      layer1Passed: layer1.passed,
      layer1Checks: layer1.checks,
      layer2Status: 'ran',
      warnings,
      notes:
        warnings.length === 0
          ? `${layer1Summary} Vision QA passed (${model}, ${frameFiles.length} frames).`
          : `${layer1Summary} Vision QA flagged ${warnings.length} ${warnings.length === 1 ? 'warning' : 'warnings'} (${model}).`,
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
    } catch {
      // ignore temp cleanup errors
    }
  }
}
