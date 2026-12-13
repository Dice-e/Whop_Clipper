import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  FinalCheckResult,
  FinalCheckWarning,
  FinalCheckWarningCode,
} from '../../src/types/clipper.ts';
import { extractSampleFrames, inspectLocalMediaFile } from '../media/localCliAdapter.ts';
import { getPublicLocalSettings } from '../settings.ts';
import {
  callOllamaChatJson,
  checkOllamaStatus,
  checkOllamaVisionSupport,
} from './ollamaAi.ts';

const VALID_WARNING_CODES = new Set<FinalCheckWarningCode>([
  'subject_not_visible',
  'text_covering_subject',
  'required_text_missing',
  'weak_opening',
]);

export async function runPostExportFinalCheck(params: {
  exportedFilePath: string;
  hookText?: string;
  requiredOverlayText?: string;
}): Promise<FinalCheckResult> {
  const settings = getPublicLocalSettings();
  const resolvedExport = params.exportedFilePath ? path.resolve(params.exportedFilePath) : '';

  if (settings.mediaMode !== 'local' || !resolvedExport || !fs.existsSync(resolvedExport)) {
    return {
      checked: false,
      usedVision: false,
      modelUsed: '',
      warnings: [],
      notes:
        settings.mediaMode !== 'local'
          ? 'Preview mode active: Final AI frame check runs after real local FFmpeg export.'
          : 'Exported video file not found on disk for AI final check.',
    };
  }

  const ollama = await checkOllamaStatus();
  const model = ollama.online ? ollama.selectedModel : '';
  if (!ollama.online || !model) {
    return {
      checked: false,
      usedVision: false,
      modelUsed: model,
      warnings: [],
      notes: 'Ollama is offline — final check skipped. Current clip settings were kept.',
    };
  }

  const hasVision = await checkOllamaVisionSupport(ollama.baseUrl, model);
  if (!hasVision) {
    return {
      checked: false,
      usedVision: false,
      modelUsed: model,
      warnings: [],
      notes: `Selected model "${model}" does not support vision — final check skipped.`,
    };
  }

  const mediaInfo = await inspectLocalMediaFile(settings.ffmpegPath, resolvedExport).catch(() => null);
  const duration = Math.max(1, mediaInfo?.durationSeconds || 10);

  // Sample opening frame first plus evenly distributed frames across the exported clip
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
      false, // exported 9:16 video is already tonemapped to SDR yuv420p
      432
    );

    if (frameFiles.length === 0) {
      return {
        checked: false,
        usedVision: false,
        modelUsed: model,
        warnings: [],
        notes: 'Could not extract frames from exported video for final check.',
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
        checked: false,
        usedVision: false,
        modelUsed: model,
        warnings: [],
        notes: `${res.error} Final check did not change any clip settings.`,
      };
    }

    if (!Array.isArray(res.data?.warnings)) {
      return {
        checked: false,
        usedVision: false,
        modelUsed: model,
        warnings: [],
        notes: 'Ollama returned invalid JSON (missing warnings array). Current clip settings were kept.',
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
      warnings,
      notes:
        warnings.length === 0
          ? `Final check passed with 0 warnings (${model}, ${frameFiles.length} frames checked).`
          : `Final check found ${warnings.length} ${warnings.length === 1 ? 'warning' : 'warnings'} (${model}).`,
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
}
