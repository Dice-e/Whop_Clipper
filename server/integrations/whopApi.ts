import type {
  CampaignInput,
  CampaignStatus,
  Platform,
  WhopApiSyncResult,
  WhopUrlInspectResult,
} from '../../src/types/clipper.ts';
import { createCampaign, listCampaigns, updateCampaign } from '../db.ts';
import { getWhopApiKey } from '../settings.ts';

function isAllowedWhopHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'whop.com' || lower.endsWith('.whop.com');
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

function slugToTitle(url: URL): string {
  const segments = url.pathname
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  const raw = segments[segments.length - 1] || segments[0] || 'Whop Campaign';
  return raw
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
    .slice(0, 90);
}

/**
 * Inspects a user-provided whop.com URL with strict host allowlisting (zero SSRF)
 * to prefill the manual campaign form. Falls back cleanly to URL slug parsing.
 */
export async function inspectWhopCampaignUrl(rawUrl: string): Promise<WhopUrlInspectResult> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Enter a valid https://whop.com/... URL.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Campaign URL must use http:// or https://.');
  }

  if (!isAllowedWhopHost(parsed.hostname)) {
    throw new Error('URL inspection only allows whop.com domains.');
  }

  const fallbackName = slugToTitle(parsed);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);

  try {
    const response = await fetch(parsed.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        'User-Agent': 'WhopClipperDesktop/1.0',
        Accept: 'text/html',
      },
    });

    if (!response.ok || response.status >= 300) {
      return {
        url: parsed.toString(),
        suggestedName: fallbackName,
        description: '',
      };
    }

    const html = (await response.text()).slice(0, 200_000);
    const ogTitleMatch =
      html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ??
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i) ??
      html.match(/<title[^>]*>([^<]+)<\/title>/i);

    const ogDescMatch =
      html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) ??
      html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);

    const rawTitle = ogTitleMatch?.[1] ? decodeHtmlEntities(ogTitleMatch[1]) : fallbackName;
    const cleanedTitle = rawTitle.replace(/\s*\|\s*Whop\s*$/i, '').slice(0, 100) || fallbackName;
    const description = ogDescMatch?.[1] ? decodeHtmlEntities(ogDescMatch[1]).slice(0, 240) : '';

    return {
      url: parsed.toString(),
      suggestedName: cleanedTitle,
      description,
    };
  } catch {
    return {
      url: parsed.toString(),
      suggestedName: fallbackName,
      description: '',
    };
  } finally {
    clearTimeout(timeout);
  }
}

interface WhopRemoteItem {
  id?: string;
  name?: string;
  title?: string;
  description?: string;
  url?: string;
  status?: string;
  pay_per_1k_views?: number;
  budget?: number;
  budget_amount?: number;
  gross_reward_amount?: number;
  net_reward_amount?: number;
  deadline?: string;
  rules?: string[];
  allowed_platforms?: string[];
  hosting_account?: {
    id?: string;
    title?: string;
    route?: string;
  } | null;
}

function normalizeRemotePlatforms(raw?: string[]): Platform[] {
  if (!Array.isArray(raw)) return ['TikTok', 'YouTube Shorts'];
  const mapped: Platform[] = [];
  for (const item of raw) {
    const lower = String(item).toLowerCase();
    if (lower.includes('tiktok')) mapped.push('TikTok');
    else if (lower.includes('youtube') || lower.includes('short')) mapped.push('YouTube Shorts');
    else if (lower.includes('insta') || lower.includes('reel')) mapped.push('Instagram Reels');
    else if (lower === 'x' || lower.includes('twitter')) mapped.push('X');
  }
  return mapped.length > 0 ? Array.from(new Set(mapped)) : ['TikTok', 'YouTube Shorts'];
}

function normalizeRemoteStatus(raw?: string): CampaignStatus {
  const lower = (raw || '').toLowerCase();
  if (lower === 'closed' || lower === 'completed' || lower === 'canceled') return 'completed';
  if (lower === 'scheduled' || lower === 'paused' || lower === 'draft') return 'paused';
  return 'active';
}

async function extractWhopErrorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as {
      error?: { message?: string; code?: string } | string;
      message?: string;
    };
    if (typeof body?.error === 'object' && body.error?.message) {
      return body.error.message;
    }
    if (typeof body?.error === 'string' && body.error) {
      return body.error;
    }
    if (typeof body?.message === 'string' && body.message) {
      return body.message;
    }
  } catch {
    // ignore non-JSON body
  }
  return `HTTP ${res.status}`;
}

/**
 * Queries Whop's official API (v1 primary, v5 legacy fallback) using the API key
 * stored in Git-ignored settings.local.json.
 * Always keeps manual campaign entry as the reliable fallback.
 */
