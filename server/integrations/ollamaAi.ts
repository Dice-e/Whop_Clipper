import type {
  AiDraftHooksInput,
  AiDraftHooksResult,
  OllamaStatusResult,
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

interface OllamaShowResponse {
  capabilities?: unknown;
  projector_info?: unknown;
  details?: {
    family?: string;
    families?: unknown;
  };
}

const VISION_NAME_REGEX =
  /qwen3\.5|qwen2\.?5[-_]?vl|qwen3[-_]?vl|llava|minicpm[-_]?v|llama3\.2[-_]?vision|gemma3|moondream|bakllava|internvl|vision/i;

export async function checkOllamaVisionSupport(baseUrl: string, model: string): Promise<boolean> {
  if (!model.trim()) return false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch(`${baseUrl}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({ model }),
    });
    if (!res.ok) {
      return VISION_NAME_REGEX.test(model);
    }
    const data = (await res.json().catch(() => ({}))) as OllamaShowResponse;
    if (Array.isArray(data.capabilities)) {
      const caps = data.capabilities.map((c) => String(c).toLowerCase());
      if (caps.includes('vision')) return true;
      if (caps.length > 0 && !caps.includes('vision')) {
        // Explicit capabilities list from Ollama without 'vision' means text-only
        return false;
      }
    }
    if (data.projector_info) return true;
    if (Array.isArray(data.details?.families)) {
      const families = data.details.families.map((f) => String(f).toLowerCase());
      if (
        families.some(
          (f) =>
            f.includes('clip') ||
            f.includes('vision') ||
            f.includes('mllama') ||
            f.includes('vl') ||
            f === 'qwen35' ||
            f === 'gemma3'
        )
      ) {
        return true;
      }
    }
    return VISION_NAME_REGEX.test(model);
  } catch {
    return VISION_NAME_REGEX.test(model);
  } finally {
    clearTimeout(timeout);
  }
}

export async function callOllamaChatJson<T = Record<string, unknown>>(params: {
  baseUrl: string;
  model: string;
  system: string;
  user: string;
  imagesBase64?: string[];
  numCtx?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ ok: true; data: T; raw: string } | { ok: false; error: string }> {
  const controller = new AbortController();
  const timeoutMs = params.timeoutMs ?? 45000;
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);

  const onExternalAbort = () => controller.abort(new Error('cancelled'));
  if (params.signal) {
    if (params.signal.aborted) {
      clearTimeout(timer);
      return { ok: false, error: 'Cancelled' };
    }
    params.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const userMsg: { role: 'user'; content: string; images?: string[] } = {
      role: 'user',
      content: params.user,
    };
    if (params.imagesBase64 && params.imagesBase64.length > 0) {
      userMsg.images = params.imagesBase64;
    }

    const res = await fetch(`${params.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: params.model,
        stream: false,
        think: false,
        format: 'json',
        options: {
          num_ctx: params.numCtx ?? 8192,
        },
        messages: [
          { role: 'system', content: params.system },
          userMsg,
        ],
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return {
        ok: false,
        error: `Ollama HTTP ${res.status}: ${errText || res.statusText}`,
      };
    }

    const payload = (await res.json()) as OllamaChatResponse;
    const raw = (payload.message?.content || '')
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    if (!raw) {
      return { ok: false, error: 'Ollama returned an empty response.' };
    }

    try {
      const parsed = JSON.parse(raw) as T;
      return { ok: true, data: parsed, raw };
    } catch {
      const startBrace = raw.indexOf('{');
      const endBrace = raw.lastIndexOf('}');
      if (startBrace >= 0 && endBrace > startBrace) {
        try {
          const recovered = JSON.parse(raw.slice(startBrace, endBrace + 1)) as T;
          return { ok: true, data: recovered, raw };
        } catch {
          // ignore
        }
      }
      return { ok: false, error: 'Ollama returned invalid JSON.' };
    }
  } catch (err) {
    if (params.signal?.aborted) {
      return { ok: false, error: 'Cancelled' };
    }
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, error: `Ollama timed out after ${Math.round(timeoutMs / 1000)}s.` };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Ollama request failed.',
    };
  } finally {
    clearTimeout(timer);
    if (params.signal) {
      params.signal.removeEventListener('abort', onExternalAbort);
    }
  }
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

