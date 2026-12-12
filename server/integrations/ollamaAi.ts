import type {
  AiDraftHooksInput,
  AiDraftHooksResult,
  OllamaStatusResult,
  TranscriptSegmentSuggestion,
  VideoZoomMode,
} from '../../src/types/clipper.ts';
import { readRawLocalSettings, validateLoopbackOllamaUrl } from '../settings.ts';

interface OllamaTagsResponse {
  models?: Array<{
    name?: string;
    model?: string;
  }>;
}

interface OllamaChatResponse {
  message?: {
    content?: string;
  };
}

export async function checkOllamaStatus(overrideUrl?: string): Promise<OllamaStatusResult> {
  const settings = readRawLocalSettings();
  const baseUrl =
    typeof overrideUrl === 'string' && overrideUrl.trim()
      ? validateLoopbackOllamaUrl(overrideUrl)
      : validateLoopbackOllamaUrl(settings.ollamaUrl);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);

  try {
    const res = await fetch(`${baseUrl}/api/tags`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });

    if (!res.ok) {
      return {
        online: false,
        baseUrl,
        selectedModel: settings.ollamaModel,
        models: [],
        notes: `Ollama responded with HTTP ${res.status} at ${baseUrl}. Make sure Ollama is running locally.`,
      };
    }

    const data = (await res.json().catch(() => ({}))) as OllamaTagsResponse;
    const rawModels = Array.isArray(data.models) ? data.models : [];
    const seen = new Set<string>();
    const models: string[] = [];

    for (const entry of rawModels) {
      const name = (entry.name || entry.model || '').trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        models.push(name);
      }
    }

    const selectedModel =
      settings.ollamaModel && models.includes(settings.ollamaModel)
        ? settings.ollamaModel
        : models[0] || '';

    const notes =
      models.length === 0
        ? `Connected to Ollama at ${baseUrl}, but no models are installed yet. Run: ollama pull llama3.2`
        : `Connected to Ollama (${models.length} local ${models.length === 1 ? 'model' : 'models'} ready).`;

    return {
      online: true,
      baseUrl,
      selectedModel,
      models,
      notes,
    };
  } catch {
    return {
      online: false,
      baseUrl,
      selectedModel: settings.ollamaModel,
      models: [],
      notes: `Ollama is not running at ${baseUrl}. Install Ollama (winget install Ollama.Ollama) and pull a model (ollama pull llama3.2).`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

function parseDraftJson(rawText: string): {
  hooks: string[];
  caption: string;
  hashtags: string;
} {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    const parsed = JSON.parse(cleaned) as {
      hooks?: unknown;
      caption?: unknown;
      hashtags?: unknown;
    };

    const hooks = Array.isArray(parsed.hooks)
      ? parsed.hooks
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => item.trim().slice(0, 90))
          .slice(0, 3)
      : [];

    const caption =
      typeof parsed.caption === 'string' && parsed.caption.trim()
        ? parsed.caption.trim().slice(0, 600)
        : '';

    let hashtags = '';
    if (typeof parsed.hashtags === 'string') {
      hashtags = parsed.hashtags.trim().slice(0, 220);
    } else if (Array.isArray(parsed.hashtags)) {
      hashtags = parsed.hashtags
        .filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
        .map((h) => (h.trim().startsWith('#') ? h.trim() : `#${h.trim()}`))
        .join(' ')
        .slice(0, 220);
    }

    if (hooks.length > 0 || caption || hashtags) {
      return { hooks, caption, hashtags };
    }
  } catch {
    // Fall back to line parsing below
  }

  const lines = cleaned
    .split('\n')
    .map((line) => line.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter(Boolean);

  return {
    hooks: lines.slice(0, 3).map((l) => l.slice(0, 90)),
    caption: lines.slice(0, 2).join(' ').slice(0, 400),
    hashtags: '#clips #shorts',
  };
}

export async function generateClipHooksAndCaption(
  input: AiDraftHooksInput
): Promise<AiDraftHooksResult> {
  const transcript = typeof input.transcript === 'string' ? input.transcript.trim().slice(0, 3500) : '';
  const clipTitle = typeof input.clipTitle === 'string' ? input.clipTitle.trim().slice(0, 180) : '';

  if (!transcript && !clipTitle) {
    throw new Error('Add spoken transcript text or a clip title first so local AI has context to draft from.');
  }

  const status = await checkOllamaStatus();
  if (!status.online) {
    throw new Error(status.notes);
  }

  const requestedModel = typeof input.model === 'string' ? input.model.trim() : '';
  const modelUsed =
    requestedModel && status.models.includes(requestedModel) ? requestedModel : status.selectedModel;

  if (!modelUsed) {
    throw new Error('Ollama is running, but no models are installed. Open PowerShell and run: ollama pull llama3.2');
  }

  const campaignName = typeof input.campaignName === 'string' ? input.campaignName.trim().slice(0, 140) : '';
  const platform = input.platform || 'TikTok';
  const rules = Array.isArray(input.campaignRules)
    ? input.campaignRules
        .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
        .map((r) => r.trim().slice(0, 180))
        .slice(0, 8)
    : [];

  const userPromptParts = [
    `Target Platform: ${platform}`,
    campaignName ? `Campaign: ${campaignName}` : '',
    rules.length > 0 ? `Campaign Rules to Follow:\n- ${rules.join('\n- ')}` : '',
    clipTitle ? `Current Clip Title: ${clipTitle}` : '',
    transcript ? `Spoken Clip Transcript:\n"""\n${transcript}\n"""` : '',
  ].filter(Boolean);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);

  try {
    const res = await fetch(`${status.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: modelUsed,
        stream: false,
        format: 'json',
        messages: [
          {
            role: 'system',
            content:
              'You are a short-form viral video editor writing titles, captions, and hashtags for Whop clipping campaigns. Reply strictly with valid JSON containing exactly: "hooks" (array of 3 catchy short-form titles under 60 characters each), "caption" (1-2 punchy sentences ready for posting on the target platform while respecting any campaign rules), and "hashtags" (4-6 space-separated lowercase hashtags starting with #).',
          },
          {
            role: 'user',
            content: userPromptParts.join('\n\n'),
          },
        ],
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Ollama generation failed (HTTP ${res.status}): ${errText || res.statusText}`);
    }

    const payload = (await res.json()) as OllamaChatResponse;
    const rawContent = payload.message?.content?.trim() || '';
    if (!rawContent) {
      throw new Error(`Model "${modelUsed}" returned an empty response.`);
    }

    const parsed = parseDraftJson(rawContent);
    return {
      hooks: parsed.hooks,
      caption: parsed.caption,
      hashtags: parsed.hashtags,
      modelUsed,
      notes: `Generated locally via Ollama (${modelUsed}).`,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`Ollama model "${modelUsed}" timed out after 45s. Try a smaller model such as llama3.2.`);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

export interface AutoClipSuggestionPick {
  startSeconds: number;
  endSeconds: number;
  title: string;
  hookText: string;
  transcriptText: string;
  zoomMode: VideoZoomMode;
}

export async function autoSuggestBestClips(input: {
  segments: TranscriptSegmentSuggestion[];
  campaignName?: string;
  campaignRules?: string[];
  maxClips?: number;
}): Promise<{
  picks: AutoClipSuggestionPick[];
  usedAi: boolean;
  modelUsed: string;
  notes: string;
}> {
  const segments = Array.isArray(input.segments) ? input.segments : [];
  if (segments.length === 0) {
    throw new Error('No transcript segments available yet. Transcribe the video first.');
  }

  const maxClips = Math.min(5, Math.max(1, Number(input.maxClips) || 3));
  const status = await checkOllamaStatus();

  const scoreDeterministic = (seg: TranscriptSegmentSuggestion): number => {
    const words = seg.transcript.trim().split(/\s+/).filter(Boolean).length;
    const hookWords =
      (seg.transcript.match(/\b(why|how|secret|mistake|never|always|first|most|wait|stop|crazy|truth|best|actually|\$\d+)\b/gi) ?? [])
        .length;
    return (seg.confidence || 0.8) * 10 + Math.min(12, words * 0.25) + hookWords * 2.5;
  };

  const makeFallbackHook = (seg: TranscriptSegmentSuggestion): string => {
    const firstSentence = seg.transcript.split(/[.!?]/)[0]?.trim() || seg.title;
    return firstSentence.slice(0, 58);
  };

  const buildDeterministicPicks = (): AutoClipSuggestionPick[] => {
    const ranked = [...segments]
      .map((seg, idx) => ({ seg, idx, score: scoreDeterministic(seg) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, maxClips)
      .sort((a, b) => a.seg.startSeconds - b.seg.startSeconds);

    return ranked.map(({ seg }, i) => ({
      startSeconds: seg.startSeconds,
      endSeconds: seg.endSeconds,
      title: seg.title.slice(0, 120),
      hookText: makeFallbackHook(seg),
      transcriptText: seg.transcript,
      zoomMode: i % 2 === 0 ? 'slow-push' : 'punch-in',
    }));
  };

  if (!status.online || !status.selectedModel) {
    const picks = buildDeterministicPicks();
    return {
      picks,
      usedAi: false,
      modelUsed: '',
      notes: `Auto-selected top ${picks.length} high-density moments from Whisper transcript.`,
    };
  }

  const compactSegments = segments.slice(0, 20).map((seg, idx) => ({
    index: idx,
    startSeconds: seg.startSeconds,
    endSeconds: seg.endSeconds,
    transcript: seg.transcript.slice(0, 320),
  }));

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 35000);

  try {
    const res = await fetch(`${status.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: status.selectedModel,
        stream: false,
        format: 'json',
        messages: [
          {
            role: 'system',
            content:
              `You select the top ${maxClips} viral short-form moments from transcript segments. Reply strictly in JSON: {"picks":[{"segmentIndex":0,"title":"short clip title","hookText":"punchy 5-8 word on-screen top hook","zoomMode":"slow-push"|"punch-in"}]}.`,
          },
          {
            role: 'user',
            content: JSON.stringify({
              campaignName: input.campaignName || '',
              rules: (input.campaignRules || []).slice(0, 6),
              segments: compactSegments,
            }),
          },
        ],
      }),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const payload = (await res.json()) as OllamaChatResponse;
    const raw = (payload.message?.content || '')
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    const parsed = JSON.parse(raw) as { picks?: unknown };
    const rawPicks = Array.isArray(parsed?.picks) ? parsed.picks : [];
    const usedIndexes = new Set<number>();
    const aiPicks: AutoClipSuggestionPick[] = [];

    for (const item of rawPicks) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const segIdx = Number(obj.segmentIndex);
      if (!Number.isInteger(segIdx) || segIdx < 0 || segIdx >= segments.length || usedIndexes.has(segIdx)) {
        continue;
      }
      usedIndexes.add(segIdx);
      const seg = segments[segIdx];
      const zoomMode: VideoZoomMode =
        obj.zoomMode === 'punch-in' || obj.zoomMode === 'slow-push' ? obj.zoomMode : 'slow-push';
      aiPicks.push({
        startSeconds: seg.startSeconds,
        endSeconds: seg.endSeconds,
        title:
          typeof obj.title === 'string' && obj.title.trim()
            ? obj.title.trim().slice(0, 120)
            : seg.title.slice(0, 120),
        hookText:
          typeof obj.hookText === 'string' && obj.hookText.trim()
            ? obj.hookText.trim().slice(0, 75)
            : makeFallbackHook(seg),
        transcriptText: seg.transcript,
        zoomMode,
      });
      if (aiPicks.length >= maxClips) break;
    }

    if (aiPicks.length > 0) {
      return {
        picks: aiPicks,
        usedAi: true,
        modelUsed: status.selectedModel,
        notes: `AI selected ${aiPicks.length} viral clip(s) with hooks & retention zooms (${status.selectedModel}).`,
      };
    }
  } catch {
    // Fall back cleanly to deterministic ranking
  } finally {
    clearTimeout(timeout);
  }

  const picks = buildDeterministicPicks();
  return {
    picks,
    usedAi: false,
    modelUsed: status.selectedModel,
    notes: `Auto-selected top ${picks.length} high-density moments from Whisper transcript.`,
  };
}