export async function syncWhopApiCampaigns(): Promise<WhopApiSyncResult> {
  const rawKey = getWhopApiKey();
  const apiKey = rawKey.replace(/^Bearer\s+/i, '').trim();
  if (!apiKey) {
    return {
      connected: false,
      importedCount: 0,
      updatedCount: 0,
      accountLabel: '',
      notes: 'No Whop API key saved. Add your Whop API key in Local Settings (stored locally outside Git).',
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
  };

  try {
    // Whop current API v1 account endpoint
    let meRes = await fetch('https://api.whop.com/api/v1/accounts/me', {
      headers,
      signal: controller.signal,
    });

    let apiVersion: 'v1' | 'v5' = 'v1';

    // Fallback to legacy v5 endpoint only if v1 returns 404
    if (meRes.status === 404) {
      meRes = await fetch('https://api.whop.com/api/v5/me', {
        headers,
        signal: controller.signal,
      });
      apiVersion = 'v5';
    }

    if (meRes.status === 401 || meRes.status === 403) {
      const detail = await extractWhopErrorMessage(meRes);
      return {
        connected: false,
        importedCount: 0,
        updatedCount: 0,
        accountLabel: '',
        notes: `Whop API rejected the stored key (${detail}). Check that it is an active Whop API key from dash.whop.com/settings/developer without extra spaces.`,
      };
    }

    if (!meRes.ok) {
      const detail = await extractWhopErrorMessage(meRes);
      return {
        connected: false,
        importedCount: 0,
        updatedCount: 0,
        accountLabel: '',
        notes: `Whop API error (${detail}). Keep using manual campaign entry or Prefill from Whop URL.`,
      };
    }

    const meData = (await meRes.json().catch(() => ({}))) as {
      title?: string;
      route?: string;
      username?: string;
      email?: string;
      name?: string;
      id?: string;
    };
    const accountLabel =
      meData.title ||
      meData.username ||
      meData.name ||
      meData.route ||
      meData.email ||
      meData.id ||
      'Whop Account';

    const bountiesUrl =
      apiVersion === 'v1'
        ? 'https://api.whop.com/api/v1/bounties'
        : 'https://api.whop.com/api/v5/company/bounties';

    const bountiesRes = await fetch(bountiesUrl, {
      headers,
      signal: controller.signal,
    });

    if (!bountiesRes.ok) {
      const detail = await extractWhopErrorMessage(bountiesRes);
      return {
        connected: true,
        importedCount: 0,
        updatedCount: 0,
        accountLabel,
        notes: `Verified Whop API key for ${accountLabel}, but bounties could not be listed (${detail}). Check key scopes (bounty:read) or use manual entry / Prefill from URL.`,
      };
    }

    const bountiesJson = (await bountiesRes.json().catch(() => ({}))) as { data?: WhopRemoteItem[] };
    const remoteItems = Array.isArray(bountiesJson.data) ? bountiesJson.data : [];

    if (remoteItems.length === 0) {
      return {
        connected: true,
        importedCount: 0,
        updatedCount: 0,
        accountLabel,
        notes: `Connected to Whop API as ${accountLabel}. No clipping bounties were returned on this account (Whop's API only returns bounties hosted by your company/app—add creator marketplace campaigns manually or via Prefill from URL).`,
      };
    }

    const existing = listCampaigns();
    const defaultDeadline = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    let importedCount = 0;
    let updatedCount = 0;
    let missingRateCount = 0;

    for (const item of remoteItems) {
      const name = String(item.title || item.name || '').trim().slice(0, 120);
      if (!name) continue;

      const hostRoute = item.hosting_account?.route?.trim();
      const fallbackUrl = hostRoute ? `https://whop.com/${hostRoute}` : 'https://whop.com';
      const link = item.url && /^https?:\/\//i.test(item.url) ? item.url : fallbackUrl;

      const budget = Math.max(
        0,
        Number(item.budget_amount ?? item.budget ?? item.gross_reward_amount ?? 0) || 0
      );
      const payPer1kViews = Math.max(
        0,
        Number(item.pay_per_1k_views ?? 0) || 0
      );

      const rulesList = Array.isArray(item.rules)
        ? item.rules.map((r) => ({ ruleText: String(r), isRequired: true }))
        : item.description
          ? [{ ruleText: String(item.description).slice(0, 280), isRequired: true }]
          : [];

      const input: CampaignInput = {
        name,
        link,
        payPer1kViews,
        budget,
        allowedPlatforms: normalizeRemotePlatforms(item.allowed_platforms),
        deadline: item.deadline && /^\d{4}-\d{2}-\d{2}$/.test(item.deadline) ? item.deadline : defaultDeadline,
        sourceFootageLink: '',
        status: normalizeRemoteStatus(item.status),
        rules: rulesList,
      };

      const match = existing.find(
        (c) => (link !== 'https://whop.com' && c.link === link) || c.name.toLowerCase() === name.toLowerCase()
      );
      if (match) {
        // Keep local edits. Only take the values Whop actually reports.
        updateCampaign(match.id, {
          name: match.name,
          link: match.link,
          allowedPlatforms: match.allowedPlatforms,
          deadline: match.deadline,
          sourceFootageLink: match.sourceFootageLink,
          requiredOverlayText: match.requiredOverlayText,
          rules: match.rules,
          payPer1kViews: payPer1kViews || match.payPer1kViews,
          budget: budget || match.budget,
          status: item.status ? input.status : match.status,
        });
        updatedCount += 1;
      } else {
        createCampaign(input);
        importedCount += 1;
        if (!payPer1kViews) missingRateCount += 1;
      }
    }

    return {
      connected: true,
      importedCount,
      updatedCount,
      accountLabel,
      notes: `Synced ${importedCount} new and ${updatedCount} existing campaigns from Whop API (${accountLabel}).${missingRateCount ? ` ${missingRateCount} new campaign(s) have no pay rate from Whop, so set it manually.` : ''}`,
    };
  } catch (err) {
    return {
      connected: false,
      importedCount: 0,
      updatedCount: 0,
      accountLabel: '',
      notes:
        err instanceof Error
          ? `Could not reach Whop API (${err.message}). Manual entry remains available offline.`
          : 'Could not reach Whop API.',
    };
  } finally {
    clearTimeout(timeout);
  }
}
