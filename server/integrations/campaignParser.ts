import zlib from 'zlib';
import type {
  CampaignBriefParseInput,
  CampaignBriefParseResult,
  CampaignRuleInput,
  Platform,
} from '../../src/types/clipper.ts';
import { checkOllamaStatus } from './ollamaAi.ts';

function extractTextFromPdfBuffer(buf: Buffer): string {
  const chunks: string[] = [];
  const latin = buf.toString('latin1');

  const extractPdfStringOps = (source: string) => {
    // Match BT ... ET blocks or literal parenthesized PDF text strings (...) Tj / TJ
    const literalRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*(?:Tj|'|")/g;
    let match: RegExpExecArray | null;
    while ((match = literalRegex.exec(source)) !== null) {
      const cleaned = match[1]
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, ' ')
        .replace(/\\t/g, ' ')
        .replace(/\\([()\\])/g, '$1')
        .replace(/[^\x20-\x7E\n]/g, ' ')
        .trim();
      if (cleaned.length >= 2) {
        chunks.push(cleaned);
      }
    }

    const tjArrayRegex = /\[([^\]]+)\]\s*TJ/g;
    while ((match = tjArrayRegex.exec(source)) !== null) {
      const inner = match[1];
      const parts: string[] = [];
      const partRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)/g;
      let pMatch: RegExpExecArray | null;
      while ((pMatch = partRegex.exec(inner)) !== null) {
        parts.push(
          pMatch[1]
            .replace(/\\([()\\])/g, '$1')
            .replace(/[^\x20-\x7E]/g, ' ')
        );
      }
      const joined = parts.join('').trim();
      if (joined.length >= 2) {
        chunks.push(joined);
      }
    }
  };

  // Scan FlateDecode streams first
  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let sMatch: RegExpExecArray | null;
  while ((sMatch = streamRegex.exec(latin)) !== null) {
    const rawStream = Buffer.from(sMatch[1], 'latin1');
    try {
      const inflated = zlib.inflateSync(rawStream).toString('latin1');
      extractPdfStringOps(inflated);
    } catch {
      extractPdfStringOps(sMatch[1]);
    }
  }

  if (chunks.length === 0) {
    extractPdfStringOps(latin);
  }

  return chunks.join('\n').slice(0, 30000);
}

function stripHtmlTags(raw: string): string {
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, '\n')
    .replace(/<style[\s\S]*?<\/style>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|li|tr|h1|h2|h3|h4|br)\s*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseMoneyAmount(rawNum: string, suffix?: string): number | null {
  const num = Number(rawNum.replace(/,/g, ''));
  if (!Number.isFinite(num) || num < 0) return null;
  if (suffix && suffix.toLowerCase() === 'k') {
    return Math.round(num * 1000 * 100) / 100;
  }
  return Math.round(num * 100) / 100;
}

function normalizeDateCandidate(raw: string): string | null {
  const isoMatch = raw.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (isoMatch) return isoMatch[1];

  const slashMatch = raw.match(/\b(\d{1,2})\/(\d{1,2})\/(20\d{2})\b/);
  if (slashMatch) {
    const mm = slashMatch[1].padStart(2, '0');
    const dd = slashMatch[2].padStart(2, '0');
    return `${slashMatch[3]}-${mm}-${dd}`;
  }

  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  return null;
}

function detectPlatforms(text: string): Platform[] {
  const found: Platform[] = [];
  if (/\btiktok\b/i.test(text)) found.push('TikTok');
  if (/\b(youtube\s*shorts?|yt\s*shorts?|shorts)\b/i.test(text)) found.push('YouTube Shorts');
  if (/\b(instagram\s*reels?|ig\s*reels?|instagram|reels)\b/i.test(text)) found.push('Instagram Reels');
  if (/\b(x\.com|twitter|\bpost on x\b|\bx\/twitter\b|\bx,\s*(tiktok|instagram|youtube))\b/i.test(text)) {
    found.push('X');
  }
  return found.length > 0 ? found : ['TikTok', 'YouTube Shorts', 'Instagram Reels'];
}

function extractDeterministic(text: string, fileName?: string): Omit<CampaignBriefParseResult, 'usedAi' | 'notes'> {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // URLs
  const urls = Array.from(new Set(text.match(/https?:\/\/[^\s"'<>)\]]+/gi) ?? []));
  const link = urls.find((u) => /^https?:\/\/([a-z0-9-]+\.)*whop\.com/i.test(u)) || '';
  const sourceFootageLink =
    urls.find((u) =>
      /(drive\.google\.com|dropbox\.com|mega\.nz|youtube\.com|youtu\.be|twitch\.tv|loom\.com|frame\.io|box\.com|onedrive\.live\.com)/i.test(
        u
      )
    ) ||
    urls.find((u) => u !== link) ||
    '';

  // Pay per 1k views
  let payPer1kViews: number | null = null;
  const payRegexes = [
    /\$\s*(\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:\/|per)\s*(?:1k|1,000|1000)\s*(?:views?)?/i,
    /(?:cpm|rpm|payout|rate|pay(?:\s*per\s*1k|\s*rate)?)\s*[:\-]?\s*\$\s*(\d+(?:,\d{3})*(?:\.\d+)?)/i,
    /(\d+(?:\.\d+)?)\s*(?:usd|dollars?)\s*(?:\/|per)\s*(?:1k|1,000|1000)/i,
  ];
  for (const rx of payRegexes) {
    const m = text.match(rx);
    if (m?.[1]) {
      payPer1kViews = parseMoneyAmount(m[1]);
      if (payPer1kViews !== null) break;
    }
  }

  // Budget / Prize Pool
  let budget: number | null = null;
  const budgetRegexes = [
    /(?:total\s*)?(?:budget|prize\s*pool|reward\s*pool|total\s*pool|cap|pool)\s*[:\-]?\s*\$\s*(\d+(?:,\d{3})*(?:\.\d+)?)\s*(k)?/i,
    /\$\s*(\d+(?:,\d{3})*(?:\.\d+)?)\s*(k)?\s*(?:total\s*)?(?:budget|prize\s*pool|pool|reward)/i,
  ];
  for (const rx of budgetRegexes) {
    const m = text.match(rx);
    if (m?.[1]) {
      budget = parseMoneyAmount(m[1], m[2]);
      if (budget !== null) break;
    }
  }

  // Deadline
  let deadline = '';
  for (const line of lines) {
    if (/\b(deadline|ends?|expir|due|until|closes?)\b/i.test(line)) {
      const candidate = normalizeDateCandidate(line);
      if (candidate) {
        deadline = candidate;
        break;
      }
    }
  }
  if (!deadline) {
    const anyIso = text.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
    if (anyIso) deadline = anyIso[1];
  }

  // Name
  let name = '';
  for (const line of lines) {
    const labelMatch = line.match(/^(?:campaign(?:\s*name)?|title|creator|bounty|brand)\s*[:\-]\s*(.+)$/i);
    if (labelMatch?.[1]) {
      name = labelMatch[1].replace(/^["']|["']$/g, '').trim().slice(0, 100);
      break;
    }
  }
  if (!name) {
    const headingLine = lines.find(
      (l) =>
        !/^https?:\/\//i.test(l) &&
        !/^[-*•\d.)]/.test(l) &&
        l.length >= 3 &&
        l.length <= 90 &&
        !/^(rules|requirements|instructions|materials|guidelines|platforms|budget|deadline)\s*:?$/i.test(l)
    );
    if (headingLine) {
      name = headingLine.replace(/^#+\s*/, '').slice(0, 100);
    } else if (fileName) {
      name = fileName.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim().slice(0, 100);
    }
  }

  // Allowed Platforms
  const allowedPlatforms = detectPlatforms(text);

  // Rules Extraction
  const rules: CampaignRuleInput[] = [];
  const seenRules = new Set<string>();

  const pushRule = (rawLine: string) => {
    const cleaned = rawLine
      .replace(/^[-*•✓✔☑▶➤]+\s*/, '')
      .replace(/^\d+[.)]\s*/, '')
      .replace(/^(?:rule|requirement)\s*\d*\s*[:\-]\s*/i, '')
      .trim()
      .slice(0, 260);
    if (cleaned.length < 6) return;
    if (/^https?:\/\/\S+$/i.test(cleaned)) return;
    if (/^(campaign(?:\s*name)?|title|budget|deadline|pay|cpm|rpm|platforms?|source footage)\s*:/i.test(cleaned)) {
      return;
    }
    const key = cleaned.toLowerCase();
    if (seenRules.has(key)) return;
    seenRules.add(key);
    const isOptional = /\b(optional|bonus|recommended|preferred|nice to have)\b/i.test(cleaned);
    rules.push({
      ruleText: cleaned,
      isRequired: !isOptional,
    });
  };

  for (const line of lines) {
    const isBullet = /^[-*•✓✔☑▶➤]\s+/.test(line) || /^\d+[.)]\s+/.test(line);
    const looksLikeRule =
      /\b(must|require|required|no watermark|do not|don't|never|tag\s*@|mention|hashtag|#|at least|minimum|max(?:imum)?|seconds?|minutes?|caption|subtitles|credit|link in bio|logo|watermark|aspect ratio|9:16|1080)\b/i.test(
        line
      );
    if (isBullet || looksLikeRule) {
      pushRule(line);
    }
    if (rules.length >= 20) break;
  }

  return {
    name,
    link,
    payPer1kViews,
    budget,
    deadline,
    sourceFootageLink,
    allowedPlatforms,
    rules,
  };
}

function tryParseStructuredJsonBrief(rawText: string, fileName?: string): Omit<CampaignBriefParseResult, 'usedAi' | 'notes'> | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('{') && !(fileName && fileName.toLowerCase().endsWith('.json'))) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

    const rawRules = Array.isArray(parsed.rules) ? parsed.rules : [];
    const rules: CampaignRuleInput[] = rawRules
      .map((r) => {
        if (typeof r === 'string' && r.trim()) {
          return { ruleText: r.trim().slice(0, 260), isRequired: true };
        }
        if (r && typeof r === 'object') {
          const obj = r as Record<string, unknown>;
          const txt = typeof obj.ruleText === 'string' ? obj.ruleText.trim() : typeof obj.text === 'string' ? obj.text.trim() : '';
          if (txt) {
            return { ruleText: txt.slice(0, 260), isRequired: obj.isRequired !== false };
          }
        }
        return null;
      })
      .filter((r): r is CampaignRuleInput => r !== null);

    const rawPlats = Array.isArray(parsed.allowedPlatforms ?? parsed.platforms)
      ? (parsed.allowedPlatforms ?? parsed.platforms) as unknown[]
      : [];
    const allowedPlatforms = detectPlatforms(rawPlats.map(String).join(' '));

    return {
      name: typeof (parsed.name ?? parsed.title) === 'string' ? String(parsed.name ?? parsed.title).trim().slice(0, 120) : '',
      link: typeof (parsed.link ?? parsed.url) === 'string' ? String(parsed.link ?? parsed.url).trim() : '',
      payPer1kViews:
        Number.isFinite(Number(parsed.payPer1kViews ?? parsed.cpm ?? parsed.rpm))
          ? Number(parsed.payPer1kViews ?? parsed.cpm ?? parsed.rpm)
          : null,
      budget: Number.isFinite(Number(parsed.budget)) ? Number(parsed.budget) : null,
      deadline: typeof parsed.deadline === 'string' ? normalizeDateCandidate(parsed.deadline) || '' : '',
      sourceFootageLink:
        typeof (parsed.sourceFootageLink ?? parsed.footageUrl ?? parsed.materialsUrl) === 'string'
          ? String(parsed.sourceFootageLink ?? parsed.footageUrl ?? parsed.materialsUrl).trim()
          : '',
      allowedPlatforms,
      rules,
    };
  } catch {
    return null;
  }
}

export async function parseCampaignBrief(input: CampaignBriefParseInput): Promise<CampaignBriefParseResult> {
  let text = typeof input.text === 'string' ? input.text.trim() : '';
  const fileName = typeof input.fileName === 'string' ? input.fileName.trim() : undefined;

  if (!text && typeof input.base64Pdf === 'string' && input.base64Pdf.trim()) {
    const cleanB64 = input.base64Pdf.replace(/^data:application\/pdf;base64,/i, '').trim();
    const buf = Buffer.from(cleanB64, 'base64');
    if (buf.length > 10 * 1024 * 1024) {
      throw new Error('PDF brief file must be under 10 MB.');
    }
    text = extractTextFromPdfBuffer(buf);
    if (!text.trim()) {
      throw new Error(
        'Could not read plain text from this scanned PDF. Copy & paste the campaign rules text directly instead.'
      );
    }
  }

  if (fileName && /\.html?$/i.test(fileName)) {
    text = stripHtmlTags(text);
  }

  if (!text) {
    throw new Error('Drop a rules/brief file (.txt, .md, .json, .csv, .html, .pdf) or paste campaign details first.');
  }

  const jsonResult = tryParseStructuredJsonBrief(text, fileName);
  const deterministic = jsonResult ?? extractDeterministic(text.slice(0, 30000), fileName);

  // Optional local Ollama AI refinement if Ollama is already running locally
  let usedAi = false;
  let merged = { ...deterministic };

  try {
    const aiStatus = await checkOllamaStatus();
    if (aiStatus.online && aiStatus.selectedModel) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 18000);
      try {
        const res = await fetch(`${aiStatus.baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            model: aiStatus.selectedModel,
            stream: false,
            format: 'json',
            messages: [
              {
                role: 'system',
                content:
                  'Extract Whop clipping campaign metadata from the pasted brief into strict JSON with keys: "name" (string), "link" (whop.com URL or empty string), "payPer1kViews" (number or null), "budget" (number or null), "deadline" (YYYY-MM-DD or empty string), "sourceFootageLink" (Google Drive/Dropbox/YouTube URL or empty string), "allowedPlatforms" (array containing only values from ["TikTok","YouTube Shorts","Instagram Reels","X"]), and "rules" (array of { "ruleText": string, "isRequired": boolean }).',
              },
              {
                role: 'user',
                content: text.slice(0, 6000),
              },
            ],
          }),
        });

        if (res.ok) {
          const payload = (await res.json()) as { message?: { content?: string } };
          const content = (payload.message?.content || '')
            .replace(/^```(?:json)?\s*/i, '')
            .replace(/\s*```$/i, '')
            .trim();
          const aiJson = JSON.parse(content) as Record<string, unknown>;
          if (aiJson && typeof aiJson === 'object') {
            usedAi = true;
            if (typeof aiJson.name === 'string' && aiJson.name.trim()) {
              merged.name = aiJson.name.trim().slice(0, 120);
            }
            if (!merged.link && typeof aiJson.link === 'string' && /^https?:\/\//i.test(aiJson.link)) {
              merged.link = aiJson.link.trim();
            }
            if (merged.payPer1kViews === null && Number.isFinite(Number(aiJson.payPer1kViews))) {
              merged.payPer1kViews = Math.max(0, Number(aiJson.payPer1kViews));
            }
            if (merged.budget === null && Number.isFinite(Number(aiJson.budget))) {
              merged.budget = Math.max(0, Number(aiJson.budget));
            }
            if (!merged.deadline && typeof aiJson.deadline === 'string') {
              merged.deadline = normalizeDateCandidate(aiJson.deadline) || '';
            }
            if (
              !merged.sourceFootageLink &&
              typeof aiJson.sourceFootageLink === 'string' &&
              /^https?:\/\//i.test(aiJson.sourceFootageLink)
            ) {
              merged.sourceFootageLink = aiJson.sourceFootageLink.trim();
            }
            if (Array.isArray(aiJson.rules) && aiJson.rules.length > 0) {
              const aiRules: CampaignRuleInput[] = aiJson.rules
                .map((item) => {
                  if (!item || typeof item !== 'object') return null;
                  const obj = item as Record<string, unknown>;
                  const txt = typeof obj.ruleText === 'string' ? obj.ruleText.trim() : '';
                  if (!txt) return null;
                  return { ruleText: txt.slice(0, 260), isRequired: obj.isRequired !== false };
                })
                .filter((r): r is CampaignRuleInput => r !== null);
              if (aiRules.length > 0) {
                merged.rules = aiRules;
              }
            }
          }
        }
      } finally {
        clearTimeout(timeout);
      }
    }
  } catch {
    // Graceful fallback to deterministic extraction
  }

  if (!merged.deadline) {
    merged.deadline = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }

  return {
    ...merged,
    usedAi,
    notes: usedAi
      ? `Extracted campaign details & ${merged.rules.length} checklist rules using local Ollama AI.`
      : `Extracted campaign details & ${merged.rules.length} checklist rules automatically from your brief.`,
  };
}
